import http from 'k6/http';
import { sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * Kịch bản k6 kiểm chứng Hot Account Contention & Bảo vệ DB Connection Pool:
 * - Scenario 1 (hot_account_storm): 200 VU đổ lệnh nạp tiền (SELECT ... FOR UPDATE) vào CÙNG 1 Hot Account.
 * - Scenario 2 (other_users_probe): 10 VU là user bình thường khác liên tục đọc/ghi trên tài khoản riêng của họ.
 *
 * Mục tiêu:
 * - Không gây cháy Connection Pool (other_users_errors == 0%).
 * - Độ trễ của user khác vẫn giữ < 50ms (other_user_duration p95 < 50ms).
 * - Số dư Hot Account sau tải khớp 100% với số lệnh HTTP 201 (dù có lệnh bị fail-fast 503).
 */
const fixture = JSON.parse(open(__ENV.FIXTURE));
const hotVus = Number(__ENV.HOT_VUS || 200);
const otherVus = Number(__ENV.OTHER_VUS || 10);
const duration = __ENV.DURATION || '30s';
const base = __ENV.BASE_URL || 'http://127.0.0.1:3000/api/v1';

const hotDuration = new Trend('hot_account_duration', true);
const otherDuration = new Trend('other_user_duration', true);
const hotSuccesses = new Counter('hot_account_201');
const hotShed503 = new Counter('hot_account_503');
const hotUnexpectedErrors = new Rate('hot_account_unexpected_errors');
const otherErrors = new Rate('other_user_errors');
const otherSuccesses = new Counter('other_user_successes');

export const options = {
  scenarios: {
    hot_account_storm: {
      executor: 'constant-vus',
      exec: 'hammerHotAccount',
      vus: hotVus,
      duration,
      gracefulStop: '10s',
    },
    other_users_probe: {
      executor: 'constant-vus',
      exec: 'probeOtherUser',
      vus: otherVus,
      duration,
      gracefulStop: '10s',
    },
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  thresholds: {
    other_user_errors: ['rate==0'],
    other_user_duration: ['p(95)<50'],
    hot_account_unexpected_errors: ['rate<0.01'],
  },
};

export function hammerHotAccount() {
  const res = http.post(
    `${base}/accounts/${fixture.hotAccountId}/transactions`,
    JSON.stringify({ type: 'CREDIT', amount: '1' }),
    {
      timeout: '10s',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${fixture.hotToken}`,
        'Idempotency-Key': `hot-${__VU}-${__ITER}-${Date.now()}`,
      },
      tags: { name: 'hot_account_credit' },
    },
  );
  hotDuration.add(res.timings.duration);
  if (res.status === 201) {
    hotSuccesses.add(1);
    hotUnexpectedErrors.add(0);
  } else if (res.status === 503) {
    // Fail-fast chủ động từ AccountContentionGate / lock_timeout -> bảo vệ pool
    hotShed503.add(1);
    hotUnexpectedErrors.add(0);
  } else {
    hotUnexpectedErrors.add(1);
  }
  sleep(0.05);
}

export function probeOtherUser() {
  // User bình thường thực hiện giao dịch ghi thật vào tài khoản riêng của chính mình (chạm DB Pool)
  const res = http.post(
    `${base}/accounts/${fixture.otherAccountId}/transactions`,
    JSON.stringify({ type: 'CREDIT', amount: '1' }),
    {
      timeout: '10s',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${fixture.otherToken}`,
        'Idempotency-Key': `other-${__VU}-${__ITER}-${Date.now()}`,
      },
      tags: { name: 'other_user_credit' },
    },
  );
  otherDuration.add(res.timings.duration);
  const ok = res.status === 201;
  otherErrors.add(!ok);
  if (ok) otherSuccesses.add(1);
  sleep(0.1);
}

export function handleSummary(data) {
  const out = {
    hot_account_201: data.metrics.hot_account_201?.values?.count ?? 0,
    hot_account_503: data.metrics.hot_account_503?.values?.count ?? 0,
    hot_account_duration: data.metrics.hot_account_duration?.values,
    other_user_successes: data.metrics.other_user_successes?.values?.count ?? 0,
    other_user_errors: data.metrics.other_user_errors?.values,
    other_user_duration: data.metrics.other_user_duration?.values,
  };
  const files = { stdout: JSON.stringify(out, null, 2) + '\n' };
  if (__ENV.SUMMARY) {
    files[__ENV.SUMMARY] = JSON.stringify(data, null, 2);
  }
  return files;
}
