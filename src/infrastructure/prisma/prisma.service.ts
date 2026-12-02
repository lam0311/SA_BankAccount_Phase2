import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { LoggerService } from "@src/common/observability";

export interface DatabasePoolMetrics {
  readonly max: number;
  readonly totalCount: number;
  readonly idleCount: number;
  readonly waitingCount: number;
  readonly lockTimeoutMs: number;
  readonly statementTimeoutMs: number;
}

/**
 * PrismaService
 *
 * Bọc PrismaClient cùng pg.Pool được cấu hình tường minh:
 * - pool max, connectionTimeoutMillis: giới hạn & bảo vệ DB Connection Pool
 * - lock_timeout & statement_timeout qua PostgreSQL session options: chặn chờ khóa vô hạn
 * - OnModuleInit / OnModuleDestroy: gắn vòng đời với NestJS & đóng pool an toàn khi shutdown
 */
@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  private readonly pool: Pool;
  private readonly poolMax: number;
  private readonly lockTimeoutMs: number;
  private readonly statementTimeoutMs: number;

  constructor(
    configService: ConfigService,
    private readonly logger: LoggerService,
  ) {
    const connectionString = configService.getOrThrow<string>("database.url");
    const getNum = (key: string, fallback: number): number => {
      if (typeof configService.get !== "function") return fallback;
      const val = configService.get<number>(key);
      return typeof val === "number" && Number.isFinite(val) ? val : fallback;
    };

    const poolMax = getNum("database.poolMax", 25);
    const connectionTimeoutMillis = getNum(
      "database.connectionTimeoutMs",
      2000,
    );
    const lockTimeoutMs = getNum("database.lockTimeoutMs", 2000);
    const statementTimeoutMs = getNum("database.statementTimeoutMs", 5000);

    const pool = new Pool({
      connectionString,
      max: poolMax,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis,
      options: `-c lock_timeout=${lockTimeoutMs} -c statement_timeout=${statementTimeoutMs}`,
    });

    const adapter = new PrismaPg(pool);
    super({ adapter });

    this.pool = pool;
    this.poolMax = poolMax;
    this.lockTimeoutMs = lockTimeoutMs;
    this.statementTimeoutMs = statementTimeoutMs;
  }

  getPoolMetrics(): DatabasePoolMetrics {
    return {
      max: this.poolMax,
      totalCount: this.pool.totalCount,
      idleCount: this.pool.idleCount,
      waitingCount: this.pool.waitingCount,
      lockTimeoutMs: this.lockTimeoutMs,
      statementTimeoutMs: this.statementTimeoutMs,
    };
  }

  async onModuleInit(): Promise<void> {
    try {
      await this.$connect();
      this.logger.log(
        `Database connection established (poolMax=${this.poolMax}, lockTimeoutMs=${this.lockTimeoutMs}, statementTimeoutMs=${this.statementTimeoutMs})`,
        PrismaService.name,
      );
    } catch (error) {
      this.logger.error(
        "Failed to establish database connection",
        error instanceof Error ? error.stack : undefined,
        PrismaService.name,
      );
      throw error;
    }
  }

  async onModuleDestroy(): Promise<void> {
    try {
      await this.$disconnect();
      await this.pool.end();
      this.logger.log("Database connection closed", PrismaService.name);
    } catch (error) {
      this.logger.error(
        "Error during database disconnection",
        error instanceof Error ? error.stack : undefined,
        PrismaService.name,
      );
    }
  }
}
