export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface CircuitBreakerOptions {
  /** Tên định danh mạch (dùng để ghi log / giám sát) */
  name: string;
  /** Số lỗi liên tiếp tối đa ở trạng thái CLOSED trước khi ngắt mạch sang OPEN */
  failureThreshold?: number;
  /** Thời gian hạ nhiệt (ms) ở trạng thái OPEN trước khi chuyển sang HALF_OPEN thăm dò */
  resetTimeoutMs?: number;
  /** Số lần gọi thành công liên tiếp ở trạng thái HALF_OPEN để đóng mạch lại CLOSED */
  successThreshold?: number;
  /** Giới hạn thời gian tối đa (ms) cho mỗi lệnh Redis trước khi coi là timeout */
  commandTimeoutMs?: number;
  /** Số lượng request thăm dò tối đa cùng lúc ở trạng thái HALF_OPEN */
  halfOpenMaxProbes?: number;
  /** Đồng hồ hệ thống (inject được để unit test không cần đợi thời gian thực) */
  now?: () => number;
}

export interface CircuitBreakerSnapshot {
  name: string;
  state: CircuitState;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  totalFallbacks: number;
  openedAt: number | null;
  lastFailureReason: string | null;
  lastStateChangeAt: number;
}

export type CircuitStateChangeListener = (
  from: CircuitState,
  to: CircuitState,
  reason: string,
) => void;

class CircuitTimeoutError extends Error {
  constructor(name: string, timeoutMs: number) {
    super(`Circuit "${name}" command timed out after ${timeoutMs}ms`);
    this.name = "CircuitTimeoutError";
  }
}

/**
 * Circuit Breaker Pattern (TSK-03) bảo vệ ứng dụng trước sự cố Redis (sập, treo, timeout mạng).
 *
 * Máy trạng thái 3 bước:
 *   CLOSED    --(lỗi >= failureThreshold hoặc mất kết nối)--> OPEN
 *   OPEN      --(hết resetTimeoutMs)------------------------> HALF_OPEN
 *   HALF_OPEN --(thành công >= successThreshold)------------> CLOSED
 *   HALF_OPEN --(gặp 1 lỗi bất kỳ)--------------------------> OPEN
 *
 * Khi mạch OPEN (hoặc action thất bại), hệ thống tự động gọi `fallback()` (Postgres SELECT FOR UPDATE)
 * để đảm bảo 0% giao dịch bị mất hay lỗi 5xx.
 */
export class CircuitBreaker {
  private readonly name: string;
  private readonly failureThreshold: number;
  private readonly resetTimeoutMs: number;
  private readonly successThreshold: number;
  private readonly commandTimeoutMs: number;
  private readonly halfOpenMaxProbes: number;
  private readonly now: () => number;

  private state: CircuitState = "CLOSED";
  private consecutiveFailures = 0;
  private consecutiveSuccesses = 0;
  private totalFallbacks = 0;
  private openedAt: number | null = null;
  private lastFailureReason: string | null = null;
  private lastStateChangeAt: number;
  private halfOpenInFlight = 0;

  private readonly listeners = new Set<CircuitStateChangeListener>();

  constructor(options: CircuitBreakerOptions) {
    this.name = options.name;
    this.failureThreshold = options.failureThreshold ?? 5;
    this.resetTimeoutMs = options.resetTimeoutMs ?? 10_000;
    this.successThreshold = options.successThreshold ?? 2;
    this.commandTimeoutMs = options.commandTimeoutMs ?? 500;
    this.halfOpenMaxProbes = options.halfOpenMaxProbes ?? 1;
    this.now = options.now ?? (() => Date.now());
    this.lastStateChangeAt = this.now();
  }

  /**
   * Trả về trạng thái hiện tại. Nếu đang OPEN và đã qua thời gian resetTimeoutMs,
   * tự động chuyển sang HALF_OPEN để sẵn sàng thăm dò hồi phục.
   */
  getState(): CircuitState {
    if (
      this.state === "OPEN" &&
      this.openedAt !== null &&
      this.now() - this.openedAt >= this.resetTimeoutMs
    ) {
      this.transitionTo("HALF_OPEN", "cooldown_elapsed");
    }
    return this.state;
  }

  getSnapshot(): CircuitBreakerSnapshot {
    return {
      name: this.name,
      state: this.getState(),
      consecutiveFailures: this.consecutiveFailures,
      consecutiveSuccesses: this.consecutiveSuccesses,
      totalFallbacks: this.totalFallbacks,
      openedAt: this.openedAt,
      lastFailureReason: this.lastFailureReason,
      lastStateChangeAt: this.lastStateChangeAt,
    };
  }

