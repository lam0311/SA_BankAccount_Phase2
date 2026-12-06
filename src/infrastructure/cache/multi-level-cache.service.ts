import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigType } from '@nestjs/config';
import Redis from 'ioredis';
import { LRUCache } from 'lru-cache';
import redisConfig from '@src/common/config/redis.config';
import { CircuitBreaker } from '@src/common/resilience';

export const CACHE_INVALIDATION_CHANNEL = 'sa_bank:cache:l1:invalidate';

export interface CacheInvalidateOptions {
  readonly throwOnError?: boolean;
}

export interface CacheInvalidationMessage {
  readonly originId: string;
  readonly type: 'key' | 'pattern';
  readonly target: string;
}

export interface GetOrSetOptions {
  readonly cacheNull?: boolean;
  readonly indexKey?: string;
}

type InvalidationListener = (message: CacheInvalidationMessage) => void;

const DEFAULT_SCAN_COUNT = 1000;

// Xóa đồng thời danh sách key chỉ định + các key con nằm trong Set index + phát Pub/Sub trong 1 RTT duy nhất (O(1))
const INVALIDATE_KEYS_AND_INDEX_LUA = `
local channel = ARGV[1]
local originId = ARGV[2]
local indexKey = ARGV[3]
local pattern = ARGV[4]
local keyCount = #KEYS

if keyCount > 0 then
  redis.call('UNLINK', unpack(KEYS))
  for i = 1, keyCount do
    redis.call('PUBLISH', channel, cjson.encode({ originId = originId, type = 'key', target = KEYS[i] }))
  end
end

if indexKey ~= '' then
  local members = redis.call('SMEMBERS', indexKey)
  if #members > 0 then
    redis.call('UNLINK', unpack(members))
    redis.call('DEL', indexKey)
  end
  if pattern ~= '' then
    redis.call('PUBLISH', channel, cjson.encode({ originId = originId, type = 'pattern', target = pattern }))
  end
end

return 1
`;

@Injectable()
export class MultiLevelCacheService implements OnModuleDestroy {
  private readonly logger = new Logger(MultiLevelCacheService.name);
  private readonly instanceId = randomUUID();
  private readonly redisClient: Redis;
  private readonly redisSubscriber: Redis;
  private readonly l1Cache: LRUCache<string, string>;
  private readonly circuitBreaker: CircuitBreaker;
  private shuttingDown = false;
  private hasSubscriberDisconnected = false;
  private subscribingPromise: Promise<void> | null = null;

  // TSK-17: Single-Flight (gom concurrent cache-miss vào 1 Promise) & chống Stale Write-Back
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly invalidatedInFlight = new Set<string>();
  private readonly invalidationListeners = new Set<InvalidationListener>();
  private subscribed = false;

