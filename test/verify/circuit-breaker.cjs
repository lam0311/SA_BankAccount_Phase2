/**
 * Kịch bản thực nghiệm Chaos Test THẬT cho TSK-03 (Circuit Breaker Pattern -> Fallback Postgres Lock):
 * Chạy trên HTTP Server NestJS THẬT + PostgreSQL THẬT + Docker Container Redis THẬT (sa_bank_redis).
 *
 * Kịch bản chứng minh ĐÚNG tình huống thực tế "20 VU đang bắn liên tục -> tắt Redis giữa chừng":
 *  1) Pha LIVE CHAOS (20 VU bắn liên tục không ngừng):
 *     - 20 VU đồng thời gửi lệnh rút tiền liên tục trong suốt bài test.
 *     - Đúng mốc 600ms (khi 20 VU đang chạy trên Redis CLOSED), chạy bất đồng bộ
 *       `docker stop sa_bank_redis` NGAY GIỮA DÒNG TRAFFIC (không dừng 20 VU!).
 *     - 20 VU tiếp tục bắn xuyên qua khoảnh khắc Redis tắt và sau khi Redis đã tắt hẳn (OPEN -> Postgres Lock).
 *     - Xác minh: 0% lỗi HTTP 5xx, 100% lệnh trả 201 Created ở cả 3 giai đoạn (trước / trong lúc / sau khi tắt Redis).
 *  2) Pha OVERDRAFT khi Redis ĐANG TẮT:
 *     - 20 VU đồng thời rút 10.000 VND trên tài khoản 100.000 VND khi Circuit = OPEN -> đúng 10 lệnh 201,
 *       10 lệnh 409 INSUFFICIENT_FUNDS, số dư cuối = 0 VND (0% âm tiền).
 *  3) Pha RECOVERY (`docker start sa_bank_redis`):
 *     - Bật lại container Redis, chờ hết cooldown 10s -> gửi probe thăm dò HALF_OPEN -> CLOSED
 *       và xác minh Redis tự nạp lại key `res:account:*` (không mang số dư cũ bị lệch).
 *  4) Đối soát sổ cái 100% trên PostgreSQL:
 *     - Tổng số bút toán DEBIT & số dư cuối khớp từng đồng (0% giao dịch bị mất).
 *
 * Cách chạy:
 *   npm run build && node test/verify/circuit-breaker.cjs
 */
const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const {
  clearRedisPrefix,
  createRedis,
  loadEnv,
  registerAndLogin,
  req,
  withServer,
} = require('./helper.cjs');

const execFileAsync = promisify(execFile);
const REDIS_CONTAINER = process.env.REDIS_CONTAINER_NAME || 'sa_bank_redis';

function dockerSync(args) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function dockerAsync(args) {
  const { stdout } = await execFileAsync('docker', args, { encoding: 'utf8' });
  return stdout.trim();
}

function isRedisContainerRunning() {
  try {
    return dockerSync(['inspect', '-f', '{{.State.Running}}', REDIS_CONTAINER]) === 'true';
  } catch {
    return false;
  }
}