  onStateChange(listener: CircuitStateChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Thực thi `action` (Redis) dưới sự bảo vệ của Circuit Breaker.
   * Nếu mạch đang OPEN, quá giới hạn probe ở HALF_OPEN, hoặc `action` lỗi/timeout
   * -> chuyển ngay sang `fallback` (PostgreSQL Lock).
   */
  async execute<T>(
    action: () => Promise<T>,
    fallback: () => Promise<T> | T,
  ): Promise<T> {
    const currentState = this.getState();

    // 1. Mạch đang HỞ (OPEN) -> Fail-fast ngay lập tức (< 0.1ms), không chạm vào Redis
    if (currentState === "OPEN") {
      this.totalFallbacks++;
      return await fallback();
    }

    // 2. Mạch NỬA MỞ (HALF_OPEN) -> Chỉ cho phép tối đa `halfOpenMaxProbes` request đi thăm dò;
    //    các request đồng thời khác tạm thời dùng fallback để không đánh sập Redis vừa khởi động lại.
    let isHalfOpenProbe = false;
    if (currentState === "HALF_OPEN") {
      if (this.halfOpenInFlight >= this.halfOpenMaxProbes) {
        this.totalFallbacks++;
        return await fallback();
      }
      isHalfOpenProbe = true;
      this.halfOpenInFlight++;
    }

    try {
      const result = await this.runWithTimeout(action);
      this.recordSuccess();
      return result;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.recordFailure(reason);
      this.totalFallbacks++;
      return await fallback();
    } finally {
      if (isHalfOpenProbe) {
        this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      }
    }
  }

  /** Ghi nhận 1 lần gọi Redis thành công */
  recordSuccess(): void {
    const currentState = this.getState();

    if (currentState === "HALF_OPEN") {
      this.consecutiveSuccesses++;
      if (this.consecutiveSuccesses >= this.successThreshold) {
        this.consecutiveFailures = 0;
        this.consecutiveSuccesses = 0;
        this.openedAt = null;
        this.transitionTo("CLOSED", "probe_succeeded");
      }
      return;
    }

    if (currentState === "CLOSED") {
      this.consecutiveFailures = 0;
    }
  }

  /** Ghi nhận 1 lần gọi Redis thất bại (lỗi kết nối / lỗi Lua / timeout) */
  recordFailure(reason: string = "unknown_error"): void {
    const currentState = this.getState();
    this.lastFailureReason = reason;

    if (currentState === "HALF_OPEN") {
      // Thăm dò thất bại -> Mở mạch lại ngay lập tức và reset đồng hồ cooldown
      this.consecutiveSuccesses = 0;
      this.openedAt = this.now();
      this.transitionTo("OPEN", `half_open_probe_failed: ${reason}`);
      return;
    }

    if (currentState === "CLOSED") {
      this.consecutiveFailures++;
      if (this.consecutiveFailures >= this.failureThreshold) {
        this.openedAt = this.now();
        this.transitionTo(
          "OPEN",
          `failure_threshold_reached (${this.consecutiveFailures}/${this.failureThreshold}): ${reason}`,
        );
      }
    }
  }

  /**
   * Ngắt mạch tức thì sang OPEN (dùng khi phát hiện sự kiện socket Redis bị đóng đột ngột
   * như `docker stop sa_bank_redis`, giúp toàn bộ request chuyển sang DB Lock ngay mà không phải đợi lỗi lặp).
   */
  tripOpen(reason: string = "manual_trip"): void {
    this.lastFailureReason = reason;
    this.consecutiveSuccesses = 0;
    this.openedAt = this.now();
    if (this.state !== "OPEN") {
      this.transitionTo("OPEN", reason);
    }
  }

  /** Đưa mạch về trạng thái ban đầu CLOSED */
  reset(): void {
    this.consecutiveFailures = 0;
    this.consecutiveSuccesses = 0;
    this.halfOpenInFlight = 0;
    this.openedAt = null;
    this.lastFailureReason = null;
    if (this.state !== "CLOSED") {
      this.transitionTo("CLOSED", "manual_reset");
    }
  }

  private async runWithTimeout<T>(action: () => Promise<T>): Promise<T> {
    if (this.commandTimeoutMs <= 0) {
      return action();
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new CircuitTimeoutError(this.name, this.commandTimeoutMs));
      }, this.commandTimeoutMs);
    });

    try {
      return await Promise.race([action(), timeoutPromise]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private transitionTo(nextState: CircuitState, reason: string): void {
    const prevState = this.state;
    if (prevState === nextState) return;

    this.state = nextState;
    this.lastStateChangeAt = this.now();

    if (nextState === "HALF_OPEN") {
      this.consecutiveSuccesses = 0;
      this.halfOpenInFlight = 0;
    }

    for (const listener of this.listeners) {
      listener(prevState, nextState, reason);
    }
  }
}
