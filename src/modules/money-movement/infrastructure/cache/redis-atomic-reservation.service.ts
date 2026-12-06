import { randomUUID } from "node:crypto";
import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from "@nestjs/common";
import { ConfigType } from "@nestjs/config";
import Redis from "ioredis";
import { redisConfig } from "@src/common/config";
import {
  CircuitBreaker,
  CircuitBreakerSnapshot,
  CircuitState,
} from "@src/common/resilience";
import type { TransactionEntryRecord } from "../../application/ports/unit-of-work.port";
import {
  AccountBalanceCache,
  BalanceReservationPort,
  QueuedWithdrawalItem,
  ReserveResult,
  ReserveStatus,
} from "../../application/ports/balance-reservation.port";

export const REDIS_RESERVATION_CIRCUIT_BREAKER = "REDIS_RESERVATION_CIRCUIT_BREAKER";

const CACHE_TTL = 300;
const MAX_SAFE_AMOUNT = 9_007_199_254_740_991n;
const SETTLEMENT_QUEUE_KEY = "queue:withdraw:settlement";

// lua nap so du lan dau, neu key da co san thi bo qua de khong ghi de so du moi
const SEED_LUA = `
local key = KEYS[1]
if redis.call('EXISTS', key) == 1 then
  return 0
end
redis.call('HSET', key, 'userId', ARGV[1], 'status', ARGV[2], 'balance', ARGV[3])
redis.call('EXPIRE', key, tonumber(ARGV[4]))
return 1
`;

// lua tru tien va day luon lenh vao hang doi ghi nen trong cung 1 thao tac nguyen tu
const DEBIT_LUA = `
local accKey = KEYS[1]
local idemKey = KEYS[2]
local queueKey = KEYS[3]
local reqUserId = ARGV[1]
local amount = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])
local txId = ARGV[4]
local createdAt = ARGV[5]
local hasDesc = ARGV[6]
local descVal = ARGV[7]
local rawIdemKey = ARGV[8]
local accountId = ARGV[9]

if redis.call('EXISTS', accKey) == 0 then
  return { 'MISS', '0' }
end

local ownerId = redis.call('HGET', accKey, 'userId')
if ownerId ~= reqUserId then
  return { 'NOT_OWNER', '0' }
end

if idemKey ~= '' then
  local cachedTx = redis.call('GET', idemKey)
  if cachedTx then
    return { 'REPLAY', cachedTx }
  end
end

local status = redis.call('HGET', accKey, 'status')
if status == 'FROZEN' then
  return { 'FROZEN', '0' }
end
if status ~= 'ACTIVE' then
  return { 'CLOSED', '0' }
end

local balance = tonumber(redis.call('HGET', accKey, 'balance'))
if balance == nil or balance < amount then
  return { 'INSUFFICIENT_FUNDS', tostring(balance or 0) }
end

local nextBalance = balance - amount
redis.call('HSET', accKey, 'balance', tostring(nextBalance))
redis.call('EXPIRE', accKey, ttl)

local payload = cjson.encode({
  id = txId,
  accountId = accountId,
  userId = reqUserId,
  amount = tostring(amount),
  balanceAfter = tostring(nextBalance),
  description = hasDesc == '1' and descVal or cjson.null,
  idempotencyKey = rawIdemKey ~= '' and rawIdemKey or cjson.null,
  createdAt = createdAt
})

if idemKey ~= '' then
  redis.call('SET', idemKey, payload, 'EX', ttl)
end

redis.call('RPUSH', queueKey, payload)
return { 'OK', payload }
`;

// lua cong tra lai tien tren redis neu can hoan tac
const RELEASE_LUA = `
local accKey = KEYS[1]
local amount = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])

if redis.call('EXISTS', accKey) == 0 then
  return 0
end

local balance = tonumber(redis.call('HGET', accKey, 'balance'))
if balance == nil then
  return 0
end

redis.call('HSET', accKey, 'balance', tostring(balance + amount))
redis.call('EXPIRE', accKey, ttl)
return 1
`;

const LOCK_SETTLEMENT_KEY = "lock:withdraw:settlement";

// lua lay 1 lo lenh tu dau hang doi va cat khoi danh sach trong cung 1 lenh
const POP_BATCH_LUA = `
local queueKey = KEYS[1]
local limit = tonumber(ARGV[1])
local items = redis.call('LRANGE', queueKey, 0, limit - 1)
if #items > 0 then
  redis.call('LTRIM', queueKey, #items, -1)
end
return items
`;