async function waitForRedisPing(timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const pong = dockerSync(['exec', REDIS_CONTAINER, 'redis-cli', 'ping']);
      if (pong === 'PONG') return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Redis container "${REDIS_CONTAINER}" did not respond PONG within ${timeoutMs}ms`);
}

async function waitForQueueDrain(redis, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const qlen = await redis.llen('queue:withdraw:settlement');
      if (qlen === 0) {
        await new Promise((r) => setTimeout(r, 300));
        return;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function main() {
  if (!isRedisContainerRunning()) {
    throw new Error(
      `Container Redis "${REDIS_CONTAINER}" chưa chạy. Hãy bật trước: docker compose up -d postgres redis`,
    );
  }

  console.log('========================================================================');
  console.log(`TSK-03 LIVE CHAOS VERIFICATION: 20 VU CONTINUOUS + MID-FLIGHT REDIS STOP`);
  console.log(`Target Redis Container: ${REDIS_CONTAINER}`);
  console.log('========================================================================');

  let redisStoppedByScript = false;

  // Dọn sạch hàng đợi settlement & key reservation tồn đọng TRƯỚC khi khởi động server
  // (tránh WithdrawSettlementWorker đọc nhầm dữ liệu test cũ không tồn tại trong Postgres gây lỗi P2025)
  const preCleanRedis = createRedis(loadEnv());
  try {
    await clearRedisPrefix(preCleanRedis, 'queue:withdraw:settlement');
    await clearRedisPrefix(preCleanRedis, 'res:*');
  } finally {
    await preCleanRedis.quit().catch(() => {});
  }

  try {
    await withServer(
      async ({ baseUrl, redis }) => {
        // Tránh unhandled error event trên client của helper khi tắt Redis giữa chừng
        redis.on('error', () => {});

        const user = await registerAndLogin(baseUrl, redis, 'cb_live');
        await clearRedisPrefix(redis, 'queue:withdraw:settlement');
        await clearRedisPrefix(redis, 'res:*');

        // Mở tài khoản chính với số dư 100.000.000 VND (đủ sức chứa hàng nghìn lệnh 10.000 VND)
        const INITIAL_BALANCE = 100_000_000n;
        const DEBIT_AMOUNT = 10_000n;

        const openRes = await req(baseUrl, 'POST', '/accounts', {
          token: user.accessToken,
          body: {
            accountName: 'TSK-03 Live Chaos Account',
            accountType: 'PAYMENT',
            initialDeposit: INITIAL_BALANCE.toString(),
          },
        });
        assert.equal(openRes.status, 201);
        const mainAccId = openRes.json.data.id;

        // 1 lệnh warm-up nạp số dư lên Redis (từ MISS -> HIT, sẵn sàng chạy Redis Atomic)
        const warmup = await req(baseUrl, 'POST', `/accounts/${mainAccId}/transactions`, {
          token: user.accessToken,
          headers: { 'Idempotency-Key': randomUUID() },
          body: { type: 'DEBIT', amount: DEBIT_AMOUNT.toString(), description: 'warmup' },
        });
        assert.equal(warmup.status, 201);
        assert.equal(await redis.exists(`res:account:${mainAccId}`), 1);

        // =====================================================================
        // PHA 1: 20 VU BẮN LIÊN TỤC + TẮT REDIS NGAY GIỮA CHỪNG (BẤT ĐỒNG BỘ)
        // =====================================================================
        console.log('\n[PHA 1] Bắt đầu 20 VU bắn liên tục & chạy "docker stop" NGAY GIỮA CHỪNG...');

        const VU_COUNT = 20;
        const STOP_DELAY_MS = 600;      // Tắt Redis ở mốc 600ms khi 20 VU đang chạy rào rào
        const POST_STOP_RUN_MS = 1800;  // Sau khi Redis tắt hẳn, 20 VU tiếp tục bắn thêm 1.8 giây

        let keepFiring = true;
        let stopStartedAt = Number.POSITIVE_INFINITY;
        let stopFinishedAt = Number.POSITIVE_INFINITY;

        const records = [];
        const tChaosStart = performance.now();

        // Chaos Injector chạy SONG SONG (async) với 20 VU — KHÔNG làm dừng 20 VU!
        const chaosInjector = (async () => {
          await new Promise((r) => setTimeout(r, STOP_DELAY_MS));
          stopStartedAt = performance.now();
          console.log(
            `  [t=${(stopStartedAt - tChaosStart).toFixed(0)}ms] >>> KÍCH HOẠT "docker stop ${REDIS_CONTAINER}" TRONG KHI 20 VU ĐANG BẮN!`,
          );
          await dockerAsync(['stop', REDIS_CONTAINER]);
          redisStoppedByScript = true;
          stopFinishedAt = performance.now();
          console.log(
            `  [t=${(stopFinishedAt - tChaosStart).toFixed(0)}ms] >>> Container "${REDIS_CONTAINER}" ĐÃ TẮT HẲN! 20 VU vẫn tiếp tục bắn thêm ${POST_STOP_RUN_MS}ms (Fallback Postgres Lock)...`,
          );
          await new Promise((r) => setTimeout(r, POST_STOP_RUN_MS));
          keepFiring = false;
        })();

        // 20 VU bắn liên tục xuyên suốt: TRƯỚC -> TRONG LÚC -> SAU KHI tắt Redis
        const vuWorkers = Array.from({ length: VU_COUNT }, (_, vuIdx) =>
          (async () => {
            let seq = 0;
            while (keepFiring) {
              seq++;
              const startedAt = performance.now();
              const res = await req(baseUrl, 'POST', `/accounts/${mainAccId}/transactions`, {
                token: user.accessToken,
                headers: { 'Idempotency-Key': randomUUID() },
                body: {
                  type: 'DEBIT',
                  amount: DEBIT_AMOUNT.toString(),
                  description: `live-vu${vuIdx + 1}-${seq}`,
                },
              });
              const finishedAt = performance.now();
              records.push({
                status: res.status,
                ms: res.ms,
                startedAt,
                finishedAt,
              });
              // Nhịp nghỉ nhỏ 15ms/VU để trải đều traffic qua cả 3 giai đoạn
              await new Promise((r) => setTimeout(r, 15));
            }
          })(),
        );

        await Promise.all([chaosInjector, ...vuWorkers]);
        const totalChaosMs = performance.now() - tChaosStart;

        // Phân loại chính xác từng request theo đúng mốc thời gian trước / trong lúc / sau khi tắt Redis
        const beforeStop = records.filter((r) => r.finishedAt < stopStartedAt);
        const duringStop = records.filter(
          (r) => r.finishedAt >= stopStartedAt && r.startedAt <= stopFinishedAt,
        );
        const afterStop = records.filter((r) => r.startedAt > stopFinishedAt);

        const totalSent = records.length;
        const totalOk = records.filter((r) => r.status === 201).length;
        const total5xx = records.filter((r) => r.status >= 500).length;
        const totalOther = totalSent - totalOk - total5xx;

        const okBefore = beforeStop.filter((r) => r.status === 201).length;
        const okDuring = duringStop.filter((r) => r.status === 201).length;
        const okAfter = afterStop.filter((r) => r.status === 201).length;

        console.log(`  Tổng thời gian bắn liên tục : ${totalChaosMs.toFixed(0)} ms (${VU_COUNT} VU song song)`);
        console.log(`  1) Trước khi stop Redis     : ok_201=${okBefore}/${beforeStop.length} (Circuit = CLOSED -> Redis Atomic)`);
        console.log(`  2) NGAY TRONG LÚC stop Redis: ok_201=${okDuring}/${duringStop.length} (Khoảnh khắc chuyển CLOSED -> OPEN)`);
        console.log(`  3) Sau khi Redis đã tắt hẳn : ok_201=${okAfter}/${afterStop.length} (Circuit = OPEN -> Postgres FOR UPDATE)`);
        console.log(`  => TỔNG CỘNG                : ok_201=${totalOk}/${totalSent} | err_5xx=${total5xx} | other=${totalOther}`);

        assert.ok(beforeStop.length > 0, 'Phải có request hoàn thành trước khi tắt Redis');
        assert.ok(afterStop.length > 0, 'Phải có request tiếp tục chạy sau khi Redis tắt hẳn');
        assert.equal(total5xx, 0, 'Tuyệt đối không được phát sinh lỗi HTTP 5xx khi tắt Redis giữa chừng');
        assert.equal(totalOk, totalSent, `Mọi lệnh rút tiền hợp lệ phải thành công 100% (${totalOk}/${totalSent})`);

        // =====================================================================
        // PHA 2: CHỐNG ÂM TIỀN 20 VU NGAY KHI REDIS ĐANG TẮT (CIRCUIT = OPEN)
        // =====================================================================
        console.log('\n[PHA 2] Kiểm chứng chống âm tiền 20 VU ngay khi Redis ĐANG TẮT (Postgres Lock)');
        const openRace = await req(baseUrl, 'POST', '/accounts', {
          token: user.accessToken,
          body: {
            accountName: 'TSK-03 Overdraft Fallback Test',
            accountType: 'PAYMENT',
            initialDeposit: '100000',
          },
        });
        assert.equal(openRace.status, 201);
        const raceAccId = openRace.json.data.id;

        const overdraftResults = await Promise.all(
          Array.from({ length: 20 }, () =>
            req(baseUrl, 'POST', `/accounts/${raceAccId}/transactions`, {
              token: user.accessToken,
              headers: { 'Idempotency-Key': randomUUID() },
              body: { type: 'DEBIT', amount: '10000' },
            }),
          ),
        );

        const raceOk = overdraftResults.filter((r) => r.status === 201).length;
        const race409 = overdraftResults.filter(
          (r) => r.status === 409 && r.json?.error?.code === 'INSUFFICIENT_FUNDS',
        ).length;
        const race5xx = overdraftResults.filter((r) => r.status >= 500).length;

        assert.equal(raceOk, 10, `Kỳ vọng 10 lệnh 201 khi Redis DOWN, thực tế=${raceOk}`);
        assert.equal(race409, 10, `Kỳ vọng 10 lệnh 409 khi Redis DOWN, thực tế=${race409}`);
        assert.equal(race5xx, 0);

        const raceAccCheck = await req(baseUrl, 'GET', `/accounts/${raceAccId}`, {
          token: user.accessToken,
        });
        assert.equal(raceAccCheck.status, 200);
        assert.equal(raceAccCheck.json.data.currentBalance, '0');
        console.log(
          `  Overdraft 20 VU (Redis DOWN): ok_201=${raceOk} | rejected_409=${race409} | err_5xx=${race5xx} | final_balance=${raceAccCheck.json.data.currentBalance} VND (0% overdraft)`,
        );

        // =====================================================================
        // PHA 3: BẬT LẠI REDIS -> COOLDOWN -> HALF_OPEN -> CLOSED (TỰ HỒI PHỤC)
        // =====================================================================
        console.log(`\n[PHA 3] Chạy "docker start ${REDIS_CONTAINER}" & chờ cooldown 10.5s -> HALF_OPEN -> CLOSED`);
        await dockerAsync(['start', REDIS_CONTAINER]);
        redisStoppedByScript = false;
        await waitForRedisPing();
        console.log(`  [RECOVERY] Container "${REDIS_CONTAINER}" đã chạy lại (PONG). Đang chờ cooldown 10.5s...`);

        await new Promise((r) => setTimeout(r, 10500));

        // Gửi 5 lệnh rút để kích hoạt probe HALF_OPEN -> đóng lại CLOSED
        const WAVE3_COUNT = 5;
        let wave3Ok = 0;
        for (let i = 0; i < WAVE3_COUNT; i++) {
          const res = await req(baseUrl, 'POST', `/accounts/${mainAccId}/transactions`, {
            token: user.accessToken,
            headers: { 'Idempotency-Key': randomUUID() },
            body: {
              type: 'DEBIT',
              amount: DEBIT_AMOUNT.toString(),
              description: `wave3-recovery-${i + 1}`,
            },
          });
          if (res.status === 201) wave3Ok++;
        }
        assert.equal(wave3Ok, WAVE3_COUNT);

        // Dùng client Redis mới để chờ worker xả sạch queue (kể cả phần Redis lưu từ dump.rdb)
        const freshRedis = createRedis(loadEnv());
        try {
          await waitForQueueDrain(freshRedis);
          const redisRecoveredKey = await freshRedis.exists(`res:account:${mainAccId}`);
          assert.equal(
            redisRecoveredKey,
            1,
            'Sau khi hồi phục HALF_OPEN -> CLOSED, Redis phải tự nạp lại res:account',
          );
          console.log(
            `  Wave 3 (${WAVE3_COUNT} reqs recovery)     : ok_201=${wave3Ok}/${WAVE3_COUNT} | redis_key=RECOVERED (Circuit = CLOSED)`,
          );

          // Xóa cache đọc để đối soát thẳng từ PostgreSQL
          await clearRedisPrefix(freshRedis, `accounts:*${mainAccId}*`);
          await clearRedisPrefix(freshRedis, `accounts:*${user.userId}*`);
        } finally {
          await freshRedis.quit();
        }

        // =====================================================================
        // PHA 4: ĐỐI SOÁT SỔ CÁI 100% TRÊN POSTGRESQL
        // =====================================================================
        console.log('\n[PHA 4] Đối soát sổ cái cuối cùng trên PostgreSQL (Trước + Trong lúc + Sau tắt Redis)');
        const expectedTotalDebits = 1 + totalOk + WAVE3_COUNT;
        const expectedFinalBalance = INITIAL_BALANCE - BigInt(expectedTotalDebits) * DEBIT_AMOUNT;

        const finalAcc = await req(baseUrl, 'GET', `/accounts/${mainAccId}`, {
          token: user.accessToken,
        });
        assert.equal(finalAcc.status, 200);
        assert.equal(
          finalAcc.json.data.currentBalance,
          expectedFinalBalance.toString(),
          `Số dư cuối kỳ vọng=${expectedFinalBalance}, thực tế=${finalAcc.json.data.currentBalance}`,
        );

        const finalHistory = await req(
          baseUrl,
          'GET',
          `/accounts/${mainAccId}/transactions?type=DEBIT&page=1&limit=1`,
          { token: user.accessToken },
        );
        assert.equal(finalHistory.status, 200);
        assert.equal(
          finalHistory.json.pagination.total,
          expectedTotalDebits,
          `Tổng bút toán DEBIT kỳ vọng=${expectedTotalDebits}, thực tế=${finalHistory.json.pagination.total}`,
        );

        console.log(
          `  Ledger Reconciliation       : initial=${INITIAL_BALANCE} | debits=${expectedTotalDebits} (${BigInt(expectedTotalDebits) * DEBIT_AMOUNT} VND) | final_balance=${finalAcc.json.data.currentBalance} VND | lost_tx=0 (100% MATCH)`,
        );
        console.log('========================================================================');
        console.log('ALL TSK-03 LIVE CHAOS CIRCUIT BREAKER CHECKS PASSED!');
        console.log('========================================================================');
      },
      { RATE_LIMIT_ENABLED: 'false', RISK_CONTROL_ENABLED: 'false' },
    );
  } finally {
    // Luôn đảm bảo bật lại container Redis nếu script gặp lỗi hoặc bị Ctrl+C giữa chừng
    if (redisStoppedByScript || !isRedisContainerRunning()) {
      try {
        dockerSync(['start', REDIS_CONTAINER]);
        await waitForRedisPing(5000);
      } catch {}
    }
  }
}

main().catch((err) => {
  console.error('\n[FAIL] TSK-03 circuit-breaker verification failed:', err);
  process.exit(1);
});
