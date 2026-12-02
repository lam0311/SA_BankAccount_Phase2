import { registerAs } from "@nestjs/config";

export default registerAs("database", () => ({
  url: process.env.DATABASE_URL,
  poolMax: parseInt(process.env.DB_POOL_MAX ?? "25", 10),
  connectionTimeoutMs: parseInt(
    process.env.DB_CONNECTION_TIMEOUT_MS ?? "2000",
    10,
  ),
  lockTimeoutMs: parseInt(process.env.DB_LOCK_TIMEOUT_MS ?? "2000", 10),
  statementTimeoutMs: parseInt(
    process.env.DB_STATEMENT_TIMEOUT_MS ?? "5000",
    10,
  ),
  hotAccountMaxConcurrent: parseInt(
    process.env.HOT_ACCOUNT_MAX_CONCURRENT ?? "3",
    10,
  ),
  hotAccountMaxQueue: parseInt(process.env.HOT_ACCOUNT_MAX_QUEUE ?? "50", 10),
  hotAccountQueueTimeoutMs: parseInt(
    process.env.HOT_ACCOUNT_QUEUE_TIMEOUT_MS ?? "1500",
    10,
  ),
}));