  constructor(
    @Inject(redisConfig.KEY)
    private readonly config: ConfigType<typeof redisConfig>,
  ) {
    // 1. Tầng L1: In-Memory LRU Cache (RAM Node.js cục bộ từng instance)
    this.l1Cache = new LRUCache<string, string>({
      max: 1000, // Tối đa 1000 keys
      ttl: 15 * 1000, // TTL mặc định L1: 15 giây
    });

    // Circuit Breaker bảo vệ luồng đọc/xóa cache L2 — fail-fast < 0.1ms khi Redis sập/treo
    // halfOpenMaxProbes = 3 để trọn bộ 1 lệnh invalidateAccount (Promise.all 3 key) thăm dò sạch sẽ
    this.circuitBreaker = new CircuitBreaker({
      name: 'redis-multi-level-cache',
      failureThreshold: 5,
      resetTimeoutMs: 10_000,
      successThreshold: 2,
      commandTimeoutMs: 500,
      halfOpenMaxProbes: 3,
    });

    // 2. Tầng L2: Redis Cache dùng chung (enableOfflineQueue: false để không treo request khi Redis tắt)
    const redisOptions = {
      host: this.config.host,
      port: this.config.port,
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      connectTimeout: 2000,
      commandTimeout: 500,
      enableOfflineQueue: false,
    };

    // Tách riêng cấu hình cho Pub/Sub subscriber (tránh xung đột với enableOfflineQueue/commandTimeout khi reconnect)
    const subscriberOptions = {
      host: this.config.host,
      port: this.config.port,
      lazyConnect: true,
      connectTimeout: 2000,
      commandTimeout: undefined,
      enableOfflineQueue: true,
      maxRetriesPerRequest: null,
    };

    this.redisClient = new Redis(redisOptions);
    this.redisClient.on('error', (err) => {
      this.logger.debug(`Redis client error: ${err.message}`);
      this.circuitBreaker.recordFailure(err.message);
    });
    this.redisClient.on('close', () => {
      if (!this.shuttingDown) {
        this.circuitBreaker.tripOpen('redis_cache_connection_closed');
      }
    });

    // 3. Kênh Redis Pub/Sub chuyên biệt để đồng bộ xóa L1 giữa nhiều instance Node.js
    this.redisSubscriber =
      typeof this.redisClient.duplicate === 'function'
        ? this.redisClient.duplicate(subscriberOptions)
        : new Redis(subscriberOptions);

    this.redisSubscriber.on('error', (err) => {
      this.logger.debug(`Redis subscriber error: ${err.message}`);
    });
    this.redisSubscriber.on('message', (channel: string, message: string) => {
      this.handleInvalidationMessage(channel, message);
    });
    this.redisSubscriber.on('ready', () => {
      if (!this.shuttingDown) {
        void this.subscribeInvalidationChannel().catch((err) => {
          this.logger.warn(
            `Redis Pub/Sub resubscribe failed: ${(err as Error).message}`,
          );
        });
      }
    });
    this.redisSubscriber.on('close', () => {
      this.subscribed = false;
      if (!this.shuttingDown) {
        this.hasSubscriberDisconnected = true;
      }
    });

    this.redisClient.connect().catch((err) => {
      this.logger.warn(
        `Redis connection failed: ${err.message}. Running degraded with L1 only.`,
      );
      this.circuitBreaker.tripOpen(`initial_connect_failed: ${err.message}`);
    });

    this.initSubscriber().catch((err) => {
      this.logger.warn(
        `Redis Pub/Sub subscriber failed: ${err.message}. Cross-instance L1 sync degraded.`,
      );
    });
  }

  private canUseRedis(): boolean {
    return (
      this.redisClient.status === 'ready' &&
      this.circuitBreaker.getState() !== 'OPEN'
    );
  }

  getInstanceId(): string {
    return this.instanceId;
  }

  hasInL1(key: string): boolean {
    return this.l1Cache.has(key);
  }

  onL1Invalidated(listener: InvalidationListener): () => void {
    this.invalidationListeners.add(listener);
    return () => {
      this.invalidationListeners.delete(listener);
    };
  }

  /**
   * Chờ Redis Command Client và Pub/Sub Subscriber sẵn sàng (phục vụ khởi động/kiểm thử).
   */
  async waitUntilReady(timeoutMs: number = 3000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (
        this.redisClient.status === 'ready' &&
        this.redisSubscriber.status === 'ready' &&
        this.subscribed
      ) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return false;
  }

  private async initSubscriber(): Promise<void> {
    await this.redisSubscriber.connect();
    if (!this.subscribed) {
      await this.subscribeInvalidationChannel();
    }
  }

  /**
   * Đăng ký (hoặc đăng ký lại sau khi Redis reconnect) kênh Pub/Sub invalidation.
   * Nếu subscriber vừa mất kết nối trước đó, xóa sạch toàn bộ L1 RAM ngay sau khi
   * subscribe thành công để quét hết dữ liệu có thể đã bị trôi tin nhắn Pub/Sub (0% stale data).
   */
  private async subscribeInvalidationChannel(): Promise<void> {
    if (this.subscribingPromise) {
      return this.subscribingPromise;
    }

    const work = (async () => {
      await this.redisSubscriber.subscribe(CACHE_INVALIDATION_CHANNEL);
      this.subscribed = true;

      if (this.hasSubscriberDisconnected) {
        this.hasSubscriberDisconnected = false;
        this.l1Cache.clear();
        for (const key of this.inFlight.keys()) {
          this.invalidatedInFlight.add(key);
        }
        this.logger.warn(
          'Redis Pub/Sub reconnected -> resubscribed and cleared local L1 cache to prevent stale data.',
        );
      }
    })();

    this.subscribingPromise = work;
    try {
      await work;
    } finally {
      if (this.subscribingPromise === work) {
        this.subscribingPromise = null;
      }
    }
  }