// lua xac nhan xoa lo lenh dau hang doi chi khi phan tu dau khop expectedFirstId
const ACK_BATCH_LUA = `
local queueKey = KEYS[1]
local count = tonumber(ARGV[1])
local expectedFirstId = ARGV[2]
if expectedFirstId and expectedFirstId ~= '' then
  local headRaw = redis.call('LINDEX', queueKey, 0)
  if not headRaw then
    return 0
  end
  local ok, head = pcall(cjson.decode, headRaw)
  if not ok or type(head) ~= 'table' or tostring(head['id']) ~= expectedFirstId then
    return 0
  end
end
redis.call('LTRIM', queueKey, count, -1)
return 1
`;

// lua nha khoa phan tan dung ownerId de tranh worker khac xoa nham khoa
const RELEASE_SETTLEMENT_LOCK_LUA = `
local lockKey = KEYS[1]
local ownerId = ARGV[1]
if redis.call('GET', lockKey) == ownerId then
  return redis.call('DEL', lockKey)
end
return 0
`;

function toTransactionRecord(item: QueuedWithdrawalItem): TransactionEntryRecord {
  return {
    id: item.id,
    accountId: item.accountId,
    transferId: null,
    transactionType: "DEBIT",
    referenceType: "CASH_WITHDRAWAL",
    amount: item.amount,
    balanceAfter: item.balanceAfter,
    status: "COMPLETED",
    description: item.description,
    idempotencyKey: item.idempotencyKey,
    createdAt: new Date(item.createdAt),
  };
}

