import { AccountContentionGate } from "@src/common/concurrency/account-contention.gate";
import { ServiceUnavailableError } from "@src/common/domain/errors";
import { GlobalExceptionFilter } from "@src/common/http/filters/global-exception.filter";
import { PrismaUnitOfWork } from "@src/modules/money-movement/infrastructure/persistence/prisma-unit-of-work";

function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (err?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flushMicrotasks = () => new Promise<void>((r) => setImmediate(r));

describe("Hot Account Contention Protection (AccountContentionGate & DB Timeouts)", () => {
  it("giới hạn tối đa maxConcurrentPerKey cho 1 Hot Account nhưng KHÔNG chặn tài khoản khác", async () => {
    const gate = new AccountContentionGate({
      hotAccountMaxConcurrent: 2,
      hotAccountMaxQueue: 10,
      hotAccountQueueTimeoutMs: 2000,
    });

    const hot1 = createDeferred<string>();
    const hot2 = createDeferred<string>();
    const hot3 = createDeferred<string>();
    const other = createDeferred<string>();

    let hotStarted = 0;
    let otherStarted = 0;

    const p1 = gate.runWithKeys(["hot-acc"], () => {
      hotStarted += 1;
      return hot1.promise;
    });
    const p2 = gate.runWithKeys(["hot-acc"], () => {
      hotStarted += 1;
      return hot2.promise;
    });
    const p3 = gate.runWithKeys(["hot-acc"], () => {
      hotStarted += 1;
      return hot3.promise;
    });

    await flushMicrotasks();

    // Hot Account chỉ được phép 2 slot đồng thời; request thứ 3 nằm chờ trên RAM
    expect(hotStarted).toBe(2);
    expect(gate.getMetrics()).toMatchObject({
      totalActive: 2,
      totalQueued: 1,
    });

    // Tài khoản bình thường khác vào chạy NGAY LẬP TỨC không bị Hot Account chặn
    const pOther = gate.runWithKeys(["normal-acc"], () => {
      otherStarted += 1;
      return other.promise;
    });
    await flushMicrotasks();
    expect(otherStarted).toBe(1);

    other.resolve("ok-other");
    await expect(pOther).resolves.toBe("ok-other");

    // Khi 1 slot Hot Account giải phóng -> request thứ 3 lập tức được đẩy vào
    hot1.resolve("ok-1");
    await expect(p1).resolves.toBe("ok-1");
    await flushMicrotasks();
    expect(hotStarted).toBe(3);

    hot2.resolve("ok-2");
    hot3.resolve("ok-3");
    await expect(Promise.all([p2, p3])).resolves.toEqual(["ok-2", "ok-3"]);
    expect(gate.getMetrics()).toMatchObject({
      trackedKeys: 0,
      totalActive: 0,
      totalQueued: 0,
    });
  });

  it("fail-fast 503 khi hàng đợi của Hot Account đầy (vượt maxQueue)", async () => {
    const gate = new AccountContentionGate({
      hotAccountMaxConcurrent: 1,
      hotAccountMaxQueue: 1,
      hotAccountQueueTimeoutMs: 2000,
    });

    const d1 = createDeferred<void>();
    const d2 = createDeferred<void>();

    const p1 = gate.runWithKeys(["hot-acc"], () => d1.promise);
    const p2 = gate.runWithKeys(["hot-acc"], () => d2.promise);

    await expect(
      gate.runWithKeys(["hot-acc"], async () => "should-shed"),
    ).rejects.toMatchObject({
      errorCode: "SERVICE_UNAVAILABLE",
      httpStatus: 503,
    });

    d1.resolve();
    d2.resolve();
    await Promise.all([p1, p2]);
  });

  it("fail-fast 503 khi chờ slot quá queueTimeoutMs", async () => {
    const gate = new AccountContentionGate({
      hotAccountMaxConcurrent: 1,
      hotAccountMaxQueue: 5,
      hotAccountQueueTimeoutMs: 60,
    });

    const blocker = createDeferred<void>();
    const p1 = gate.runWithKeys(["hot-acc"], () => blocker.promise);

    await expect(
      gate.runWithKeys(["hot-acc"], async () => "late"),
    ).rejects.toThrow(ServiceUnavailableError);

    blocker.resolve();
    await p1;
    expect(gate.getMetrics().trackedKeys).toBe(0);
  });

  it("sắp xếp nhiều lockKeys (A <-> B) theo thứ tự cố định và giải phóng sạch khi xong", async () => {
    const gate = new AccountContentionGate({
      hotAccountMaxConcurrent: 1,
      hotAccountMaxQueue: 10,
      hotAccountQueueTimeoutMs: 1000,
    });

    const results = await Promise.all([
      gate.runWithKeys(["acc-B", "acc-A"], async () => "B->A"),
      gate.runWithKeys(["acc-A", "acc-B"], async () => "A->B"),
    ]);

    expect(results).toEqual(["B->A", "A->B"]);
    expect(gate.getMetrics().trackedKeys).toBe(0);
  });

  it("PrismaUnitOfWork chuyển lỗi Postgres lock_timeout (55P03) & statement_timeout (57014) thành 503", async () => {
    const lockErr = Object.assign(
      new Error("canceling statement due to lock timeout"),
      { code: "55P03" },
    );
    const stmtErr = Object.assign(
      new Error("canceling statement due to statement timeout"),
      { code: "57014" },
    );

    const mockPrisma = {
      getPoolMetrics: () => ({
        max: 25,
        totalCount: 3,
        idleCount: 2,
        waitingCount: 0,
        lockTimeoutMs: 2000,
        statementTimeoutMs: 5000,
      }),
      $transaction: jest
        .fn()
        .mockRejectedValueOnce(lockErr)
        .mockRejectedValueOnce(stmtErr),
    };

    const uow = new PrismaUnitOfWork(mockPrisma as any);

    await expect(
      uow.execute(async () => "x", { lockKeys: ["hot-acc"] }),
    ).rejects.toMatchObject({
      errorCode: "SERVICE_UNAVAILABLE",
      httpStatus: 503,
    });

    await expect(
      uow.execute(async () => "y", { lockKeys: ["hot-acc"] }),
    ).rejects.toMatchObject({
      errorCode: "SERVICE_UNAVAILABLE",
      httpStatus: 503,
    });
  });

  it("GlobalExceptionFilter trả 503 chuẩn envelope khi bắt lỗi 55P03 / P2024 trực tiếp", () => {
    const filter = new GlobalExceptionFilter();
    const json = jest.fn();
    const status = jest.fn().mockReturnValue({ json });
    const host = {
      switchToHttp: () => ({
        getResponse: () => ({ status }),
        getRequest: () => ({ requestId: "req-db-timeout" }),
      }),
    } as any;

    const poolTimeoutErr = Object.assign(
      new Error("Timed out fetching a new connection from the connection pool"),
      { code: "P2024" },
    );
    filter.catch(poolTimeoutErr, host);

    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      success: false,
      error: {
        code: "SERVICE_UNAVAILABLE",
        message: "Database is temporarily busy, please retry shortly",
      },
      meta: { requestId: "req-db-timeout" },
    });
  });
});
