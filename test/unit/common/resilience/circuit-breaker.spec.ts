import { EventEmitter } from "node:events";
import { describe, beforeEach, it, expect, jest } from "@jest/globals";
import { CircuitBreaker, CircuitState } from "@src/common/resilience";
import { RedisAtomicReservationService } from "@src/modules/money-movement/infrastructure/cache/redis-atomic-reservation.service";
import { WithdrawMoneyUseCase } from "@src/modules/money-movement/application/use-cases/withdraw-money.use-case";
import { InsufficientFundsError } from "@src/modules/money-movement/domain/errors";
import { FakeUnitOfWork } from "../../../helpers/fakes/fake-unit-of-work";

// Mock ioredis cho test tích hợp giữa RedisAtomicReservationService + CircuitBreaker
let mockRedisInstance: MockFailoverRedis | null = null;

class MockFailoverRedis extends EventEmitter {
  status: string = "wait";
  shouldFailEval = false;
  evalCallCount = 0;

  async connect(): Promise<void> {
    this.status = "ready";
    this.emit("ready");
  }

  async eval(..._args: unknown[]): Promise<unknown> {
    this.evalCallCount++;
    if (this.shouldFailEval || this.status !== "ready") {
      throw new Error("ECONNRESET: Redis connection lost");
    }
    return ["MISS", "0"];
  }

  async set(..._args: unknown[]): Promise<string> {
    return "OK";
  }

  async del(..._args: unknown[]): Promise<number> {
    return 1;
  }

  async hset(..._args: unknown[]): Promise<number> {
    return 1;
  }

  async expire(..._args: unknown[]): Promise<number> {
    return 1;
  }

  async lpush(..._args: unknown[]): Promise<number> {
    return 1;
  }

  simulateCrash(): void {
    this.status = "close";
    this.shouldFailEval = true;
    this.emit("error", new Error("ECONNREFUSED"));
    this.emit("close");
  }

  simulateRecover(): void {
    this.status = "ready";
    this.shouldFailEval = false;
    this.emit("ready");
  }

  async quit(): Promise<"OK"> {
    this.status = "end";
    return "OK";
  }

  disconnect(): void {
    this.status = "end";
  }
}

jest.mock("ioredis", () => ({
  __esModule: true,
  default: jest.fn(() => {
    mockRedisInstance = new MockFailoverRedis();
    return mockRedisInstance;
  }),
}));