@Injectable()
export class RedisAtomicReservationService
  implements BalanceReservationPort, OnModuleDestroy
{
  private readonly logger = new Logger(RedisAtomicReservationService.name);
  private readonly redis?: Redis;
  private readonly circuitBreaker: CircuitBreaker;
  private shuttingDown = false;
  private hasDisconnected = false;

  constructor(
    @Optional()
    @Inject(redisConfig.KEY)
    config?: ConfigType<typeof redisConfig>,
    @Optional()
    @Inject(REDIS_RESERVATION_CIRCUIT_BREAKER)
    circuitBreaker?: CircuitBreaker,
  ) {
    this.circuitBreaker =
      circuitBreaker ??
      new CircuitBreaker({
        name: "redis-balance-reservation",
        failureThreshold: 5,
        resetTimeoutMs: 10_000,
        successThreshold: 2,
        commandTimeoutMs: 500,
        halfOpenMaxProbes: 1,
      });

    this.circuitBreaker.onStateChange((from, to, reason) => {
      this.logger.warn(
        `[CircuitBreaker:redis-balance-reservation] ${from} -> ${to} (${reason})`,
      );
    });

    if (!config) return;

    // ket noi redis voi che do khong xep hang lenh khi mat mang de fallback nhanh sang db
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
      this.logger.warn(`redis reservation error: ${err.message}`);
      this.circuitBreaker.recordFailure(err.message);
    });

    this.redis.on("close", () => {
      if (!this.shuttingDown) {
        this.hasDisconnected = true;
        this.circuitBreaker.tripOpen("redis_connection_closed");
      }
    });

    this.redis.on("ready", () => {
      // Khi Redis sống lại sau sự cố, xóa các key số dư cũ (res:account:*) có thể bị lệch
      // với các giao dịch fallback đã ghi xuống Postgres trong lúc Redis tắt (giữ nguyên queue settlement)
      if (this.hasDisconnected) {
        this.hasDisconnected = false;
        void this.clearStaleAccountKeysAfterReconnect();
      }
    });

    this.redis.connect().catch((err) => {
      this.logger.warn(`khong ket noi duoc redis, chuyen sang dung db lock: ${err.message}`);
      this.hasDisconnected = true;
      this.circuitBreaker.tripOpen(`initial_connect_failed: ${err.message}`);
    });
  }

  private async clearStaleAccountKeysAfterReconnect(): Promise<void> {
    if (!this.redis || !this.isReady() || typeof this.redis.scan !== "function") return;
    try {
      let cursor = "0";
      do {
        const [nextCursor, keys] = await this.redis.scan(
          cursor,
          "MATCH",
          "res:account:*",
          "COUNT",
          100,
        );
        cursor = nextCursor;
        if (keys.length > 0) {
          await this.redis.del(...keys);
        }
      } while (cursor !== "0");
    } catch (err) {
      this.logger.warn(
        `xoa key so du cu sau khi redis ket noi lai that bai: ${(err as Error).message}`,
      );
    }
  }

  getCircuitState(): CircuitState {
    return this.circuitBreaker.getState();
  }

  getCircuitSnapshot(): CircuitBreakerSnapshot {
    return this.circuitBreaker.getSnapshot();
  }

  async waitUntilReady(timeoutMs: number = 3000): Promise<boolean> {
    if (!this.redis) return false;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.redis.status === "ready") {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return false;
  }

  private isReady(): boolean {
    return this.redis?.status === "ready";
  }

  private canUseRedis(): boolean {
    return (
      Boolean(this.redis) &&
      this.isReady() &&
      this.circuitBreaker.getState() !== "OPEN"
    );
  }

  private accKey(accountId: string): string {
    return `res:account:${accountId}`;
  }

  private idemKey(accountId: string, key?: string): string {
    return key ? `res:idem:${accountId}:${key}` : "";
  }

  private initLockKey(accountId: string): string {
    return `res:init:${accountId}`;
  }

  private isSafeNumber(value: string): boolean {
    try {
      const n = BigInt(value);
      return n >= 0n && n <= MAX_SAFE_AMOUNT;
    } catch {
      return false;
    }
  }

  async seedAccount(data: AccountBalanceCache): Promise<void> {
    if (!this.canUseRedis() || !this.isSafeNumber(data.balance)) return;

    await this.circuitBreaker.execute<void>(
      async () => {
        await this.redis!.eval(
          SEED_LUA,
          1,
          this.accKey(data.accountId),
          data.userId,
          data.status,
          data.balance,
          String(CACHE_TTL),
        );
      },
      () => undefined,
    );
  }

  async syncAccount(data: AccountBalanceCache): Promise<void> {
    if (!this.canUseRedis()) return;

    if (!this.isSafeNumber(data.balance)) {
      await this.invalidate(data.accountId);
      return;
    }

    await this.circuitBreaker.execute<void>(
      async () => {
        const key = this.accKey(data.accountId);
        await this.redis!.hset(key, {
          userId: data.userId,
          status: data.status,
          balance: data.balance,
        });
        await this.redis!.expire(key, CACHE_TTL);
      },
      () => undefined,
    );
  }

  async reserveDebit(
    accountId: string,
    userId: string,
    amount: string,
    idempotencyKey?: string,
    description?: string | null,
  ): Promise<ReserveResult> {
    if (!this.redis || !this.isSafeNumber(amount)) {
      return { status: "FALLBACK" };
    }

    return this.circuitBreaker.execute<ReserveResult>(
      async () => {
        if (!this.isReady()) {
          throw new Error(`Redis client not ready (status: ${this.redis!.status})`);
        }

        const txId = randomUUID();
        const createdAt = new Date().toISOString();
        const hasDesc = description !== undefined && description !== null ? "1" : "0";

        const res = (await this.redis!.eval(
          DEBIT_LUA,
          3,
          this.accKey(accountId),
          this.idemKey(accountId, idempotencyKey),
          SETTLEMENT_QUEUE_KEY,
          userId,
          amount,
          String(CACHE_TTL),
          txId,
          createdAt,
          hasDesc,
          description ?? "",
          idempotencyKey ?? "",
          accountId,
        )) as [ReserveStatus, string];

        const status = res[0];
        const payload = res[1];

        if (status === "OK") {
          const parsed = JSON.parse(payload) as QueuedWithdrawalItem;
          return {
            status: "OK",
            remainingBalance: parsed.balanceAfter,
            queuedTransaction: toTransactionRecord(parsed),
          };
        }

        if (status === "REPLAY") {
          // neu key cu chi luu "1" (tu luong dong bo) thi cho xuong db lay hoa don cu
          if (payload === "1") {
            return { status: "REPLAY" };
          }
          const parsed = JSON.parse(payload) as QueuedWithdrawalItem;
          return {
            status: "REPLAY",
            replayedTransaction: toTransactionRecord(parsed),
          };
        }

        return { status, remainingBalance: payload };
      },
      () => ({ status: "FALLBACK" }),
    );
  }

  async releaseDebit(accountId: string, amount: string): Promise<void> {
    if (!this.canUseRedis() || !this.isSafeNumber(amount)) return;

    let failed = false;
    await this.circuitBreaker.execute<void>(
      async () => {
        await this.redis!.eval(
          RELEASE_LUA,
          1,
          this.accKey(accountId),
          amount,
          String(CACHE_TTL),
        );
      },
      () => {
        failed = true;
      },
    );

    if (failed) {
      await this.invalidate(accountId);
    }
  }

  async markIdempotencyKey(accountId: string, idempotencyKey: string): Promise<void> {
    if (!this.canUseRedis()) return;

    await this.circuitBreaker.execute<void>(
      async () => {
        await this.redis!.set(this.idemKey(accountId, idempotencyKey), "1", "EX", CACHE_TTL);
      },
      () => undefined,
    );
  }

  async invalidate(accountId: string): Promise<void> {
    if (!this.canUseRedis()) return;

    await this.circuitBreaker.execute<void>(
      async () => {
        await this.redis!.del(this.accKey(accountId));
      },
      () => undefined,
    );
  }

  async hasPendingSettlement(): Promise<boolean> {
    if (!this.canUseRedis()) return false;

    return this.circuitBreaker.execute<boolean>(
      async () => (await this.redis!.llen(SETTLEMENT_QUEUE_KEY)) > 0,
      () => false,
    );
  }

  async peekSettlementBatch(limit: number): Promise<QueuedWithdrawalItem[]> {
    if (!this.canUseRedis() || limit <= 0) return [];

    return this.circuitBreaker.execute<QueuedWithdrawalItem[]>(
      async () => {
        const rawItems = await this.redis!.lrange(SETTLEMENT_QUEUE_KEY, 0, limit - 1);
        return rawItems.map((raw) => JSON.parse(raw) as QueuedWithdrawalItem);
      },
      () => [],
    );
  }

  async ackSettlementBatch(count: number, expectedFirstId?: string): Promise<void> {
    if (!this.canUseRedis() || count <= 0) return;

    await this.circuitBreaker.execute<void>(
      async () => {
        if (expectedFirstId) {
          await this.redis!.eval(
            ACK_BATCH_LUA,
            1,
            SETTLEMENT_QUEUE_KEY,
            String(count),
            expectedFirstId,
          );
          return;
        }
        await this.redis!.ltrim(SETTLEMENT_QUEUE_KEY, count, -1);
      },
      () => undefined,
    );
  }

  async acquireSettlementLock(ownerId: string, ttlMs = 5000): Promise<boolean> {
    if (!this.canUseRedis()) return false;

    return this.circuitBreaker.execute<boolean>(
      async () => {
        const result = await this.redis!.set(
          LOCK_SETTLEMENT_KEY,
          ownerId,
          "PX",
          ttlMs,
          "NX",
        );
        return result === "OK";
      },
      () => false,
    );
  }

  async releaseSettlementLock(ownerId: string): Promise<void> {
    if (!this.canUseRedis()) return;

    await this.circuitBreaker.execute<void>(
      async () => {
        await this.redis!.eval(
          RELEASE_SETTLEMENT_LOCK_LUA,
          1,
          LOCK_SETTLEMENT_KEY,
          ownerId,
        );
      },
      () => undefined,
    );
  }

  async popSettlementBatch(limit: number): Promise<QueuedWithdrawalItem[]> {
    if (!this.canUseRedis() || limit <= 0) return [];

    return this.circuitBreaker.execute<QueuedWithdrawalItem[]>(
      async () => {
        const rawItems = (await this.redis!.eval(
          POP_BATCH_LUA,
          1,
          SETTLEMENT_QUEUE_KEY,
          String(limit),
        )) as string[];

        return rawItems.map((raw) => JSON.parse(raw) as QueuedWithdrawalItem);
      },
      () => [],
    );
  }

  async requeueSettlementBatch(items: QueuedWithdrawalItem[]): Promise<void> {
    if (!this.canUseRedis() || items.length === 0) return;

    await this.circuitBreaker.execute<void>(
      async () => {
        // day nguoc lai vao dau danh sach de giu dung thu tu cu
        const reversed = [...items].reverse().map((item) => JSON.stringify(item));
        await this.redis!.lpush(SETTLEMENT_QUEUE_KEY, ...reversed);
      },
      () => undefined,
    );
  }

  async acquireInitLock(accountId: string): Promise<boolean> {
    if (!this.canUseRedis()) return true;

    return this.circuitBreaker.execute<boolean>(
      async () => {
        const res = await this.redis!.set(this.initLockKey(accountId), "1", "PX", 3000, "NX");
        return res === "OK";
      },
      () => true,
    );
  }

  async releaseInitLock(accountId: string): Promise<void> {
    if (!this.canUseRedis()) return;

    await this.circuitBreaker.execute<void>(
      async () => {
        await this.redis!.del(this.initLockKey(accountId));
      },
      () => undefined,
    );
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
