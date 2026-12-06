import { EventEmitter } from 'node:events';
import { describe, beforeEach, afterEach, it, expect, jest } from '@jest/globals';
import { CircuitBreaker } from '@src/common/resilience';
import { RedisTransferIdempotencyService } from '@src/modules/money-movement/infrastructure/cache/redis-transfer-idempotency.service';
import type { TransferRecord } from '@src/modules/money-movement/application/ports/unit-of-work.port';

const sharedStore = new Map<string, string>();
let mockRedisInstance: MockIdemRedis | null = null;
let failNextConnect = false;

class MockIdemRedis extends EventEmitter {
  status: string = 'wait';
  shouldFailCommands = false;

  async connect(): Promise<void> {
    if (failNextConnect) {
      this.status = 'close';
      throw new Error('ECONNREFUSED');
    }
    this.status = 'ready';
    this.emit('ready');
  }

  async get(key: string): Promise<string | null> {
    if (this.shouldFailCommands || this.status !== 'ready') {
      throw new Error('ECONNRESET');
    }
    return sharedStore.has(key) ? sharedStore.get(key)! : null;
  }

  async set(key: string, value: string, ..._args: unknown[]): Promise<'OK'> {
    if (this.shouldFailCommands || this.status !== 'ready') {
      throw new Error('ECONNRESET');
    }
    sharedStore.set(key, value);
    return 'OK';
  }

  async eval(script: string, _numKeys: number, key: string, ...args: string[]): Promise<unknown> {
    if (this.shouldFailCommands || this.status !== 'ready') {
      throw new Error('ECONNRESET');
    }

    // Phân biệt 2 Lua script dựa vào từ khóa đặc trưng
    if (script.includes("'ACQUIRED'")) {
      const payload = args[0];
      if (!sharedStore.has(key)) {
        sharedStore.set(key, payload);
        return ['ACQUIRED', ''];
      }
      const existing = sharedStore.get(key);
      if (!existing) {
        return ['RETRY', ''];
      }
      return ['EXISTING', existing];
    }

    // ABORT_LOCK_LUA
    const expectedToken = args[0];
    const raw = sharedStore.get(key);
    if (!raw) return 0;
    const parsed = JSON.parse(raw) as { state?: string; lockToken?: string };
    if (parsed.state === 'IN_PROGRESS' && parsed.lockToken === expectedToken) {
      sharedStore.delete(key);
      return 1;
    }
    return 0;
  }

  simulateCrash(): void {
    this.status = 'close';
    this.shouldFailCommands = true;
    this.emit('error', new Error('ECONNREFUSED'));
    this.emit('close');
  }

  async quit(): Promise<'OK'> {
    this.status = 'end';
    return 'OK';
  }

  disconnect(): void {
    this.status = 'end';
  }
}

jest.mock('ioredis', () => ({
  __esModule: true,
  default: jest.fn(() => {
    mockRedisInstance = new MockIdemRedis();
    return mockRedisInstance;
  }),
}));

