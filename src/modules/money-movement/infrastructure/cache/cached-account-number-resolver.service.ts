import { Injectable } from "@nestjs/common";
import { MultiLevelCacheService } from "@src/infrastructure/cache/multi-level-cache.service";
import { PrismaService } from "@src/infrastructure/prisma";
import type { AccountNumberResolverPort } from "../../application/ports/transfer-idempotency.port";

const ACC_NUMBER_CACHE_TTL_SECONDS = 300;

/**
 * Tra cứu ánh xạ bất biến `accountNumber -> accountId` qua L1/L2 + Single-Flight (TSK-17)
 * để TransferMoneyUseCase chuẩn hóa cặp khóa (sourceId, destId) trước khi mở DB transaction
 * và tránh tốn thêm 1 query `SELECT ... WHERE account_number = $1` bên trong transaction.
 */
@Injectable()
export class CachedAccountNumberResolverService
  implements AccountNumberResolverPort
{
  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: MultiLevelCacheService,
  ) {}

  async resolveAccountId(accountNumber: string): Promise<string | null> {
    const cacheKey = `transfer:acc_no_id:${accountNumber}`;
    return this.cache.getOrSet<string | null>(
      cacheKey,
      ACC_NUMBER_CACHE_TTL_SECONDS,
      async () => {
        const account = await this.prisma.bankAccount.findUnique({
          where: { accountNumber },
          select: { id: true },
        });
        return account?.id ?? null;
      },
    );
  }
}