describe("CircuitBreaker Pattern (TSK-03)", () => {
  describe("Máy trạng thái CLOSED -> OPEN -> HALF_OPEN -> CLOSED", () => {
    let fakeNow: number;
    let cb: CircuitBreaker;

    beforeEach(() => {
      fakeNow = 1_000_000;
      cb = new CircuitBreaker({
        name: "test-redis",
        failureThreshold: 3,
        resetTimeoutMs: 10_000,
        successThreshold: 2,
        commandTimeoutMs: 200,
        halfOpenMaxProbes: 1,
        now: () => fakeNow,
      });
    });

    it("khởi đầu ở CLOSED, chạy action thành công và reset bộ đếm lỗi", async () => {
      expect(cb.getState()).toBe("CLOSED");

      // 2 lỗi (chưa chạm ngưỡng 3) -> vẫn ở CLOSED nhưng fallback vẫn phục vụ an toàn
      for (let i = 0; i < 2; i++) {
        const res = await cb.execute(
          async () => {
            throw new Error("redis_err");
          },
          () => "FALLBACK_OK",
        );
        expect(res).toBe("FALLBACK_OK");
        expect(cb.getState()).toBe("CLOSED");
      }

      // 1 lần thành công -> reset consecutiveFailures về 0
      const ok = await cb.execute(
        async () => "REDIS_OK",
        () => "FALLBACK_OK",
      );
      expect(ok).toBe("REDIS_OK");
      expect(cb.getSnapshot().consecutiveFailures).toBe(0);
    });

    it("chạm ngưỡng failureThreshold -> bật OPEN và fail-fast bỏ qua Redis hoàn toàn", async () => {
      const transitions: Array<[CircuitState, CircuitState]> = [];
      cb.onStateChange((from, to) => transitions.push([from, to]));

      const redisAction = jest.fn(async () => {
        throw new Error("connection_refused");
      });
      const pgFallback = jest.fn(() => "POSTGRES_LOCK");

      // 3 lần lỗi liên tiếp -> bật OPEN
      for (let i = 0; i < 3; i++) {
        const res = await cb.execute(redisAction, pgFallback);
        expect(res).toBe("POSTGRES_LOCK");
      }

      expect(cb.getState()).toBe("OPEN");
      expect(transitions).toEqual([["CLOSED", "OPEN"]]);
      expect(redisAction).toHaveBeenCalledTimes(3);

      // Gọi thêm 10 lần khi đang OPEN -> KHÔNG gọi redisAction nữa, đi thẳng pgFallback
      for (let i = 0; i < 10; i++) {
        const res = await cb.execute(redisAction, pgFallback);
        expect(res).toBe("POSTGRES_LOCK");
      }

      expect(redisAction).toHaveBeenCalledTimes(3); // Vẫn giữ nguyên 3, fail-fast 100%
      expect(pgFallback).toHaveBeenCalledTimes(13);
      expect(cb.getSnapshot().totalFallbacks).toBe(13);
    });

    it("hết resetTimeoutMs -> tự chuyển HALF_OPEN -> thăm dò thành công đủ ngưỡng -> đóng lại CLOSED", async () => {
      const transitions: Array<[CircuitState, CircuitState]> = [];
      cb.onStateChange((from, to) => transitions.push([from, to]));

      cb.tripOpen("redis_down");
      expect(cb.getState()).toBe("OPEN");

      // Mới trôi qua 5s (< 10s) -> vẫn OPEN
      fakeNow += 5_000;
      expect(cb.getState()).toBe("OPEN");

      // Đủ 10s -> tự động chuyển HALF_OPEN
      fakeNow += 5_000;
      expect(cb.getState()).toBe("HALF_OPEN");

      // Probe 1 thành công -> vẫn HALF_OPEN (cần 2 lần liên tiếp)
      const p1 = await cb.execute(
        async () => "REDIS_OK_1",
        () => "FALLBACK",
      );
      expect(p1).toBe("REDIS_OK_1");
      expect(cb.getState()).toBe("HALF_OPEN");

      // Probe 2 thành công -> đóng mạch lại CLOSED
      const p2 = await cb.execute(
        async () => "REDIS_OK_2",
        () => "FALLBACK",
      );
      expect(p2).toBe("REDIS_OK_2");
      expect(cb.getState()).toBe("CLOSED");
      expect(transitions).toEqual([
        ["CLOSED", "OPEN"],
        ["OPEN", "HALF_OPEN"],
        ["HALF_OPEN", "CLOSED"],
      ]);
    });

    it("ở HALF_OPEN chỉ cho đúng 1 probe đi qua, request song song dùng fallback (chống thundering probe)", async () => {
      cb.tripOpen("redis_down");
      fakeNow += 10_000;
      expect(cb.getState()).toBe("HALF_OPEN");

      let releaseProbe!: () => void;
      const slowProbe = jest.fn(
        () =>
          new Promise<string>((resolve) => {
            releaseProbe = () => resolve("PROBE_DONE");
          }),
      );
      const fallback = jest.fn(() => "FALLBACK_SAFE");

      // Request 1 chiếm slot probe duy nhất
      const r1 = cb.execute(slowProbe, fallback);
      // Request 2 và 3 đến đồng thời trong lúc Request 1 đang thăm dò -> lập tức đi fallback
      const r2 = await cb.execute(slowProbe, fallback);
      const r3 = await cb.execute(slowProbe, fallback);

      expect(r2).toBe("FALLBACK_SAFE");
      expect(r3).toBe("FALLBACK_SAFE");
      expect(slowProbe).toHaveBeenCalledTimes(1);

      releaseProbe();
      expect(await r1).toBe("PROBE_DONE");
    });

    it("ở HALF_OPEN nếu probe thất bại -> bật lại OPEN ngay lập tức và reset cooldown", async () => {
      cb.tripOpen("redis_down");
      fakeNow += 10_000;
      expect(cb.getState()).toBe("HALF_OPEN");

      const res = await cb.execute(
        async () => {
          throw new Error("still_down");
        },
        () => "FALLBACK",
      );

      expect(res).toBe("FALLBACK");
      expect(cb.getState()).toBe("OPEN");

      // Phải chờ đủ 10s mới nữa mới được thăm dò tiếp
      fakeNow += 9_999;
      expect(cb.getState()).toBe("OPEN");
      fakeNow += 1;
      expect(cb.getState()).toBe("HALF_OPEN");
    });

    it("ngắt lệnh khi Redis treo vượt quá commandTimeoutMs và fallback an toàn", async () => {
      const fastTimeoutCb = new CircuitBreaker({
        name: "timeout-test",
        failureThreshold: 2,
        commandTimeoutMs: 40,
      });

      const hangingAction = () =>
        new Promise<string>(() => {
          // Cố tình không bao giờ resolve (giả lập Redis bị pause/treo TCP)
        });

      const res1 = await fastTimeoutCb.execute(hangingAction, () => "FALLBACK_1");
      const res2 = await fastTimeoutCb.execute(hangingAction, () => "FALLBACK_2");

      expect(res1).toBe("FALLBACK_1");
      expect(res2).toBe("FALLBACK_2");
      expect(fastTimeoutCb.getState()).toBe("OPEN");
      expect(fastTimeoutCb.getSnapshot().lastFailureReason).toContain("timed out");
    });
  });

  describe("Tích hợp RedisAtomicReservationService + WithdrawMoneyUseCase (20 VU tắt Redis giữa chừng)", () => {
    it("tắt Redis giữa lúc chạy 20 VU rút tiền -> Circuit OPEN, tự fallback Postgres Lock, 0% mất giao dịch & 0% âm tiền", async () => {
      let fakeNow = 2_000_000;
      const cb = new CircuitBreaker({
        name: "redis-balance-reservation",
        failureThreshold: 5,
        resetTimeoutMs: 10_000,
        successThreshold: 2,
        commandTimeoutMs: 300,
        now: () => fakeNow,
      });

      const reservation = new RedisAtomicReservationService(
        { host: "127.0.0.1", port: 6379 },
        cb,
      );
      await reservation.waitUntilReady(1000);
      expect(reservation.getCircuitState()).toBe("CLOSED");

      // Tài khoản có đúng 100.000 VND; 20 VU mỗi VU rút 10.000 VND
      // -> Đúng 10 giao dịch thành công, 10 giao dịch bị từ chối InsufficientFundsError, số dư cuối = 0 VND
      const uow = new FakeUnitOfWork();
      uow.accountsDb.set("ACC_CHAOS", {
        id: "ACC_CHAOS",
        userId: "USER_CHAOS",
        accountNumber: "100000000777",
        currentBalance: "100000",
        status: "ACTIVE",
      });

      const withdrawUseCase = new WithdrawMoneyUseCase(uow, reservation);

      // 5 VU đầu chạy bình thường khi Redis còn sống
      const firstWave = await Promise.allSettled(
        Array.from({ length: 5 }, (_, idx) =>
          withdrawUseCase.execute({
            accountId: "ACC_CHAOS",
            userId: "USER_CHAOS",
            amount: "10000",
            idempotencyKey: `chaos-wave1-${idx}-00000000`,
          }),
        ),
      );
      expect(firstWave.every((r) => r.status === "fulfilled")).toBe(true);

      // TẮT REDIS ĐỘT NGỘT GIỮA CHỪNG!
      mockRedisInstance!.simulateCrash();
      expect(reservation.getCircuitState()).toBe("OPEN");
      const evalCallsAtCrash = mockRedisInstance!.evalCallCount;

      // 15 VU tiếp theo đổ vào khi Redis đang SẬP hoàn toàn
      const secondWave = await Promise.allSettled(
        Array.from({ length: 15 }, (_, idx) =>
          withdrawUseCase.execute({
            accountId: "ACC_CHAOS",
            userId: "USER_CHAOS",
            amount: "10000",
            idempotencyKey: `chaos-wave2-${idx}-00000000`,
          }),
        ),
      );

      // Circuit OPEN nên 15 VU sau KHÔNG gọi thêm 1 lệnh eval nào vào Redis nữa (fail-fast 100%)
      expect(mockRedisInstance!.evalCallCount).toBe(evalCallsAtCrash);

      const allResults = [...firstWave, ...secondWave];
      const succeeded = allResults.filter((r) => r.status === "fulfilled");
      const rejected = allResults.filter(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );

      // Đúng 10 giao dịch thành công, 10 giao dịch InsufficientFundsError, 0 lỗi hệ thống (5xx)
      expect(succeeded).toHaveLength(10);
      expect(rejected).toHaveLength(10);
      for (const r of rejected) {
        expect(r.reason).toBeInstanceOf(InsufficientFundsError);
      }

      // Số dư cuối cùng chính xác bằng 0 VND (tuyệt đối không âm, không thất thoát)
      expect(uow.accountsDb.get("ACC_CHAOS")?.currentBalance).toBe("0");
      expect(uow.transactionsDb.size).toBe(10);

      // Khôi phục Redis + qua 10s cooldown -> mạch tự hồi phục HALF_OPEN -> CLOSED
      mockRedisInstance!.simulateRecover();
      fakeNow += 10_000;
      expect(reservation.getCircuitState()).toBe("HALF_OPEN");

      await reservation.reserveDebit("ACC_CHAOS", "USER_CHAOS", "10000");
      await reservation.reserveDebit("ACC_CHAOS", "USER_CHAOS", "10000");
      expect(reservation.getCircuitState()).toBe("CLOSED");

      await reservation.onModuleDestroy();
    });
  });
});
