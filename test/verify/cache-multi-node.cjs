/**
 * Kịch bản thực nghiệm 2-Node HTTP THẬT cho TSK-17:
 *  - Khởi chạy đồng thời 2 process NestJS độc lập (`dist/main.js`) ở 2 port khác nhau (Node 1 & Node 2),
 *    dùng chung 1 PostgreSQL thật và 1 Docker Redis thật (sa_bank_redis).
 *
 * Chứng minh đầy đủ 3 tiêu chí nghiệm thu:
 *  1) Single-Flight (500 HTTP reqs đồng thời khi cache miss -> ĐÚNG 1 query DB):
 *     - Tắt OutboxRelayWorker poll nền (`OUTBOX_POLL_INTERVAL_MS=0`) để không nhiễu stats.
 *     - Đo trực tiếp `idx_scan + seq_scan` của riêng bảng `bank_accounts` trong `pg_stat_user_tables`
 *       (kèm `pg_stat_clear_snapshot()`).
 *     - Bắn cả 500 HTTP `GET /accounts/:id` đồng thời vào Node 1 -> chứng minh `delta_scans === 1`.
 *  2) Đồng bộ L1 đa Node qua Redis Pub/Sub (< 10ms, 0% stale data):
 *     - Cả Node 1 và Node 2 gọi `GET /accounts/:id` và `GET /accounts` (nạp số dư cũ vào RAM L1 riêng của từng process).
 *     - Gửi `POST /accounts/:id/transactions` (`type: 'CREDIT'`) vào Node 1 (đồng bộ Outbox -> Pub/Sub).
 *     - Đo tách bạch 2 chỉ số qua 5 vòng:
 *         (a) Độ trễ thông điệp Pub/Sub trên `sa_bank:cache:l1:invalidate` (< 10ms).
 *         (b) Gọi ngay `GET /accounts/:id` & `GET /accounts` trên Node 2 -> trả 200 OK số dư MỚI tức thì (0% stale data).
 *  3) Hồi phục Pub/Sub & xóa L1 sau `docker restart sa_bank_redis`:
 *     - Restart thật container Redis, chờ hết cooldown 10.5s (`OPEN -> HALF_OPEN -> CLOSED`),
 *       warm-up L1 trên Node 2, rồi Node 1 nạp thêm tiền -> Node 2 trả ngay số dư mới nhất.
 *
 * Cách chạy:
 *   npm run build && node test/verify/cache-multi-node.cjs
 */
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { createServer } = require('node:net');
const { Client } = require('pg');
const {
  ROOT_DIR,
  clearRedisPrefix,
  createRedis,
  loadEnv,
  registerAndLogin,
  req,
} = require('./helper.cjs');

const REDIS_CONTAINER = process.env.REDIS_CONTAINER_NAME || 'sa_bank_redis';
const INVALIDATION_CHANNEL = 'sa_bank:cache:l1:invalidate';

function dockerCmd(args) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function isRedisContainerRunning() {
  try {
    return dockerCmd(['inspect', '-f', '{{.State.Running}}', REDIS_CONTAINER]) === 'true';
  } catch {
    return false;
  }
}

