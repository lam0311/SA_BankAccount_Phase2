import { randomUUID } from "node:crypto";
import { Injectable, Optional } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { AccountContentionGate } from "@src/common/concurrency";
import { ServiceUnavailableError } from "@src/common/domain/errors";
import {
  ACCOUNT_EVENTS,
  type AccountBalanceChangedEventPayload,
  type AccountIdentityPayload,
} from "@src/common/events";
import { OutboxService, type OutboxEventRecord } from "@src/infrastructure/outbox";
import { PrismaService } from "@src/infrastructure/prisma";
import {
  AccountSnapshot,
  CommitAtomicTransferInput,
  CreateTransactionEntryInput,
  CreateTransferInput,
  MoneyMovementTransactionContext,
  TransactionEntryRecord,
  TransferRecord,
  UnitOfWorkExecuteOptions,
  UnitOfWorkPort,
} from "../../application/ports/unit-of-work.port";

function isDbLockOrPoolTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: string }).code;
  if (
    code === "55P03" ||
    code === "57014" ||
    code === "P2024" ||
    code === "P2028"
  ) {
    return true;
  }
  const msg = error.message.toLowerCase();
  return (
    msg.includes("lock timeout") ||
    msg.includes("statement timeout") ||
    msg.includes("55p03") ||
    msg.includes("57014") ||
    msg.includes("timeout exceeded when trying to connect") ||
    msg.includes("unable to start a transaction in the given time")
  );
}

type PrismaTx = Prisma.TransactionClient;

interface RawAccountLockRow {
  id: string;
  userId: string;
  accountNumber: string;
  currentBalance: string;
  status: "ACTIVE" | "FROZEN" | "CLOSED";
}