  /**
   * Nhận thông điệp Pub/Sub từ các instance khác để xóa L1 RAM cục bộ tức thì.
   */
  handleInvalidationMessage(channel: string, rawMessage: string): void {
    if (channel !== CACHE_INVALIDATION_CHANNEL) {
      return;
    }

    try {
      const parsed = JSON.parse(rawMessage) as Partial<CacheInvalidationMessage>;
      if (!parsed || typeof parsed.target !== 'string') {
        return;
      }
      // Bỏ qua thông điệp do chính instance này vừa phát đi
      if (parsed.originId === this.instanceId) {
        return;
      }

      if (parsed.type === 'key') {
        this.evictLocalKey(parsed.target);
      } else if (parsed.type === 'pattern') {
        this.evictL1ByPattern(parsed.target);
      }

      for (const listener of this.invalidationListeners) {
        listener(parsed as CacheInvalidationMessage);
      }
    } catch (error) {
      this.logger.warn(`Invalid cache invalidation message ignored: ${error}`);
    }
  }

  async get<T>(key: string): Promise<T | null> {
    // Bước 1: Kiểm tra L1
    const l1Hit = this.l1Cache.get(key);
    if (l1Hit !== undefined) {
      return JSON.parse(l1Hit) as T;
    }

    // Bước 2: Miss L1 -> Kiểm tra L2 dưới sự bảo vệ của Circuit Breaker (fail-fast khi Redis tắt)
    if (!this.canUseRedis()) {
      return null;
    }

    const l2Hit = await this.circuitBreaker.execute<string | null>(
      async () => this.redisClient.get(key),
      () => null,
    );

    if (l2Hit !== null) {
      // Nạp ngược lại vào L1
      this.l1Cache.set(key, l2Hit);
      return JSON.parse(l2Hit) as T;
    }

    return null;
  }

  /**
   * TSK-17: Single-Flight (Chống Cache Stampede / Thundering Herd).
   * Nếu có N request đồng thời cùng miss 1 key, chỉ request ĐẦU TIÊN gọi `fetcher()`
   * (truy vấn DB); N-1 request còn lại dùng chung Promise đang bay và nhận cùng kết quả.
   */
  async getOrSet<T>(
    key: string,
    ttlSeconds: number,
    fetcher: () => Promise<T>,
    options: GetOrSetOptions = {},
  ): Promise<T> {
    // Fast-path: kiểm tra L1 đồng bộ trong RAM (< 0.1ms)
    const l1Hit = this.l1Cache.get(key);
    if (l1Hit !== undefined) {
      return JSON.parse(l1Hit) as T;
    }

    // Nếu đã có request khác đang bay cho cùng key -> chờ chung Promise đó
    const existingFlight = this.inFlight.get(key);
    if (existingFlight) {
      return (await existingFlight) as T;
    }

    // Tạo duy nhất 1 Promise thực thi L2 lookup -> DB fetcher -> backfill Cache
    const flight = (async (): Promise<T> => {
      if (this.canUseRedis()) {
        const l2Hit = await this.circuitBreaker.execute<string | null>(
          async () => this.redisClient.get(key),
          () => null,
        );
        if (l2Hit !== null) {
          if (!this.invalidatedInFlight.has(key)) {
            this.l1Cache.set(key, l2Hit, {
              ttl: Math.min(ttlSeconds, 15) * 1000,
            });
          }
          return JSON.parse(l2Hit) as T;
        }
      }

      // Miss cả L1 & L2 -> Gọi DB đúng 1 lần duy nhất
      const value = await fetcher();

      const shouldCache =
        (value !== null && value !== undefined) || options.cacheNull === true;

      if (shouldCache && !this.invalidatedInFlight.has(key)) {
        await this.set(key, value, ttlSeconds, options.indexKey);
      }

      return value;
    })();

    // Lưu vào inFlight ĐỒNG BỘ trước bất kỳ lệnh await nào để gom toàn bộ concurrent callers
    this.inFlight.set(key, flight);

    try {
      return await flight;
    } finally {
      this.inFlight.delete(key);
      this.invalidatedInFlight.delete(key);
    }
  }

