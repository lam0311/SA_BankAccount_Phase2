import { createHash } from 'node:crypto';
import { Money } from '../../../../common/domain/value-objects/money.value-object';
import { ValidationError } from '../../../../common/domain/errors/common.errors';
import type {
  BalanceReservationPort,
  WithdrawSettlementPort,
} from '../ports/balance-reservation.port';
import type { RiskControlPort } from '../ports/risk-control.port';
import type {
  AccountNumberResolverPort,
  TransferIdempotencyPort,
} from '../ports/transfer-idempotency.port';
import {
  UnitOfWorkPort,
  MoneyMovementTransactionContext,
  TransferExecutionResult,
} from '../ports/unit-of-work.port';
import {
  AccountNotFoundError,
  AccountClosedError,
  AccountFrozenError,
  InsufficientFundsError,
  SameSourceDestinationError,
  DailyLimitExceededError,
  VelocityLimitExceededError,
  IdempotencyKeyReusedError,
  TransferInProgressError,
} from '../../domain/errors';

export interface TransferMoneyCommand {
  sourceAccountId: string;
  destinationAccountNumber: string;
  initiatedByUserId: string;
  amount: string;
  idempotencyKey: string;
  description?: string;
}

const MAX_VND = 999_999_999_999_999_999n;

function isUniqueTransferIdempotencyError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const errObj = error as { code?: unknown; meta?: { code?: unknown } };
  if (errObj.code === 'P2002' || errObj.code === '23505' || errObj.meta?.code === '23505') {
    return true;
  }
  const msg = error.message.toLowerCase();
  return (
    msg.includes('uq_transfer_idempotency') ||
    msg.includes('duplicate key value violates unique constraint')
  );
}

function computeTransferPayloadHash(command: TransferMoneyCommand): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        command.destinationAccountNumber,
        command.amount,
        command.description ?? null,
      ]),
    )
    .digest('hex');
}

export class TransferMoneyUseCase {
  constructor(
    private readonly unitOfWork: UnitOfWorkPort,
    private readonly reservation?: BalanceReservationPort,
    private readonly settlement?: WithdrawSettlementPort,
    private readonly riskControl?: RiskControlPort,
    private readonly transferIdempotency?: TransferIdempotencyPort,
    private readonly accountNumberResolver?: AccountNumberResolverPort,
  ) {}