@Injectable()
export class PrismaUnitOfWork implements UnitOfWorkPort {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly outbox?: OutboxService,
    @Optional() private readonly contentionGate?: AccountContentionGate,
  ) {}

  async execute<T>(
    work: (ctx: MoneyMovementTransactionContext) => Promise<T>,
    options?: UnitOfWorkExecuteOptions,
  ): Promise<T> {
    const runTransaction = async (): Promise<T> => {
      const knownAccounts = new Map<string, AccountIdentityPayload>();
      const touchedAccountIds = new Set<string>();

      const poolMetrics =
        typeof this.prisma.getPoolMetrics === "function"
          ? this.prisma.getPoolMetrics()
          : null;
      const txOptions = {
        maxWait: poolMetrics?.lockTimeoutMs ?? 2000,
        timeout: poolMetrics?.statementTimeoutMs ?? 5000,
      };

      let txResult: { data: T; outboxEvent: OutboxEventRecord | null };
      try {
        txResult = await this.prisma.$transaction(async (tx) => {
          let preRecordedOutboxEvent: OutboxEventRecord<AccountBalanceChangedEventPayload> | null =
            null;
          const ctx = this.buildContext(
            tx,
            knownAccounts,
            touchedAccountIds,
            (event) => {
              preRecordedOutboxEvent = event;
            },
          );
          const result = await work(ctx);

          if (preRecordedOutboxEvent) {
            return { data: result, outboxEvent: preRecordedOutboxEvent };
          }

          if (touchedAccountIds.size === 0) {
            return { data: result, outboxEvent: null };
          }

          const accounts = await this.resolveTouchedAccounts(
            tx,
            touchedAccountIds,
            knownAccounts,
          );

          const eventRecord =
            await OutboxService.recordInTransaction<AccountBalanceChangedEventPayload>(
              tx,
              {
                aggregateType: "BankAccount",
                aggregateId: accounts[0].accountId,
                eventType: ACCOUNT_EVENTS.BALANCE_CHANGED,
                payload: { accounts },
              },
            );

          return { data: result, outboxEvent: eventRecord };
        }, txOptions);
      } catch (error) {
        if (isDbLockOrPoolTimeout(error)) {
          throw new ServiceUnavailableError(
            "Database is temporarily busy on this account, please retry shortly",
            [{ field: "database", reason: "lock_or_pool_timeout" }],
          );
        }
        throw error;
      }

      if (txResult.outboxEvent && this.outbox) {
        await this.outbox.dispatchCommitted([txResult.outboxEvent]);
      }

      return txResult.data;
    };

    if (this.contentionGate && options?.lockKeys?.length) {
      return this.contentionGate.runWithKeys(options.lockKeys, runTransaction);
    }

    return runTransaction();
  }

  private async resolveTouchedAccounts(
    tx: PrismaTx,
    touchedAccountIds: Set<string>,
    knownAccounts: Map<string, AccountIdentityPayload>,
  ): Promise<AccountIdentityPayload[]> {
    const missingIds = Array.from(touchedAccountIds).filter(
      (id) => !knownAccounts.has(id),
    );

    if (
      missingIds.length > 0 &&
      typeof tx.bankAccount?.findMany === "function"
    ) {
      const rows = await tx.bankAccount.findMany({
        where: { id: { in: missingIds } },
        select: { id: true, userId: true, accountNumber: true },
      });
      for (const row of rows) {
        knownAccounts.set(row.id, {
          accountId: row.id,
          userId: row.userId,
          accountNumber: row.accountNumber,
        });
      }
    }

    return Array.from(touchedAccountIds).map(
      (accountId) =>
        knownAccounts.get(accountId) ?? {
          accountId,
          userId: "",
          accountNumber: "",
        },
    );
  }

  private buildContext(
    tx: PrismaTx,
    knownAccounts: Map<string, AccountIdentityPayload>,
    touchedAccountIds: Set<string>,
    onPreRecordedOutbox?: (
      event: OutboxEventRecord<AccountBalanceChangedEventPayload>,
    ) => void,
  ): MoneyMovementTransactionContext {
    return {
      accounts: {
        lockForUpdate: async (
          accountId: string,
        ): Promise<AccountSnapshot | null> => {
          const rows = await tx.$queryRaw<RawAccountLockRow[]>(
            Prisma.sql`
              SELECT
                id,
                user_id AS "userId",
                account_number AS "accountNumber",
                current_balance::text AS "currentBalance",
                status
              FROM bank_accounts
              WHERE id = ${accountId}
              FOR UPDATE
            `,
          );
          const row = rows[0] ?? null;
          if (row) {
            knownAccounts.set(row.id, {
              accountId: row.id,
              userId: row.userId,
              accountNumber: row.accountNumber,
            });
          }
          return row;
        },

        lockManyForUpdate: async (
          accountIds: readonly string[],
        ): Promise<AccountSnapshot[]> => {
          const uniqueSortedIds = Array.from(new Set(accountIds.filter(Boolean))).sort();
          if (uniqueSortedIds.length === 0) return [];

          const rows = await tx.$queryRaw<RawAccountLockRow[]>(
            Prisma.sql`
              SELECT
                id,
                user_id AS "userId",
                account_number AS "accountNumber",
                current_balance::text AS "currentBalance",
                status
              FROM bank_accounts
              WHERE id IN (${Prisma.join(uniqueSortedIds)})
              ORDER BY id ASC
              FOR UPDATE
            `,
          );

          for (const row of rows) {
            knownAccounts.set(row.id, {
              accountId: row.id,
              userId: row.userId,
              accountNumber: row.accountNumber,
            });
          }
          return rows;
        },

        findByAccountNumber: async (
          accountNumber: string,
        ): Promise<AccountSnapshot | null> => {
          const acc = await tx.bankAccount.findUnique({
            where: { accountNumber },
            select: {
              id: true,
              userId: true,
              currentBalance: true,
              status: true,
              accountNumber: true,
            },
          });
          if (!acc) return null;
          knownAccounts.set(acc.id, {
            accountId: acc.id,
            userId: acc.userId,
            accountNumber: acc.accountNumber,
          });
          return {
            id: acc.id,
            userId: acc.userId,
            currentBalance: acc.currentBalance.toString(),
            status: acc.status as "ACTIVE" | "FROZEN" | "CLOSED",
            accountNumber: acc.accountNumber,
          };
        },

        updateBalance: async (
          accountId: string,
          newBalance: string,
        ): Promise<void> => {
          await tx.bankAccount.update({
            where: { id: accountId },
            data: { currentBalance: newBalance },
          });
          touchedAccountIds.add(accountId);
        },
      },

      transactions: {
        findByAccountAndIdempotencyKey: async (
          accountId: string,
          idempotencyKey: string,
        ): Promise<TransactionEntryRecord | null> => {
          const record = await tx.financialTransaction.findUnique({
            where: {
              uq_transaction_idempotency: {
                accountId,
                idempotencyKey,
              },
            },
          });
          if (!record) return null;
          return {
            ...(record as unknown as TransactionEntryRecord),
            amount: record.amount.toString(),
            balanceAfter: record.balanceAfter.toString(),
          };
        },
        create: async (
          input: CreateTransactionEntryInput,
        ): Promise<TransactionEntryRecord> => {
          const record = await tx.financialTransaction.create({
            data: {
              accountId: input.accountId,
              transferId: input.transferId ?? null,
              transactionType: input.transactionType,
              referenceType: input.referenceType,
              amount: input.amount,
              balanceAfter: input.balanceAfter,
              description: input.description ?? null,
              idempotencyKey: input.idempotencyKey ?? null,
            },
          });
          return {
            ...(record as unknown as TransactionEntryRecord),
            amount: record.amount.toString(),
            balanceAfter: record.balanceAfter.toString(),
          };
        },

        createMany: async (
          inputs: readonly CreateTransactionEntryInput[],
        ): Promise<void> => {
          if (inputs.length === 0) return;
          await tx.financialTransaction.createMany({
            data: inputs.map((input) => ({
              accountId: input.accountId,
              transferId: input.transferId ?? null,
              transactionType: input.transactionType,
              referenceType: input.referenceType,
              amount: input.amount,
              balanceAfter: input.balanceAfter,
              description: input.description ?? null,
              idempotencyKey: input.idempotencyKey ?? null,
            })),
          });
        },
      },

      transfers: {
        findBySourceAndIdempotencyKey: async (
          sourceAccountId: string,
          idempotencyKey: string,
        ): Promise<TransferRecord | null> => {
          const record = await tx.transfer.findUnique({
            where: {
              uq_transfer_idempotency: {
                sourceAccountId,
                idempotencyKey,
              },
            },
          });
          if (!record) return null;
          return {
            ...(record as unknown as TransferRecord),
            amount: record.amount.toString(),
          };
        },

        create: async (input: CreateTransferInput): Promise<TransferRecord> => {
          const record = await tx.transfer.create({
            data: {
              sourceAccountId: input.sourceAccountId,
              destinationAccountId: input.destinationAccountId,
              initiatedByUserId: input.initiatedByUserId,
              amount: input.amount,
              description: input.description ?? null,
              idempotencyKey: input.idempotencyKey,
            },
          });
          return {
            ...(record as unknown as TransferRecord),
            amount: record.amount.toString(),
          };
        },

        commitAtomicTransfer: async (
          input: CommitAtomicTransferInput,
        ): Promise<TransferRecord> => {
          const transferId = randomUUID();
          const debitTxId = randomUUID();
          const creditTxId = randomUUID();
          const outboxId = randomUUID();

          const toIdentity = (accountId: string): AccountIdentityPayload =>
            knownAccounts.get(accountId) ?? {
              accountId,
              userId: "",
              accountNumber: "",
            };

          const outboxPayload: AccountBalanceChangedEventPayload = {
            accounts: [
              toIdentity(input.sourceAccountId),
              toIdentity(input.destinationAccountId),
            ],
          };

          const rows = await tx.$queryRaw<
            Array<{
              id: string;
              sourceAccountId: string;
              destinationAccountId: string;
              initiatedByUserId: string;
              amount: string;
              description: string | null;
              idempotencyKey: string;
              status: string;
              createdAt: Date | string;
              outboxId: string;
              outboxCreatedAt: Date | string;
            }>
          >(
            Prisma.sql`
              WITH
              upd_src AS (
                UPDATE bank_accounts
                SET current_balance = ${input.newSourceBalance}::decimal(18,0), updated_at = NOW()
                WHERE id = ${input.sourceAccountId}
              ),
              upd_dst AS (
                UPDATE bank_accounts
                SET current_balance = ${input.newDestBalance}::decimal(18,0), updated_at = NOW()
                WHERE id = ${input.destinationAccountId}
              ),
              new_tr AS (
                INSERT INTO transfers (
                  id, source_account_id, destination_account_id, initiated_by_user_id,
                  amount, description, idempotency_key, status, created_at
                )
                VALUES (
                  ${transferId}, ${input.sourceAccountId}, ${input.destinationAccountId}, ${input.initiatedByUserId},
                  ${input.amount}::decimal(18,0), ${input.description ?? null}, ${input.idempotencyKey}, 'COMPLETED'::"TransferStatus", NOW()
                )
                RETURNING
                  id,
                  source_account_id AS "sourceAccountId",
                  destination_account_id AS "destinationAccountId",
                  initiated_by_user_id AS "initiatedByUserId",
                  amount::text AS "amount",
                  description,
                  idempotency_key AS "idempotencyKey",
                  status::text AS "status",
                  created_at AS "createdAt"
              ),
              ins_tx AS (
                INSERT INTO financial_transactions (
                  id, account_id, transfer_id, transaction_type, reference_type,
                  amount, balance_after, status, description, created_at
                )
                SELECT
                  v.tx_id, v.account_id, new_tr.id, v.tx_type, v.ref_type,
                  ${input.amount}::decimal(18,0), v.bal_after, 'COMPLETED'::"TransactionStatus",
                  ${input.description ?? null}, NOW()
                FROM new_tr
                CROSS JOIN (
                  VALUES
                    (${debitTxId}, ${input.sourceAccountId}, 'DEBIT'::"TransactionType", 'TRANSFER_OUT'::"ReferenceType", ${input.newSourceBalance}::decimal(18,0)),
                    (${creditTxId}, ${input.destinationAccountId}, 'CREDIT'::"TransactionType", 'TRANSFER_IN'::"ReferenceType", ${input.newDestBalance}::decimal(18,0))
                ) AS v(tx_id, account_id, tx_type, ref_type, bal_after)
              ),
              ins_ob AS (
                INSERT INTO outbox_events (
                  id, aggregate_type, aggregate_id, event_type, payload, created_at
                )
                VALUES (
                  ${outboxId}, 'BankAccount', ${input.sourceAccountId},
                  ${ACCOUNT_EVENTS.BALANCE_CHANGED}, ${JSON.stringify(outboxPayload)}::jsonb, NOW()
                )
                RETURNING id AS "outboxId", created_at AS "outboxCreatedAt"
              )
              SELECT new_tr.*, ins_ob."outboxId", ins_ob."outboxCreatedAt"
              FROM new_tr, ins_ob
            `,
          );

          const row = rows[0];
          onPreRecordedOutbox?.({
            id: row.outboxId,
            aggregateType: "BankAccount",
            aggregateId: input.sourceAccountId,
            eventType: ACCOUNT_EVENTS.BALANCE_CHANGED,
            payload: outboxPayload,
            createdAt:
              row.outboxCreatedAt instanceof Date
                ? row.outboxCreatedAt
                : new Date(row.outboxCreatedAt),
          });

          return {
            id: row.id,
            sourceAccountId: row.sourceAccountId,
            destinationAccountId: row.destinationAccountId,
            initiatedByUserId: row.initiatedByUserId,
            amount: String(row.amount),
            description: row.description ?? null,
            idempotencyKey: row.idempotencyKey,
            status: row.status,
            createdAt:
              row.createdAt instanceof Date
                ? row.createdAt
                : new Date(row.createdAt),
          };
        },
      },
    };
  }
}
