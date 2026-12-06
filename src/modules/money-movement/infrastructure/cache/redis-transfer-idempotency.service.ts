import { randomUUID } from "node:crypto";
import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from "@nestjs/common";
import { ConfigType } from "@nestjs/config";
import Redis from "ioredis";
import { redisConfig } from "@src/common/config";
import { CircuitBreaker, CircuitState } from "@src/common/resilience";
import type {
  BeginTransferIdempotencyInput,
  BeginTransferIdempotencyResult,
  CompleteTransferIdempotencyInput,
  TransferIdempotencyPort,
} from "../../application/ports/transfer-idempotency.port";
import type { TransferRecord } from "../../application/ports/unit-of-work.port";

export const REDIS_TRANSFER_IDEMPOTENCY_CIRCUIT_BREAKER =
  "REDIS_TRANSFER_IDEMPOTENCY_CIRCUIT_BREAKER";

const LOCK_TTL_MS = 30_000;
const COMPLETED_TTL_SECONDS = 86_400;
const POLL_MAX_WAIT_MS = 2_000;
const POLL_INTERVAL_MS = 15;

interface StoredIdempotencyRecord {
  state: "IN_PROGRESS" | "COMPLETED";
  lockToken?: string;
  initiatedByUserId: string;
  payloadHash: string;
  transfer?: {
    id: string;
    sourceAccountId: string;
    destinationAccountId: string;
    initiatedByUserId: string;
    amount: string;
    description: string | null;
    idempotencyKey: string;
    status: string;
    createdAt: string;
  };
}

// Khóa nhận quyền thực thi chuyển khoản hoặc đọc ngay kết quả đã lưu trong 1 lệnh nguyên tử
const ACQUIRE_OR_GET_LUA = `
local key = KEYS[1]
local payload = ARGV[1]
local ttlMs = tonumber(ARGV[2])

local ok = redis.call('SET', key, payload, 'NX', 'PX', ttlMs)
if ok then
  return { 'ACQUIRED', '' }
end

local existing = redis.call('GET', key)
if not existing then
  return { 'RETRY', '' }
end

return { 'EXISTING', existing }
`;

// Chỉ xóa khóa khi vẫn còn đang IN_PROGRESS và khớp đúng lockToken của request sở hữu
const ABORT_LOCK_LUA = `
local key = KEYS[1]
local expectedToken = ARGV[1]
local raw = redis.call('GET', key)
if not raw then
  return 0
end

local ok, parsed = pcall(cjson.decode, raw)
if ok and parsed.state == 'IN_PROGRESS' and parsed.lockToken == expectedToken then
  return redis.call('DEL', key)
end

return 0
`;

function deserializeTransfer(
  raw: NonNullable<StoredIdempotencyRecord["transfer"]>,
): TransferRecord {
  return {
    id: raw.id,
    sourceAccountId: raw.sourceAccountId,
    destinationAccountId: raw.destinationAccountId,
    initiatedByUserId: raw.initiatedByUserId,
    amount: String(raw.amount),
    description: raw.description ?? null,
    idempotencyKey: raw.idempotencyKey,
    status: raw.status,
    createdAt: new Date(raw.createdAt),
  };
}

