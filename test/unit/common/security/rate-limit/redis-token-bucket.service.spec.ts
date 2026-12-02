import { EventEmitter } from "node:events";
import { RedisTokenBucketService } from "@src/common/security/rate-limit/redis-token-bucket.service";

class MockBucketRedis extends EventEmitter {
  status = "ready";
  readonly options: Record<string, unknown>;
  eval = jest.fn();
  connect = jest.fn(async () => {
    this.status = "ready";
  });
  quit = jest.fn(async () => {
    this.status = "end";
    return "OK";
  });
  disconnect = jest.fn(() => {
    this.status = "end";
  });

  constructor(options: Record<string, unknown> = {}) {
    super();
    this.options = options;
  }
}

let lastMockClient: MockBucketRedis;

jest.mock("ioredis", () => ({
  __esModule: true,
  default: jest.fn((options?: Record<string, unknown>) => {
    lastMockClient = new MockBucketRedis(options);
    return lastMockClient;
  }),
}));

describe("RedisTokenBucketService (commandTimeout & CircuitBreaker fail-open)", () => {
  it("khoi tao Redis client voi enableOfflineQueue: false va commandTimeout: 500", async () => {
    const service = new RedisTokenBucketService({ host: "127.0.0.1", port: 6379 });
    expect(lastMockClient.options.enableOfflineQueue).toBe(false);
    expect(lastMockClient.options.commandTimeout).toBe(500);
    expect(lastMockClient.options.connectTimeout).toBe(2000);
    await service.onModuleDestroy();
  });

  it("cat lenh eval bi treo (half-open socket) qua CircuitBreaker va fail-open allowed=true", async () => {
    const service = new RedisTokenBucketService({ host: "127.0.0.1", port: 6379 });

    lastMockClient.eval
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockImplementationOnce(() => new Promise(() => {}));

    for (let i = 0; i < 4; i++) {
      const r = await service.consume("rl:auth:1.2.3.4", 5, 60000);
      expect(r.allowed).toBe(true);
    }

    const t0 = Date.now();
    const timedOut = await service.consume("rl:auth:1.2.3.4", 5, 60000);
    expect(timedOut.allowed).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1200);

    // Mach da OPEN -> khong goi eval nua, fail-open tuc thi (< 1ms)
    const fast = await service.consume("rl:auth:1.2.3.4", 5, 60000);
    expect(fast.allowed).toBe(true);
    expect(lastMockClient.eval).toHaveBeenCalledTimes(5);

    await service.onModuleDestroy();
  });

  it("chuyen ngay sang fail-open tuc thi khi socket Redis phat su kien close", async () => {
    const service = new RedisTokenBucketService({ host: "127.0.0.1", port: 6379 });
    lastMockClient.status = "close";
    lastMockClient.emit("close");

    const res = await service.consume("rl:transactions:1.2.3.4", 30, 10000);
    expect(res.allowed).toBe(true);
    expect(res.remaining).toBe(30);
    expect(lastMockClient.eval).not.toHaveBeenCalled();

    await service.onModuleDestroy();
  });
});
