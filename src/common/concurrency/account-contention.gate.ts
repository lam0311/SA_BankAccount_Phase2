import { Inject, Injectable, Optional } from "@nestjs/common";
import { ConfigType } from "@nestjs/config";
import databaseConfig from "@src/common/config/database.config";
import { ServiceUnavailableError } from "@src/common/domain/errors";

interface Waiter {
  resolve: () => void;
  reject: (err: unknown) => void;
  timer: NodeJS.Timeout;
}

interface AccountSlot {
  active: number;
  queue: Waiter[];
}

export interface ContentionGateMetrics {
  readonly trackedKeys: number;
  readonly totalActive: number;
  readonly totalQueued: number;
  readonly maxConcurrentPerKey: number;
  readonly maxQueuePerKey: number;
}

/**
 * Per-Account Bulkhead (Hot Account Contention Gate).
 *
 * Khi 200 VU cùng đổ vào 1 Hot Account (SELECT ... FOR UPDATE), gate này giới hạn
 * tối đa `maxConcurrentPerKey` (mặc định 3) transaction đồng thời chạm vào DB Connection Pool
 * trên cùng 1 tài khoản. Nhờ vậy >85% DB connections luôn rảnh cho các user khác (< 50ms).
 *
 * Các request vượt ngưỡng của Hot Account xếp hàng nhẹ trong RAM (không giữ DB connection)
 * tối đa `maxQueuePerKey` trong `queueTimeoutMs`, vượt nữa sẽ fail-fast 503.
 */
@Injectable()
export class AccountContentionGate {
  private readonly slots = new Map<string, AccountSlot>();
  private readonly maxConcurrentPerKey: number;
  private readonly maxQueuePerKey: number;
  private readonly queueTimeoutMs: number;

  constructor(
    @Optional()
    @Inject(databaseConfig.KEY)
    config?: Partial<ConfigType<typeof databaseConfig>>,
  ) {
    this.maxConcurrentPerKey = Math.max(1, config?.hotAccountMaxConcurrent ?? 3);
    this.maxQueuePerKey = Math.max(0, config?.hotAccountMaxQueue ?? 50);
    this.queueTimeoutMs = Math.max(50, config?.hotAccountQueueTimeoutMs ?? 1500);
  }

  async runWithKeys<T>(
    keys: readonly string[] | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    if (!keys || keys.length === 0) {
      return work();
    }

    // Sắp xếp tăng dần và loại trùng để triệt tiêu deadlock khi acquire nhiều tài khoản (A <-> B)
    const orderedKeys = Array.from(new Set(keys.filter(Boolean))).sort();
    if (orderedKeys.length === 0) {
      return work();
    }

    const acquired: string[] = [];
    try {
      for (const key of orderedKeys) {
        await this.acquire(key);
        acquired.push(key);
      }
      return await work();
    } finally {
      for (let i = acquired.length - 1; i >= 0; i -= 1) {
        this.release(acquired[i]);
      }
    }
  }

  getMetrics(): ContentionGateMetrics {
    let totalActive = 0;
    let totalQueued = 0;
    for (const slot of this.slots.values()) {
      totalActive += slot.active;
      totalQueued += slot.queue.length;
    }
    return {
      trackedKeys: this.slots.size,
      totalActive,
      totalQueued,
      maxConcurrentPerKey: this.maxConcurrentPerKey,
      maxQueuePerKey: this.maxQueuePerKey,
    };
  }

  private acquire(key: string): Promise<void> {
    let slot = this.slots.get(key);
    if (!slot) {
      slot = { active: 0, queue: [] };
      this.slots.set(key, slot);
    }

    if (slot.active < this.maxConcurrentPerKey && slot.queue.length === 0) {
      slot.active += 1;
      return Promise.resolve();
    }

    if (slot.queue.length >= this.maxQueuePerKey) {
      return Promise.reject(
        new ServiceUnavailableError(
          "Account is experiencing high contention, please retry shortly",
          [{ field: "accountId", reason: "hot_account_queue_full" }],
        ),
      );
    }

    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const currentSlot = this.slots.get(key);
          if (currentSlot) {
            const idx = currentSlot.queue.indexOf(waiter);
            if (idx !== -1) {
              currentSlot.queue.splice(idx, 1);
            }
            if (currentSlot.active === 0 && currentSlot.queue.length === 0) {
              this.slots.delete(key);
            }
          }
          reject(
            new ServiceUnavailableError(
              "Account lock wait timed out, please retry shortly",
              [{ field: "accountId", reason: "hot_account_queue_timeout" }],
            ),
          );
        }, this.queueTimeoutMs),
      };
      waiter.timer.unref();
      slot.queue.push(waiter);
    });
  }

  private release(key: string): void {
    const slot = this.slots.get(key);
    if (!slot) return;

    slot.active = Math.max(0, slot.active - 1);

    while (slot.active < this.maxConcurrentPerKey && slot.queue.length > 0) {
      const next = slot.queue.shift()!;
      clearTimeout(next.timer);
      slot.active += 1;
      next.resolve();
    }

    if (slot.active === 0 && slot.queue.length === 0) {
      this.slots.delete(key);
    }
  }
}