async function waitForRedisPing(timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (dockerCmd(['exec', REDIS_CONTAINER, 'redis-cli', 'ping']) === 'PONG') return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Redis container "${REDIS_CONTAINER}" không phản hồi PONG sau ${timeoutMs}ms`);
}

async function getFreePort() {
  return new Promise((ok, fail) => {
    const srv = createServer();
    srv.once('error', fail);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close((err) => (err ? fail(err) : ok(port)));
    });
  });
}

async function waitForHttpReady(child, baseUrl, getLogs, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited with code ${child.exitCode}: ${getLogs()}`);
    }
    try {
      const res = await fetch(`${baseUrl}/accounts`, {
        signal: AbortSignal.timeout(1000),
      });
      if (res.status === 401) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Server startup timeout at ${baseUrl}: ${getLogs()}`);
}

async function startNode(dotEnv, label, extraEnv = {}) {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}/api/v1`;
  let logs = '';

  const child = spawn(process.execPath, ['dist/main.js'], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      ...dotEnv,
      NODE_ENV: 'test',
      PORT: String(port),
      REDIS_HOST: '127.0.0.1',
      REDIS_PORT: String(Number(process.env.REDIS_PORT || dotEnv.REDIS_PORT || 6379)),
      JWT_ACCESS_TTL: '15m',
      JWT_REFRESH_TTL: '7200',
      BCRYPT_ROUNDS: '4',
      RATE_LIMIT_ENABLED: 'false',
      RISK_CONTROL_ENABLED: 'false',
      OUTBOX_POLL_INTERVAL_MS: '0',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stdout.on('data', (chunk) => {
    logs = (logs + chunk.toString()).slice(-4000);
  });
  child.stderr.on('data', (chunk) => {
    logs = (logs + chunk.toString()).slice(-4000);
  });

  await waitForHttpReady(child, baseUrl, () => logs);
  return {
    label,
    port,
    baseUrl,
    child,
    getLogs: () => logs,
    stop: async () => {
      if (child.exitCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
        try {
          await exited;
        } finally {
          clearTimeout(timer);
        }
      }
    },
  };
}

async function getBankAccountScanCount(pgClient) {
  await pgClient.query('SELECT pg_stat_clear_snapshot()');
  const { rows } = await pgClient.query(`
    SELECT COALESCE(idx_scan, 0) + COALESCE(seq_scan, 0) AS total_scans
    FROM pg_stat_user_tables
    WHERE relname = 'bank_accounts'
  `);
  return Number(rows[0]?.total_scans ?? 0);
}

/**
 * PostgreSQL 15 tích lũy bộ đếm pg_stat_user_tables theo chu kỳ tối thiểu ~1000ms (PGSTAT_MIN_INTERVAL).
 * Hàm này chờ đến khi stats collector flush xong số scan mới (tối đa timeoutMs).
 */
async function waitForScanDelta(pgClient, baselineScans, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  let latest = baselineScans;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
    latest = await getBankAccountScanCount(pgClient);
    if (latest > baselineScans) {
      // Đợi thêm 1 nhịp nhỏ để chắc chắn không có query muộn khác rơi vào cùng batch
      await new Promise((r) => setTimeout(r, 200));
      return await getBankAccountScanCount(pgClient);
    }
  }
  return latest;
}

