import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { config as loadEnv } from "dotenv";
import Redis from "ioredis";
import { describe, beforeAll, afterAll, it, expect } from "@jest/globals";
import { CircuitBreaker } from "@src/common/resilience";
import { RedisAtomicReservationService } from "@src/modules/money-movement/infrastructure/cache/redis-atomic-reservation.service";
import { WithdrawMoneyUseCase } from "@src/modules/money-movement/application/use-cases/withdraw-money.use-case";
import { InsufficientFundsError } from "@src/modules/money-movement/domain/errors";
import { FakeUnitOfWork } from "../../helpers/fakes/fake-unit-of-work";

loadEnv({ quiet: true });

describe("Redis Circuit Breaker Integration Tests (Real Redis - TSK-03)", () => {
  const redisHost = process.env.REDIS_HOST || "127.0.0.1";
  const redisPort = Number(process.env.REDIS_PORT || 6379);
  const runId = randomUUID().slice(0, 8);
  const accId = `cb-int-acc-${runId}`;
  const userId = `cb-int-user-${runId}`;

  let cb: CircuitBreaker;
  let reservation: RedisAtomicReservationService;

  beforeAll(async () => {
    cb = new CircuitBreaker({
      name: "redis-balance-reservation-int",
      failureThreshold: 3,
      resetTimeoutMs: 250, // Ngắn để kiểm chứng chu kỳ OPEN -> HALF_OPEN -> CLOSED nhanh
      successThreshold: 2,
      commandTimeoutMs: 500,
    });

    reservation = new RedisAtomicReservationService(
      { host: redisHost, port: redisPort },
      cb,
    );

    const ready = await reservation.waitUntilReady(4000);
    if (!ready) {
      throw new Error(
        `Không thể kết nối Redis thật tại ${redisHost}:${redisPort}. Hãy chạy: docker compose up -d redis`,
      );
    }
  });

  afterAll(async () => {
    // Dọn sạch mọi key test giả lập (res:account, res:idem và các item accId giả trong queue:withdraw:settlement)
    // để tránh WithdrawSettlementWorker của app thật đọc phải accountId không tồn tại trong PostgreSQL (lỗi P2025).
    const cleaner = new Redis({ host: redisHost, port: redisPort, maxRetriesPerRequest: 2 });
    try {
      const queued = await cleaner.lrange("queue:withdraw:settlement", 0, -1);
      for (const raw of queued) {
        try {
          const parsed = JSON.parse(raw) as { accountId?: string };
          if (parsed.accountId === accId) {
            await cleaner.lrem("queue:withdraw:settlement", 0, raw);
          }
        } catch {
          // Bỏ qua item không phải JSON
        }
      }

      const idemKeys = await cleaner.keys(`res:idem:${accId}:*`);
      if (idemKeys.length > 0) {
        await cleaner.del(...idemKeys);
      }
      await cleaner.del(`res:account:${accId}`);
    } catch {
      // Bỏ qua lỗi dọn dẹp nếu Redis đã tắt
    } finally {
      await cleaner.quit().catch(() => {});
    }

    if (reservation) {
      await reservation.onModuleDestroy();
    }
  });

  it("CLOSED -> OPEN (fallback DB Lock 20 VU, 0% mất giao dịch) -> HALF_OPEN -> CLOSED trên Redis thật", async () => {
    // 1. Trạng thái CLOSED: Redis hoạt động bình thường
    expect(reservation.getCircuitState()).toBe("CLOSED");

    await reservation.seedAccount({
      accountId: accId,
      userId,
      status: "ACTIVE",
      balance: "100000",
    });

    const redisHit = await reservation.reserveDebit(
      accId,
      userId,
      "20000",
      `cb-idem-1-${runId}`,
      "Normal Redis debit",
    );
    expect(redisHit.status).toBe("OK");
    expect(redisHit.remainingBalance).toBe("80000");

    // 2. Giả lập Redis sự cố -> ngắt cầu dao sang OPEN
    cb.tripOpen("simulated_redis_outage");
    expect(reservation.getCircuitState()).toBe("OPEN");

    // Kiểm chứng Fail-fast: gọi reserveDebit khi OPEN phải trả FALLBACK tức thì (< 5ms)
    const t0 = performance.now();
    const fallbackRes = await reservation.reserveDebit(accId, userId, "10000");
    const failFastMs = performance.now() - t0;
    expect(fallbackRes.status).toBe("FALLBACK");
    expect(failFastMs).toBeLessThan(5);

    // Chạy 20 VU đồng thời rút tiền trên tài khoản 100.000 VND khi Circuit đang OPEN
    // -> Toàn bộ 20 VU chuyển sang DB Lock, đúng 10 thành công, 10 InsufficientFunds, 0 lỗi 5xx
    const uow = new FakeUnitOfWork();
    uow.accountsDb.set(accId, {
      id: accId,
      userId,
      accountNumber: "100000088888",
      currentBalance: "100000",
      status: "ACTIVE",
    });
    const withdrawUseCase = new WithdrawMoneyUseCase(uow, reservation);

    const wave20 = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        withdrawUseCase.execute({
          accountId: accId,
          userId,
          amount: "10000",
          idempotencyKey: `cb-fallback-20vu-${runId}-${i}`,
        }),
      ),
    );

    const okCount = wave20.filter((r) => r.status === "fulfilled").length;
    const rejected = wave20.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );

    expect(okCount).toBe(10);
    expect(rejected).toHaveLength(10);
    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(InsufficientFundsError);
    }
    expect(uow.accountsDb.get(accId)?.currentBalance).toBe("0");

    // 3. Chờ hết resetTimeoutMs (250ms) -> tự động chuyển HALF_OPEN -> probe Redis thành công -> CLOSED
    await new Promise((resolve) => setTimeout(resolve, 280));
    expect(reservation.getCircuitState()).toBe("HALF_OPEN");

    const probe1 = await reservation.reserveDebit(
      accId,
      userId,
      "10000",
      `cb-probe-1-${runId}`,
    );
    expect(probe1.status).toBe("OK");
    expect(reservation.getCircuitState()).toBe("HALF_OPEN");

    const probe2 = await reservation.reserveDebit(
      accId,
      userId,
      "10000",
      `cb-probe-2-${runId}`,
    );
    expect(probe2.status).toBe("OK");
    expect(reservation.getCircuitState()).toBe("CLOSED");

    console.info(
      `[TSK-03 CircuitBreaker] failFast=${failFastMs.toFixed(3)}ms | 20VU fallback: ok=${okCount}, overdraftBlocked=${rejected.length}, finalBalance=0 | recoveredState=${reservation.getCircuitState()}`,
    );
  });
});