@Injectable()
export class RedisTransferIdempotencyService
  implements TransferIdempotencyPort, OnModuleDestroy
{
  private readonly logger = new Logger(RedisTransferIdempotencyService.name);
  private readonly redis?: Redis;
  private readonly circuitBreaker: CircuitBreaker;
  private shuttingDown = false;

  constructor(
    @Optional()
    @Inject(redisConfig.KEY)
    config?: ConfigType<typeof redisConfig>,
    @Optional()
    @Inject(REDIS_TRANSFER_IDEMPOTENCY_CIRCUIT_BREAKER)
    circuitBreaker?: CircuitBreaker,
  ) {
    this.circuitBreaker =
      circuitBreaker ??
      new CircuitBreaker({
        name: "redis-transfer-idempotency",
        failureThreshold: 5,
        resetTimeoutMs: 10_000,
        successThreshold: 2,
        commandTimeoutMs: 500,
        halfOpenMaxProbes: 2,
      });

    this.circuitBreaker.onStateChange((from, to, reason) => {
      this.logger.warn(
        `[CircuitBreaker:redis-transfer-idempotency] ${from} -> ${to} (${reason})`,
      );
    });

    if (!config) return;

    this.redis = new Redis({
      host: config.host,
      port: config.port,
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      connectTimeout: 2000,
      commandTimeout: 500,
      enableOfflineQueue: false,
    });

    this.redis.on("error", (err) => {
      this.logger.debug(`Redis transfer idempotency error: ${err.message}`);
      this.circuitBreaker.recordFailure(err.message);
    });

    this.redis.on("close", () => {
      if (!this.shuttingDown) {
        this.circuitBreaker.tripOpen("redis_transfer_idempotency_closed");
      }
    });

    this.redis.connect().catch((err) => {
      this.logger.warn(
        `Redis transfer idempotency unavailable (${err.message}), falling back to DB unique constraint.`,
      );
      this.circuitBreaker.tripOpen(`initial_connect_failed: ${err.message}`);
    });
  }

  getCircuitState(): CircuitState {
    return this.circuitBreaker.getState();
  }

  async waitUntilReady(timeoutMs: number = 3000): Promise<boolean> {
    if (!this.redis) return false;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.redis.status === "ready") return true;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return false;
  }

  private canUseRedis(): boolean {
    return (
      Boolean(this.redis) &&
      this.redis!.status === "ready" &&
      this.circuitBreaker.getState() !== "OPEN"
    );
  }

  private buildKey(sourceAccountId: string, idempotencyKey: string): string {
    return `transfer:idem:${sourceAccountId}:${idempotencyKey}`;
  }

  async begin(
    input: BeginTransferIdempotencyInput,
  ): Promise<BeginTransferIdempotencyResult> {
    if (!this.canUseRedis()) {
      return { status: "BYPASS" };
    }

    const key = this.buildKey(input.sourceAccountId, input.idempotencyKey);
    const lockToken = randomUUID();
    const lockPayload = JSON.stringify({
      state: "IN_PROGRESS",
      lockToken,
      initiatedByUserId: input.initiatedByUserId,
      payloadHash: input.payloadHash,
    } satisfies StoredIdempotencyRecord);

    for (let attempt = 0; attempt < 2; attempt++) {
      const luaResult = await this.circuitBreaker.execute<
        [string, string] | null
      >(
        async () => {
          if (!this.redis || this.redis.status !== "ready") {
            throw new Error("Redis transfer idempotency client not ready");
          }
          return (await this.redis.eval(
            ACQUIRE_OR_GET_LUA,
            1,
            key,
            lockPayload,
            String(LOCK_TTL_MS),
          )) as [string, string];
        },
        () => null,
      );

      if (!luaResult) {
        return { status: "BYPASS" };
      }

      const [tag, rawExisting] = luaResult;
      if (tag === "ACQUIRED") {
        return { status: "ACQUIRED", lockToken };
      }
      if (tag === "RETRY") {
        continue;
      }

      const evaluated = this.evaluateStoredRecord(rawExisting, input);
      if (evaluated) {
        return evaluated;
      }

      // Đang IN_PROGRESS bởi một request song song -> chờ hoàn tất và lấy kết quả replay
      const polled = await this.waitForCompletion(key, lockPayload, input);
      if (polled) {
        return polled;
      }
    }

    return { status: "BYPASS" };
  }

  async complete(input: CompleteTransferIdempotencyInput): Promise<void> {
    if (!this.canUseRedis()) return;

    const key = this.buildKey(input.sourceAccountId, input.idempotencyKey);
    const completedPayload = JSON.stringify({
      state: "COMPLETED",
      initiatedByUserId: input.initiatedByUserId,
      payloadHash: input.payloadHash,
      transfer: {
        id: input.transfer.id,
        sourceAccountId: input.transfer.sourceAccountId,
        destinationAccountId: input.transfer.destinationAccountId,
        initiatedByUserId: input.transfer.initiatedByUserId,
        amount: String(input.transfer.amount),
        description: input.transfer.description ?? null,
        idempotencyKey: input.transfer.idempotencyKey,
        status: input.transfer.status,
        createdAt:
          input.transfer.createdAt instanceof Date
            ? input.transfer.createdAt.toISOString()
            : String(input.transfer.createdAt),
      },
    } satisfies StoredIdempotencyRecord);

    await this.circuitBreaker.execute<void>(
      async () => {
        if (!this.redis || this.redis.status !== "ready") {
          throw new Error("Redis transfer idempotency client not ready");
        }
        await this.redis.set(
          key,
          completedPayload,
          "EX",
          COMPLETED_TTL_SECONDS,
        );
      },
      () => undefined,
    );
  }

  async abort(
    sourceAccountId: string,
    idempotencyKey: string,
    lockToken: string,
  ): Promise<void> {
    if (!this.canUseRedis()) return;

    const key = this.buildKey(sourceAccountId, idempotencyKey);
    await this.circuitBreaker.execute<void>(
      async () => {
        if (!this.redis || this.redis.status !== "ready") {
          throw new Error("Redis transfer idempotency client not ready");
        }
        await this.redis.eval(ABORT_LOCK_LUA, 1, key, lockToken);
      },
      () => undefined,
    );
  }

  private evaluateStoredRecord(
    rawExisting: string,
    input: BeginTransferIdempotencyInput,
  ): BeginTransferIdempotencyResult | null {
    let record: StoredIdempotencyRecord;
    try {
      record = JSON.parse(rawExisting) as StoredIdempotencyRecord;
    } catch {
      return { status: "BYPASS" };
    }

    // Kiểm tra quyền sở hữu trước tiên để bảo toàn quy tắc 404 (chống IDOR)
    if (record.initiatedByUserId !== input.initiatedByUserId) {
      return { status: "FORBIDDEN_OWNER" };
    }

    if (record.payloadHash !== input.payloadHash) {
      return { status: "PAYLOAD_MISMATCH" };
    }

    if (record.state === "COMPLETED" && record.transfer) {
      return {
        status: "REPLAY",
        transfer: deserializeTransfer(record.transfer),
      };
    }

    return null;
  }

  private async waitForCompletion(
    key: string,
    lockPayload: string,
    input: BeginTransferIdempotencyInput,
  ): Promise<BeginTransferIdempotencyResult | null> {
    const deadline = Date.now() + POLL_MAX_WAIT_MS;

    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));

      if (!this.canUseRedis()) {
        return { status: "BYPASS" };
      }

      let failed = false;
      const raw = await this.circuitBreaker.execute<string | null>(
        async () => {
          if (!this.redis || this.redis.status !== "ready") {
            throw new Error("Redis transfer idempotency client not ready");
          }
          return this.redis.get(key);
        },
        () => {
          failed = true;
          return null;
        },
      );

      if (failed) {
        return { status: "BYPASS" };
      }

      if (raw === null) {
        // Request đầu đã gặp lỗi và gọi abort() giải phóng key -> thử giành quyền thực thi
        const lockToken = (JSON.parse(lockPayload) as StoredIdempotencyRecord).lockToken!;
        const reacquire = await this.circuitBreaker.execute<[string, string] | null>(
          async () =>
            (await this.redis!.eval(
              ACQUIRE_OR_GET_LUA,
              1,
              key,
              lockPayload,
              String(LOCK_TTL_MS),
            )) as [string, string],
          () => null,
        );
        if (!reacquire) return { status: "BYPASS" };
        if (reacquire[0] === "ACQUIRED") {
          return { status: "ACQUIRED", lockToken };
        }
        if (reacquire[0] === "EXISTING") {
          const evaluated = this.evaluateStoredRecord(reacquire[1], input);
          if (evaluated) return evaluated;
        }
        continue;
      }

      const evaluated = this.evaluateStoredRecord(raw, input);
      if (evaluated) {
        return evaluated;
      }
    }

    return { status: "IN_PROGRESS" };
  }

  async onModuleDestroy(): Promise<void> {
    this.shuttingDown = true;
    if (this.redis?.status === "ready") {
      await this.redis.quit().catch(() => {});
    } else if (this.redis && this.redis.status !== "end") {
      this.redis.disconnect();
    }
  }
}