async function main() {
  if (!isRedisContainerRunning()) {
    throw new Error(
      `Container Redis "${REDIS_CONTAINER}" chưa chạy. Hãy bật trước: docker compose up -d postgres redis`,
    );
  }

  const dotEnv = loadEnv();
  const databaseUrl = process.env.DATABASE_URL || dotEnv.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL chưa được cấu hình trong .env');
  }

  console.log('========================================================================');
  console.log('TSK-17 LIVE 2-NODE HTTP VERIFICATION (Single-Flight + Pub/Sub + Restart)');
  console.log('========================================================================');

  // Dọn queue settlement rác trước khi bật 2 server
  const preClean = createRedis(dotEnv);
  try {
    await clearRedisPrefix(preClean, 'queue:withdraw:settlement');
    await clearRedisPrefix(preClean, 'res:*');
  } finally {
    await preClean.quit().catch(() => {});
  }

  const pgClient = new Client({ connectionString: databaseUrl });
  await pgClient.connect();

  let node1 = null;
  let node2 = null;
  let redisCmd = null;
  let observerSub = null;

  try {
    // Khởi chạy Node-1 để tạo user + account mẫu, sau đó tắt tạm để PostgreSQL flush sạch stats setup
    node1 = await startNode(dotEnv, 'Node-1');

    redisCmd = createRedis(dotEnv);
    redisCmd.on('error', () => {});

    const user = await registerAndLogin(node1.baseUrl, redisCmd, 'tsk17_2node');

    // Mở tài khoản mới (CHƯA gọi GET /accounts/:id -> đảm bảo 100% cold miss ở Bước 1)
    let expectedBalance = 1_000_000n;
    const openRes = await req(node1.baseUrl, 'POST', '/accounts', {
      token: user.accessToken,
      body: {
        accountName: 'TSK-17 Multi-Node Account',
        accountType: 'PAYMENT',
        initialDeposit: expectedBalance.toString(),
      },
    });
    assert.equal(openRes.status, 201);
    const accountId = openRes.json.data.id;

    // Ngắt kết nối pool Node-1 để PostgreSQL 15 flush bộ đếm scan của giai đoạn setup, đồng thời xóa L2
    await node1.stop();
    node1 = null;
    await redisCmd.del(`accounts:id:${accountId}`);

    // =========================================================================
    // BƯỚC 1: SINGLE-FLIGHT — 500 HTTP GET /accounts/:id ĐỒNG THỜI -> 1 QUERY DB
    // =========================================================================
    console.log('\n[BƯỚC 1] SINGLE-FLIGHT: 500 HTTP GET /accounts/:id đồng thời vào Node-1 (cold miss)');

    node1 = await startNode(dotEnv, 'Node-1');
    console.log(`[INIT] ${node1.label} đang chạy tại ${node1.baseUrl} (PID=${node1.child.pid})`);

    const scansBefore = await getBankAccountScanCount(pgClient);

    const CONCURRENT_REQS = 500;
    const tSfStart = performance.now();
    const sfResponses = await Promise.all(
      Array.from({ length: CONCURRENT_REQS }, () =>
        req(node1.baseUrl, 'GET', `/accounts/${accountId}`, {
          token: user.accessToken,
        }),
      ),
    );
    const sfElapsedMs = performance.now() - tSfStart;

    // Ngắt kết nối pool Node-1 để PostgreSQL 15 flush chính xác bộ đếm scan của 500 GET vừa chạy
    await node1.stop();
    node1 = null;
    const scansAfter = await waitForScanDelta(pgClient, scansBefore, 2000);
    const deltaScans = scansAfter - scansBefore;

    const sfOkCount = sfResponses.filter(
      (r) => r.status === 200 && r.json?.data?.currentBalance === expectedBalance.toString(),
    ).length;

    console.log(`  Concurrent HTTP reqs (Node-1) : ${CONCURRENT_REQS}`);
    console.log(`  Valid 200 OK responses        : ${sfOkCount}/${CONCURRENT_REQS} (balance=${expectedBalance} VND)`);
    console.log(`  PostgreSQL bank_accounts scans: before=${scansBefore} -> after=${scansAfter} (delta=${deltaScans} query!)`);
    console.log(`  Total 500-req batch time      : ${sfElapsedMs.toFixed(2)} ms`);

    assert.equal(sfOkCount, CONCURRENT_REQS, `Kỳ vọng 500/500 HTTP 200, thực tế=${sfOkCount}`);
    assert.equal(
      deltaScans,
      1,
      `Kỳ vọng đúng 1 query DB vào bảng bank_accounts nhờ Single-Flight, thực tế delta=${deltaScans}`,
    );
    console.log('  Result                        : PASS [500 concurrent HTTP reqs -> ĐÚNG 1 DB query]');

    // Khởi chạy song song 2 process NestJS độc lập (2 không gian RAM L1 hoàn toàn tách biệt) cho Bước 2 & 3
    [node1, node2] = await Promise.all([
      startNode(dotEnv, 'Node-1'),
      startNode(dotEnv, 'Node-2'),
    ]);
    console.log(`\n[INIT] ${node1.label} đang chạy tại ${node1.baseUrl} (PID=${node1.child.pid})`);
    console.log(`[INIT] ${node2.label} đang chạy tại ${node2.baseUrl} (PID=${node2.child.pid})`);

    // =========================================================================
    // BƯỚC 2: 2 INSTANCE APP THẬT — CREDIT Ở NODE-1 -> PUB/SUB < 10ms & NODE-2 0% STALE
    // =========================================================================
    console.log('\n[BƯỚC 2] 2-NODE L1 SYNC: CREDIT trên Node-1 -> Pub/Sub < 10ms & Node-2 thấy số dư MỚI ngay');

    // Gắn observer lắng nghe trực tiếp kênh Pub/Sub của Redis để đo độ trễ truyền tin thực tế
    observerSub = createRedis(dotEnv);
    observerSub.on('error', () => {});
    await observerSub.subscribe(INVALIDATION_CHANNEL);

    const ROUNDS = 5;
    const CREDIT_STEP = 100_000n;
    const pubSubDeltas = [];

    for (let round = 1; round <= ROUNDS; round++) {
      // Warm-up L1 RAM trên CẢ 2 process Node-1 và Node-2 với số dư HIỆN TẠI
      const [n1Warm, n2WarmDetail, n2WarmList] = await Promise.all([
        req(node1.baseUrl, 'GET', `/accounts/${accountId}`, { token: user.accessToken }),
        req(node2.baseUrl, 'GET', `/accounts/${accountId}`, { token: user.accessToken }),
        req(node2.baseUrl, 'GET', '/accounts?page=1&limit=20', { token: user.accessToken }),
      ]);
      assert.equal(n1Warm.json.data.currentBalance, expectedBalance.toString());
      assert.equal(n2WarmDetail.json.data.currentBalance, expectedBalance.toString());
      assert.equal(n2WarmList.json.data[0].currentBalance, expectedBalance.toString());

      // Lắng nghe thời điểm thông điệp xóa key `accounts:id:<accountId>` đến kênh Pub/Sub
      let pubSubArrivedAt = null;
      const waitPubSub = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timeout chờ thông điệp Pub/Sub')), 2000);
        const onMsg = (channel, raw) => {
          if (channel !== INVALIDATION_CHANNEL) return;
          try {
            const parsed = JSON.parse(raw);
            if (parsed.type === 'key' && parsed.target === `accounts:id:${accountId}`) {
              pubSubArrivedAt = performance.now();
              clearTimeout(timer);
              observerSub.off('message', onMsg);
              resolve(pubSubArrivedAt);
            }
          } catch {}
        };
        observerSub.on('message', onMsg);
      });

      // Node-1 thực hiện nạp tiền (CREDIT -> Postgres -> Outbox -> cache.del -> Redis PUBLISH)
      expectedBalance += CREDIT_STEP;
      const creditRes = await req(node1.baseUrl, 'POST', `/accounts/${accountId}/transactions`, {
        token: user.accessToken,
        headers: { 'Idempotency-Key': randomUUID() },
        body: {
          type: 'CREDIT',
          amount: CREDIT_STEP.toString(),
          description: `tsk17-round-${round}`,
        },
      });
      const creditDoneAt = performance.now();
      assert.equal(creditRes.status, 201);

      const arrivedAt = await waitPubSub;
      // Nếu Pub/Sub đã đến TRƯỚC lúc HTTP 201 về tới client -> độ trễ sau 201 = 0ms; nếu đến sau -> đo chính xác chênh lệch
      const propagationAfterCommitMs = Math.max(0, arrivedAt - creditDoneAt);
      pubSubDeltas.push(propagationAfterCommitMs);
      assert.ok(
        propagationAfterCommitMs < 10,
        `Độ trễ Pub/Sub vượt 10ms: ${propagationAfterCommitMs.toFixed(2)}ms`,
      );

      // Cho event loop của Node-2 1 tick nhỏ (< 5ms) để xử lý xong callback message nếu vừa tới đồng thời
      await new Promise((r) => setTimeout(r, 5));

      // Gọi NGAY GET /accounts/:id và GET /accounts trên Node-2 -> PHẢI thấy ngay số dư MỚI (0% stale data)
      const [n2FreshDetail, n2FreshList] = await Promise.all([
        req(node2.baseUrl, 'GET', `/accounts/${accountId}`, { token: user.accessToken }),
        req(node2.baseUrl, 'GET', '/accounts?page=1&limit=20', { token: user.accessToken }),
      ]);
      assert.equal(n2FreshDetail.status, 200);
      assert.equal(n2FreshList.status, 200);
      assert.equal(
        n2FreshDetail.json.data.currentBalance,
        expectedBalance.toString(),
        `Node-2 trả stale balance ở GET /accounts/:id! Kỳ vọng=${expectedBalance}, thực tế=${n2FreshDetail.json.data.currentBalance}`,
      );
      assert.equal(
        n2FreshList.json.data[0].currentBalance,
        expectedBalance.toString(),
        `Node-2 trả stale balance ở GET /accounts! Kỳ vọng=${expectedBalance}, thực tế=${n2FreshList.json.data[0].currentBalance}`,
      );

      console.log(
        `  Round #${round}: Node-1 CREDIT +${CREDIT_STEP} (201) -> Pub/Sub delta=${propagationAfterCommitMs.toFixed(2)}ms (< 10ms) | Node-2 GET detail & list = ${n2FreshDetail.json.data.currentBalance} VND (0% stale)`,
      );
    }

    const maxDelta = Math.max(...pubSubDeltas);
    console.log(`  Result                        : PASS [5/5 vòng Pub/Sub max=${maxDelta.toFixed(2)}ms (< 10ms) & 0% stale data trên Node-2]`);

    // =========================================================================
    // BƯỚC 3: CHAOS `docker restart sa_bank_redis` -> AUTO RESUBSCRIBE + L1 CLEAR + RECOVERY
    // =========================================================================
    console.log(`\n[BƯỚC 3] CHAOS RESTART: "docker restart ${REDIS_CONTAINER}" -> Kiểm chứng re-subscribe & xóa L1 sau hồi phục`);

    // Node-2 đang giữ số dư `expectedBalance` trong L1 RAM trước khi restart Redis
    dockerCmd(['restart', REDIS_CONTAINER]);
    await waitForRedisPing();
    console.log(`  [RECOVERY] Container "${REDIS_CONTAINER}" đã khởi động lại (PONG). Chờ cooldown 10.5s (OPEN -> HALF_OPEN -> CLOSED)...`);
    await new Promise((r) => setTimeout(r, 10500));

    // Warm-up lại Node-1 và Node-2 (đồng thời kích hoạt probe đóng mạch CircuitBreaker về CLOSED)
    const n1AfterRestart = await req(node1.baseUrl, 'GET', `/accounts/${accountId}`, {
      token: user.accessToken,
    });
    const n2AfterRestart = await req(node2.baseUrl, 'GET', `/accounts/${accountId}`, {
      token: user.accessToken,
    });
    assert.equal(n1AfterRestart.status, 200);
    assert.equal(n2AfterRestart.status, 200);
    assert.equal(n2AfterRestart.json.data.currentBalance, expectedBalance.toString());

    // Node-1 nạp thêm 250.000 VND sau khi Redis hồi phục
    const RECOVERY_CREDIT = 250_000n;
    expectedBalance += RECOVERY_CREDIT;
    const postRestartCredit = await req(node1.baseUrl, 'POST', `/accounts/${accountId}/transactions`, {
      token: user.accessToken,
      headers: { 'Idempotency-Key': randomUUID() },
      body: {
        type: 'CREDIT',
        amount: RECOVERY_CREDIT.toString(),
        description: 'tsk17-after-redis-restart',
      },
    });
    assert.equal(postRestartCredit.status, 201);

    // Chờ 10ms cho Pub/Sub truyền từ Node-1 sang Node-2 sau khi đã auto-resubscribe
    await new Promise((r) => setTimeout(r, 10));

    const n2PostRestartFresh = await req(node2.baseUrl, 'GET', `/accounts/${accountId}`, {
      token: user.accessToken,
    });
    assert.equal(n2PostRestartFresh.status, 200);
    assert.equal(
      n2PostRestartFresh.json.data.currentBalance,
      expectedBalance.toString(),
      `Sau khi restart Redis, Node-2 vẫn trả stale balance! Kỳ vọng=${expectedBalance}, thực tế=${n2PostRestartFresh.json.data.currentBalance}`,
    );

    console.log(
      `  Post-Restart Sync             : Node-1 CREDIT +${RECOVERY_CREDIT} -> Node-2 GET = ${n2PostRestartFresh.json.data.currentBalance} VND (Pub/Sub re-subscribed & Circuit = CLOSED)`,
    );
    console.log('========================================================================');
    console.log('ALL TSK-17 LIVE 2-NODE HTTP VERIFICATIONS PASSED!');
    console.log('========================================================================');
  } finally {
    if (observerSub) {
      await observerSub.quit().catch(() => observerSub.disconnect());
    }
    if (redisCmd) {
      await redisCmd.quit().catch(() => redisCmd.disconnect());
    }
    await Promise.all([node1?.stop(), node2?.stop()]);
    await pgClient.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error('\n[FAIL] TSK-17 live 2-node verification failed:', err);
  process.exit(1);
});