  async execute(command: TransferMoneyCommand): Promise<TransferExecutionResult> {
    const payloadHash = computeTransferPayloadHash(command);
    let acquiredLockToken: string | undefined;

    // 1. TSK-04: Kiem tra Idempotency-Key tren Redis truoc moi thao tac DB / Flush
    if (this.transferIdempotency) {
      const idem = await this.transferIdempotency.begin({
        sourceAccountId: command.sourceAccountId,
        idempotencyKey: command.idempotencyKey,
        initiatedByUserId: command.initiatedByUserId,
        payloadHash,
      });

      if (idem.status === 'REPLAY') {
        return { transfer: idem.transfer, isReplay: true };
      }
      if (idem.status === 'FORBIDDEN_OWNER') {
        throw new AccountNotFoundError('Source account not found');
      }
      if (idem.status === 'PAYLOAD_MISMATCH') {
        throw new IdempotencyKeyReusedError();
      }
      if (idem.status === 'IN_PROGRESS') {
        throw new TransferInProgressError();
      }
      if (idem.status === 'ACQUIRED') {
        acquiredLockToken = idem.lockToken;
      }
    }

    let riskMemberId: string | undefined;
    let resolvedDestId: string | undefined;
    let result: TransferExecutionResult;

    const checkExistingTransferReplay = async (
      ctx: MoneyMovementTransactionContext,
      destId: string,
    ): Promise<TransferExecutionResult | null> => {
      const existingTransfer = await ctx.transfers.findBySourceAndIdempotencyKey(
        command.sourceAccountId,
        command.idempotencyKey,
      );
      if (!existingTransfer) return null;

      const samePayload =
        Money.fromString(String(existingTransfer.amount)).equals(
          Money.fromString(command.amount),
        ) &&
        existingTransfer.destinationAccountId === destId &&
        (existingTransfer.description ?? null) === (command.description ?? null);

      if (!samePayload) {
        throw new IdempotencyKeyReusedError();
      }
      return { transfer: existingTransfer, isReplay: true };
    };

    try {
      // 2 & 3. Song song hoa: tra cuu UUID tai khoan dich (L1/L2), xoa cache so du & kiem tra hang doi settlement
      const [destLookup, , shouldFlushSettlement] = await Promise.all([
        this.accountNumberResolver
          ? this.accountNumberResolver.resolveAccountId(command.destinationAccountNumber)
          : Promise.resolve(undefined),
        this.reservation?.invalidate(command.sourceAccountId) ?? Promise.resolve(),
        this.reservation?.hasPendingSettlement
          ? this.reservation.hasPendingSettlement()
          : Promise.resolve(Boolean(this.settlement)),
      ]);

      if (this.accountNumberResolver) {
        if (!destLookup) {
          throw new AccountNotFoundError('Destination account not found');
        }
        if (destLookup === command.sourceAccountId) {
          throw new SameSourceDestinationError();
        }
        resolvedDestId = destLookup;
      }

      if (shouldFlushSettlement) {
        await this.settlement?.flush();
      }

      const lockKeys = resolvedDestId
        ? [command.sourceAccountId, resolvedDestId]
        : [command.sourceAccountId, `acc_no:${command.destinationAccountNumber}`];

      result = await this.unitOfWork.execute(
        async (ctx: MoneyMovementTransactionContext) => {
          let destId = resolvedDestId;
          if (!destId) {
            const destSnapshot = await ctx.accounts.findByAccountNumber(
              command.destinationAccountNumber,
            );
            if (!destSnapshot) {
              throw new AccountNotFoundError('Destination account not found');
            }
            if (destSnapshot.id === command.sourceAccountId) {
              throw new SameSourceDestinationError();
            }
            destId = destSnapshot.id;
          }

          // Sap xep UUID tang dan de triet tieu 100% kha nang deadlock (A->B va B->A)
          const [firstId, secondId] =
            command.sourceAccountId < destId
              ? [command.sourceAccountId, destId]
              : [destId, command.sourceAccountId];

          let sourceAccount;
          let destAccount;

          // Uu tien khoa ca 2 tai khoan trong 1 cau SQL duy nhat (ORDER BY id ASC FOR UPDATE)
          if (ctx.accounts.lockManyForUpdate) {
            const lockedRows = await ctx.accounts.lockManyForUpdate([
              firstId,
              secondId,
            ]);
            sourceAccount =
              lockedRows.find((r) => r.id === command.sourceAccountId) ?? null;
            destAccount = lockedRows.find((r) => r.id === destId) ?? null;
          } else {
            const firstAccount = await ctx.accounts.lockForUpdate(firstId);
            const secondAccount = await ctx.accounts.lockForUpdate(secondId);
            sourceAccount =
              firstId === command.sourceAccountId ? firstAccount : secondAccount;
            destAccount =
              firstId === command.sourceAccountId ? secondAccount : firstAccount;
          }

          if (
            !sourceAccount ||
            sourceAccount.userId !== command.initiatedByUserId
          ) {
            throw new AccountNotFoundError('Source account not found');
          }

          // Khi khong co khoa Redis (Redis BYPASS / test unit), kiem tra DB idempotency ngay tu dau
          if (!acquiredLockToken) {
            const dbReplay = await checkExistingTransferReplay(ctx, destId);
            if (dbReplay) return dbReplay;
          }

          if (sourceAccount.status === 'CLOSED') {
            if (acquiredLockToken) {
              const dbReplay = await checkExistingTransferReplay(ctx, destId);
              if (dbReplay) return dbReplay;
            }
            throw new AccountClosedError('Source account is closed');
          }

          if (sourceAccount.status === 'FROZEN') {
            if (acquiredLockToken) {
              const dbReplay = await checkExistingTransferReplay(ctx, destId);
              if (dbReplay) return dbReplay;
            }
            throw new AccountFrozenError('Source account is frozen');
          }

          if (!destAccount || destAccount.status === 'CLOSED') {
            if (acquiredLockToken) {
              const dbReplay = await checkExistingTransferReplay(ctx, destId);
              if (dbReplay) return dbReplay;
            }
            throw new AccountNotFoundError('Destination account not found');
          }

          const sourceBalance = Money.fromString(sourceAccount.currentBalance);
          const destBalance = Money.fromString(destAccount.currentBalance);
          const transferAmount = Money.fromString(command.amount, {
            allowZero: false,
          });

          if (!sourceBalance.isGreaterThanOrEqual(transferAmount)) {
            if (acquiredLockToken) {
              const dbReplay = await checkExistingTransferReplay(ctx, destId);
              if (dbReplay) return dbReplay;
            }
            throw new InsufficientFundsError();
          }

          const newSourceBalance = sourceBalance
            .subtract(transferAmount)
            .toDecimalString();
          const newDestBalanceMoney = destBalance.add(transferAmount);
          if (BigInt(newDestBalanceMoney.toDecimalString()) > MAX_VND) {
            throw new ValidationError([
              { field: 'amount', reason: 'amount_out_of_range' },
            ]);
          }
          const newDestBalance = newDestBalanceMoney.toDecimalString();

          // Kiem tra han muc ngay va tan suat giao dich truoc khi ghi so du
          if (this.riskControl) {
            const risk = await this.riskControl.checkAndConsumeOutflow(
              sourceAccount.id,
              command.amount,
            );
            if (risk.status === 'VELOCITY_LIMIT_EXCEEDED') {
              throw new VelocityLimitExceededError();
            }
            if (risk.status === 'DAILY_LIMIT_EXCEEDED') {
              throw new DailyLimitExceededError();
            }
            if (risk.status === 'OK') {
              riskMemberId = risk.memberId;
            }
          }

          if (ctx.transfers.commitAtomicTransfer) {
            const transferRecord = await ctx.transfers.commitAtomicTransfer({
              sourceAccountId: sourceAccount.id,
              destinationAccountId: destAccount.id,
              initiatedByUserId: command.initiatedByUserId,
              amount: command.amount,
              newSourceBalance,
              newDestBalance,
              idempotencyKey: command.idempotencyKey,
              description: command.description ?? null,
            });
            return { transfer: transferRecord, isReplay: false };
          }

          await ctx.accounts.updateBalance(sourceAccount.id, newSourceBalance);
          await ctx.accounts.updateBalance(destAccount.id, newDestBalance);

          const transferRecord = await ctx.transfers.create({
            sourceAccountId: sourceAccount.id,
            destinationAccountId: destAccount.id,
            initiatedByUserId: command.initiatedByUserId,
            amount: command.amount,
            idempotencyKey: command.idempotencyKey,
            description: command.description ?? null,
          });

          const debitEntry = {
            accountId: sourceAccount.id,
            transferId: transferRecord.id,
            transactionType: 'DEBIT' as const,
            referenceType: 'TRANSFER_OUT' as const,
            amount: command.amount,
            balanceAfter: newSourceBalance,
            description: command.description ?? null,
          };
          const creditEntry = {
            accountId: destAccount.id,
            transferId: transferRecord.id,
            transactionType: 'CREDIT' as const,
            referenceType: 'TRANSFER_IN' as const,
            amount: command.amount,
            balanceAfter: newDestBalance,
            description: command.description ?? null,
          };

          if (ctx.transactions.createMany) {
            await ctx.transactions.createMany([debitEntry, creditEntry]);
          } else {
            await ctx.transactions.create(debitEntry);
            await ctx.transactions.create(creditEntry);
          }

          return { transfer: transferRecord, isReplay: false };
        },
        { lockKeys },
      );
    } catch (error) {
      if (riskMemberId) {
        await this.riskControl?.releaseOutflow(
          command.sourceAccountId,
          command.amount,
          riskMemberId,
        );
        riskMemberId = undefined;
      }

      if (acquiredLockToken && isUniqueTransferIdempotencyError(error)) {
        try {
          const recovered = await this.unitOfWork.execute(async (ctx) => {
            const destId =
              resolvedDestId ??
              (await ctx.accounts.findByAccountNumber(command.destinationAccountNumber))?.id;
            const existing = await ctx.transfers.findBySourceAndIdempotencyKey(
              command.sourceAccountId,
              command.idempotencyKey,
            );
            if (!existing) return null;
            if (existing.initiatedByUserId !== command.initiatedByUserId) {
              throw new AccountNotFoundError('Source account not found');
            }
            const samePayload =
              Money.fromString(String(existing.amount)).equals(
                Money.fromString(command.amount),
              ) &&
              (!destId || existing.destinationAccountId === destId) &&
              (existing.description ?? null) === (command.description ?? null);
            if (!samePayload) {
              throw new IdempotencyKeyReusedError();
            }
            return { transfer: existing, isReplay: true } satisfies TransferExecutionResult;
          });
          if (recovered) {
            result = recovered;
          } else {
            await this.transferIdempotency?.abort(
              command.sourceAccountId,
              command.idempotencyKey,
              acquiredLockToken,
            );
            throw error;
          }
        } catch (recoveryError) {
          await this.transferIdempotency?.abort(
            command.sourceAccountId,
            command.idempotencyKey,
            acquiredLockToken,
          );
          throw recoveryError;
        }
      } else {
        if (acquiredLockToken) {
          await this.transferIdempotency?.abort(
            command.sourceAccountId,
            command.idempotencyKey,
            acquiredLockToken,
          );
        }
        throw error;
      }
    }

    // 4. Luu ket qua hoan tat len Redis (ca khi replay tu DB de warm lai cache) & xoa cache so du
    const postTasks: Promise<unknown>[] = [];
    if (this.transferIdempotency) {
      postTasks.push(
        this.transferIdempotency.complete({
          sourceAccountId: command.sourceAccountId,
          idempotencyKey: command.idempotencyKey,
          initiatedByUserId: command.initiatedByUserId,
          payloadHash,
          transfer: result.transfer,
        }),
      );
    }
    if (!result.isReplay && this.reservation) {
      postTasks.push(
        this.reservation.invalidate(result.transfer.sourceAccountId),
        this.reservation.invalidate(result.transfer.destinationAccountId),
      );
    }
    if (postTasks.length > 0) {
      await Promise.all(postTasks);
    }

    return result;
  }
}
