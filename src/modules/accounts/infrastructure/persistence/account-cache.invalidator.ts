import { Injectable } from '@nestjs/common';
import { MultiLevelCacheService } from '@src/infrastructure/cache/multi-level-cache.service';
import type {
  AccountCacheInvalidateOptions,
  AccountCachePort,
  InvalidateAccountCacheInput,
} from '../../application/ports/account-cache.port';
import type { AccountStatus } from '../../domain/enums/account-status';

export const accountCacheKeys = {
  byId: (id: string) => `accounts:id:${id}`,
  byAccountNumber: (accountNumber: string) =>
    `accounts:acc_no:${accountNumber}`,
  userList: (
    userId: string,
    status: AccountStatus | undefined,
    page: number,
    limit: number,
  ) => `accounts:user:${userId}:list:${status ?? 'ALL'}:p${page}:l${limit}`,
  userListPattern: (userId: string) => `accounts:user:${userId}:*`,
  userListIndex: (userId: string) => `accounts:user:${userId}:list_keys`,
};

@Injectable()
export class AccountCacheInvalidator implements AccountCachePort {
  constructor(private readonly cache: MultiLevelCacheService) {}

  async invalidateAccount(
    input: InvalidateAccountCacheInput,
    options?: AccountCacheInvalidateOptions,
  ): Promise<void> {
    const exactKeys = [accountCacheKeys.byId(input.id)];
    if (input.accountNumber) {
      exactKeys.push(accountCacheKeys.byAccountNumber(input.accountNumber));
    }

    const indexKey = input.userId
      ? accountCacheKeys.userListIndex(input.userId)
      : undefined;
    const listPattern = input.userId
      ? accountCacheKeys.userListPattern(input.userId)
      : undefined;

    if (typeof this.cache.invalidateKeysAndIndex === 'function') {
      await this.cache.invalidateKeysAndIndex(
        exactKeys,
        indexKey,
        listPattern,
        options,
      );
      return;
    }

    const tasks: Promise<void>[] = exactKeys.map((key) =>
      options ? this.cache.del(key, options) : this.cache.del(key),
    );

    if (listPattern) {
      tasks.push(
        options
          ? this.cache.delByPattern(listPattern, options)
          : this.cache.delByPattern(listPattern),
      );
    }

    await Promise.all(tasks);
  }

  async invalidateUserLists(
    userId: string,
    options?: AccountCacheInvalidateOptions,
  ): Promise<void> {
    const indexKey = accountCacheKeys.userListIndex(userId);
    const pattern = accountCacheKeys.userListPattern(userId);
    if (typeof this.cache.invalidateKeysAndIndex === 'function') {
      await this.cache.invalidateKeysAndIndex([], indexKey, pattern, options);
      return;
    }
    if (options) {
      await this.cache.delByPattern(pattern, options);
      return;
    }
    await this.cache.delByPattern(pattern);
  }
}