  async set(
    key: string,
    value: unknown,
    ttlSeconds: number = 60,
    indexKey?: string,
  ): Promise<void> {
    const serialized = JSON.stringify(value);

    // Ghi vào L1
    this.l1Cache.set(key, serialized, {
      ttl: Math.min(ttlSeconds, 15) * 1000,
    });

    // Ghi vào L2 (bỏ qua ngay nếu Redis đang tắt / mạch OPEN)
    if (!this.canUseRedis()) {
      return;
    }

    await this.circuitBreaker.execute<void>(
      async () => {
        if (indexKey && typeof this.redisClient.sadd === 'function') {
          const indexTtl = Math.max(ttlSeconds + 5, 60);
          await Promise.all([
            this.redisClient.setex(key, ttlSeconds, serialized),
            this.redisClient.sadd(indexKey, key),
            this.redisClient.expire(indexKey, indexTtl),
          ]);
        } else {
          await this.redisClient.setex(key, ttlSeconds, serialized);
        }
      },
      () => undefined,
    );
  }

  async invalidateKeysAndIndex(
    keys: readonly string[],
    indexKey?: string,
    pattern?: string,
    options?: CacheInvalidateOptions,
  ): Promise<void> {
    for (const key of keys) {
      this.evictLocalKey(key);
    }
    if (pattern) {
      this.evictL1ByPattern(pattern);
    }

    if (!this.canUseRedis()) {
      if (options?.throwOnError) {
        throw new Error('Redis cache unavailable (circuit open or disconnected)');
      }
      return;
    }

    if (typeof this.redisClient.eval !== 'function') {
      await Promise.all([
        ...keys.map((key) => this.del(key, options)),
        ...(pattern ? [this.delByPattern(pattern, options)] : []),
      ]);
      return;
    }

    let capturedError: unknown = null;
    const completed = await this.circuitBreaker.execute<boolean>(
      async () => {
        try {
          await this.redisClient.eval(
            INVALIDATE_KEYS_AND_INDEX_LUA,
            keys.length,
            ...keys,
            CACHE_INVALIDATION_CHANNEL,
            this.instanceId,
            indexKey ?? '',
            pattern ?? '',
          );
          return true;
        } catch (error) {
          capturedError = error;
          throw error;
        }
      },
      () => false,
    );

    if (!completed) {
      const err =
        capturedError ??
        new Error('Redis Lua invalidation timed out or circuit open');
      this.logger.error(`Redis Lua invalidation error: ${err}`);
      if (options?.throwOnError) {
        throw err;
      }
    }
  }

  async del(key: string, options?: CacheInvalidateOptions): Promise<void> {
    this.evictLocalKey(key);

    if (!this.canUseRedis()) {
      if (options?.throwOnError) {
        throw new Error('Redis cache unavailable (circuit open or disconnected)');
      }
      return;
    }

    let capturedError: unknown = null;
    const completed = await this.circuitBreaker.execute<boolean>(
      async () => {
        try {
          await Promise.all([
            this.redisClient.del(key),
            this.publishInvalidation('key', key),
          ]);
          return true;
        } catch (error) {
          capturedError = error;
          throw error;
        }
      },
      () => false,
    );

    if (!completed) {
      const err =
        capturedError ?? new Error(`Redis DEL timed out or circuit open for key ${key}`);
      this.logger.error(`Redis DEL error for key ${key}: ${err}`);
      if (options?.throwOnError) {
        throw err;
      }
    }
  }