describe('RedisTransferIdempotencyService (TSK-04)', () => {
  const services: RedisTransferIdempotencyService[] = [];
  const sampleTransfer: TransferRecord = {
    id: 'tr-001',
    sourceAccountId: 'acc-src',
    destinationAccountId: 'acc-dst',
    initiatedByUserId: 'user-1',
    amount: '100000',
    description: 'Chuyen tien test',
    idempotencyKey: 'idem-transfer-key-0001',
    status: 'COMPLETED',
    createdAt: new Date('2026-12-06T07:00:00.000Z'),
  };

  async function createService(cb?: CircuitBreaker): Promise<RedisTransferIdempotencyService> {
    const svc = new RedisTransferIdempotencyService(
      { host: '127.0.0.1', port: 6379 },
      cb,
    );
    services.push(svc);
    await svc.waitUntilReady(1000);
    return svc;
  }

  beforeEach(() => {
    sharedStore.clear();
    mockRedisInstance = null;
    failNextConnect = false;
  });

  afterEach(async () => {
    while (services.length > 0) {
      await services.pop()!.onModuleDestroy();
    }
  });

  it('lần đầu trả ACQUIRED, sau complete() thì 9 lần retry liên tiếp trả REPLAY từ Redis', async () => {
    const svc = await createService();

    const first = await svc.begin({
      sourceAccountId: 'acc-src',
      idempotencyKey: 'idem-transfer-key-0001',
      initiatedByUserId: 'user-1',
      payloadHash: 'hash-abc',
    });
    expect(first.status).toBe('ACQUIRED');

    await svc.complete({
      sourceAccountId: 'acc-src',
      idempotencyKey: 'idem-transfer-key-0001',
      initiatedByUserId: 'user-1',
      payloadHash: 'hash-abc',
      transfer: sampleTransfer,
    });

    for (let i = 0; i < 9; i++) {
      const replay = await svc.begin({
        sourceAccountId: 'acc-src',
        idempotencyKey: 'idem-transfer-key-0001',
        initiatedByUserId: 'user-1',
        payloadHash: 'hash-abc',
      });
      expect(replay.status).toBe('REPLAY');
      if (replay.status === 'REPLAY') {
        expect(replay.transfer.id).toBe('tr-001');
        expect(replay.transfer.amount).toBe('100000');
        expect(replay.transfer.createdAt).toBeInstanceOf(Date);
      }
    }
  });

  it('10 request gửi ĐỒNG THỜI cùng Idempotency-Key: chỉ 1 request ACQUIRED, 9 request chờ polling nhận REPLAY', async () => {
    const svc = await createService();

    const calls = Array.from({ length: 10 }, () =>
      svc.begin({
        sourceAccountId: 'acc-src',
        idempotencyKey: 'idem-concurrent-0001',
        initiatedByUserId: 'user-1',
        payloadHash: 'hash-concurrent',
      }),
    );

    // Chờ nhẹ 30ms mô phỏng DB transaction xong rồi gọi complete()
    setTimeout(() => {
      void svc.complete({
        sourceAccountId: 'acc-src',
        idempotencyKey: 'idem-concurrent-0001',
        initiatedByUserId: 'user-1',
        payloadHash: 'hash-concurrent',
        transfer: sampleTransfer,
      });
    }, 30);

    const results = await Promise.all(calls);
    const acquiredCount = results.filter((r) => r.status === 'ACQUIRED').length;
    const replayCount = results.filter((r) => r.status === 'REPLAY').length;

    expect(acquiredCount).toBe(1);
    expect(replayCount).toBe(9);
  });

  it('khi request đầu gặp lỗi và gọi abort(), request đang chờ được giải phóng để giành quyền thực thi', async () => {
    const svc = await createService();

    const p1 = svc.begin({
      sourceAccountId: 'acc-src',
      idempotencyKey: 'idem-abort-0001',
      initiatedByUserId: 'user-1',
      payloadHash: 'hash-abort',
    });
    const p2 = svc.begin({
      sourceAccountId: 'acc-src',
      idempotencyKey: 'idem-abort-0001',
      initiatedByUserId: 'user-1',
      payloadHash: 'hash-abort',
    });

    const r1 = await p1;
    expect(r1.status).toBe('ACQUIRED');
    if (r1.status === 'ACQUIRED') {
      // Sau 20ms, request 1 lỗi nghiệp vụ (VD: thiếu tiền) -> hủy khóa
      setTimeout(() => {
        void svc.abort('acc-src', 'idem-abort-0001', r1.lockToken);
      }, 20);
    }

    const r2 = await p2;
    expect(r2.status).toBe('ACQUIRED');
  });

  it('phát hiện PAYLOAD_MISMATCH khi dùng lại key với tham số khác và FORBIDDEN_OWNER khi khác userId', async () => {
    const svc = await createService();

    await svc.begin({
      sourceAccountId: 'acc-src',
      idempotencyKey: 'idem-guard-0001',
      initiatedByUserId: 'user-1',
      payloadHash: 'hash-original',
    });
    await svc.complete({
      sourceAccountId: 'acc-src',
      idempotencyKey: 'idem-guard-0001',
      initiatedByUserId: 'user-1',
      payloadHash: 'hash-original',
      transfer: sampleTransfer,
    });

    const mismatch = await svc.begin({
      sourceAccountId: 'acc-src',
      idempotencyKey: 'idem-guard-0001',
      initiatedByUserId: 'user-1',
      payloadHash: 'hash-tampered',
    });
    expect(mismatch).toEqual({ status: 'PAYLOAD_MISMATCH' });

    // Kẻ tấn công khác userId (kể cả gửi sai payload) vẫn phải trả FORBIDDEN_OWNER -> 404
    const attacker = await svc.begin({
      sourceAccountId: 'acc-src',
      idempotencyKey: 'idem-guard-0001',
      initiatedByUserId: 'attacker-user',
      payloadHash: 'hash-tampered',
    });
    expect(attacker).toEqual({ status: 'FORBIDDEN_OWNER' });
  });

  it('không xóa nhầm khóa nếu abort() dùng sai lockToken hoặc sau khi đã complete()', async () => {
    const svc = await createService();

    const acquired = await svc.begin({
      sourceAccountId: 'acc-src',
      idempotencyKey: 'idem-safe-abort',
      initiatedByUserId: 'user-1',
      payloadHash: 'hash-1',
    });
    expect(acquired.status).toBe('ACQUIRED');

    await svc.abort('acc-src', 'idem-safe-abort', 'wrong-token');
    expect(sharedStore.has('transfer:idem:acc-src:idem-safe-abort')).toBe(true);

    await svc.complete({
      sourceAccountId: 'acc-src',
      idempotencyKey: 'idem-safe-abort',
      initiatedByUserId: 'user-1',
      payloadHash: 'hash-1',
      transfer: sampleTransfer,
    });

    if (acquired.status === 'ACQUIRED') {
      await svc.abort('acc-src', 'idem-safe-abort', acquired.lockToken);
    }
    expect(sharedStore.has('transfer:idem:acc-src:idem-safe-abort')).toBe(true);
  });

  it('khi Redis sập -> CircuitBreaker bật OPEN và trả BYPASS về DB (0% lỗi 5xx)', async () => {
    const svc = await createService();

    mockRedisInstance!.simulateCrash();
    expect(svc.getCircuitState()).toBe('OPEN');

    const res = await svc.begin({
      sourceAccountId: 'acc-src',
      idempotencyKey: 'idem-outage-0001',
      initiatedByUserId: 'user-1',
      payloadHash: 'hash-outage',
    });
    expect(res).toEqual({ status: 'BYPASS' });
  });
});