  async delByPattern(
    pattern: string,
    options?: CacheInvalidateOptions,
  ): Promise<void> {
    // Xóa trong L1 của instance hiện tại
    this.evictL1ByPattern(pattern);

    if (!this.canUseRedis()) {
      if (options?.throwOnError) {
        throw new Error('Redis cache unavailable (circuit open or disconnected)');
      }
      return;
    }

    // Xóa trong L2 bằng con trỏ SCAN + UNLINK (không gây block luồng đơn Redis như KEYS *)
    let capturedError: unknown = null;
    const completed = await this.circuitBreaker.execute<boolean>(
      async () => {
        try {
          await this.scanAndUnlink(pattern);
          await this.publishInvalidation('pattern', pattern);
          return true;
        } catch (error) {
          capturedError = error;
          throw error;
        }
      },
      () => false,
    );

    if (!completed) {
      const err =
        capturedError ??
        new Error(`Redis DEL by pattern timed out or circuit open for ${pattern}`);
      this.logger.error(`Redis DEL by pattern error: ${err}`);
      if (options?.throwOnError) {
        throw err;
      }
    }
  }

  private evictLocalKey(key: string): void {
    this.l1Cache.delete(key);
    if (this.inFlight.has(key)) {
      this.invalidatedInFlight.add(key);
    }
  }

  private evictL1ByPattern(pattern: string): void {
    for (const key of this.l1Cache.keys()) {
      if (this.matchPattern(key, pattern)) {
        this.l1Cache.delete(key);
      }
    }
    for (const key of this.inFlight.keys()) {
      if (this.matchPattern(key, pattern)) {
        this.invalidatedInFlight.add(key);
      }
    }
  }

  private async scanAndUnlink(pattern: string): Promise<void> {
    let cursor = '0';
    do {
      const [nextCursor, keys] = await this.redisClient.scan(
        cursor,
        'MATCH',
        pattern,
        'COUNT',
        DEFAULT_SCAN_COUNT,
      );
      cursor = nextCursor;
      if (keys.length > 0) {
        await this.redisClient.unlink(...keys);
      }
    } while (cursor !== '0');
  }

  private async publishInvalidation(
    type: 'key' | 'pattern',
    target: string,
  ): Promise<void> {
    const message: CacheInvalidationMessage = {
      originId: this.instanceId,
      type,
      target,
    };
    await this.redisClient.publish(
      CACHE_INVALIDATION_CHANNEL,
      JSON.stringify(message),
    );
  }

  private matchPattern(key: string, pattern: string): boolean {
    if (!pattern.includes('*')) return key === pattern;
    const parts = pattern.split('*');
    const prefix = parts[0];
    const suffix = parts[parts.length - 1];
    if (
      key.length < prefix.length + suffix.length ||
      !key.startsWith(prefix) ||
      !key.endsWith(suffix)
    ) {
      return false;
    }
    let pos = prefix.length;
    const limit = key.length - suffix.length;
    for (let i = 1; i < parts.length - 1; i++) {
      if (parts[i].length === 0) continue;
      const idx = key.indexOf(parts[i], pos);
      if (idx === -1 || idx + parts[i].length > limit) return false;
      pos = idx + parts[i].length;
    }
    return true;
  }

  async ping(timeoutMs = 1500): Promise<{ ok: boolean; latencyMs: number }> {
    const start = performance.now();
    let timer: NodeJS.Timeout | null = null;
    try {
      const timeoutPromise = new Promise<string>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Redis ping timeout')),
          timeoutMs,
        );
        timer.unref();
      });
      const pong = await Promise.race([
        this.redisClient.ping(),
        timeoutPromise,
      ]);
      const latencyMs = Number((performance.now() - start).toFixed(2));
      return { ok: pong === 'PONG', latencyMs };
    } catch {
      const latencyMs = Number((performance.now() - start).toFixed(2));
      return { ok: false, latencyMs };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.shuttingDown = true;
    this.subscribed = false;
    this.invalidationListeners.clear();
    await Promise.all([
      this.safeCloseClient(this.redisSubscriber),
      this.safeCloseClient(this.redisClient),
    ]);
  }

  private async safeCloseClient(client: Redis | undefined): Promise<void> {
    if (!client) return;
    if (client.status === 'ready' || client.status === 'connect') {
      await client.quit().catch(() => {
        client.disconnect();
      });
      return;
    }
    if (typeof client.disconnect === 'function') {
      client.disconnect();
    }
  }
}
