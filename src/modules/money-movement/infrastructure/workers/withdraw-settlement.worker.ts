import { randomUUID } from "crypto";
import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import {
  ACCOUNT_EVENTS,
  type AccountBalanceChangedEventPayload,
  type AccountIdentityPayload,
} from "@src/common/events";
import { OutboxService } from "@src/infrastructure/outbox";
import { PrismaService } from "@src/infrastructure/prisma";
import {
  BALANCE_RESERVATION,
  type BalanceReservationPort,
  type QueuedWithdrawalItem,
  type WithdrawSettlementPort,
} from "../../application/ports/balance-reservation.port";

const FLUSH_INTERVAL_MS = 50;
const MAX_BATCH_SIZE = 100;
const SETTLEMENT_LOCK_TTL_MS = 5000;
const LOCK_RETRY_INTERVAL_MS = 20;
const LOCK_WAIT_TIMEOUT_MS = 500;

@Injectable()
export class WithdrawSettlementWorker
  implements WithdrawSettlementPort, OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(WithdrawSettlementWorker.name);
  private readonly workerId = randomUUID();
  private timer: NodeJS.Timeout | null = null;
  private activeFlush: Promise<number> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(BALANCE_RESERVATION)
    private readonly reservation: BalanceReservationPort,
    @Optional()
    private readonly outbox?: OutboxService,
  ) {}

  onModuleInit(): void {
    // cu moi 50ms tu dong kiem tra va ghi cac lenh rut dang cho xuong postgres
    this.timer = setInterval(() => {
      if (this.activeFlush) return;
      void this.runFlush(false).catch((err) => {
        this.logger.error(`loi khi worker ghi so cai nen: ${(err as Error).message}`);
      });
    }, FLUSH_INTERVAL_MS);

    // tranh giu tien trinh node khi chay test
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    // xa not cac lenh con trong hang doi truoc khi tat app
    await this.flush();
  }

  async flush(): Promise<number> {
    return this.runFlush(true);
  }

  private async runFlush(waitForLock: boolean): Promise<number> {
    // doi tuan tu neu dang co dot ghi nen chay, tranh nhieu luong cung chay drainQueue
    while (this.activeFlush) {
      await this.activeFlush.catch(() => undefined);
    }

    const current = this.drainQueue(waitForLock);
    this.activeFlush = current;
    try {
      return await current;
    } finally {
      if (this.activeFlush === current) {
        this.activeFlush = null;
      }
    }
  }

  private async drainQueue(waitForLock: boolean): Promise<number> {
    // Uu tien co che an toan tuyet doi: Khoa phan tan -> Peek -> Commit Postgres -> Ack (co kiem tra head)
    // Neu co nhieu instance/worker cung doc 1 Redis hoac dut mang giua chung, khong lenh nao bi mat hay cat nham.
    if (
      this.reservation.peekSettlementBatch &&
      this.reservation.ackSettlementBatch
    ) {
      const hasLock =
        typeof this.reservation.acquireSettlementLock === "function" &&
        typeof this.reservation.releaseSettlementLock === "function";

      if (hasLock) {
        let acquired = await this.reservation.acquireSettlementLock!(
          this.workerId,
          SETTLEMENT_LOCK_TTL_MS,
        );

        if (!acquired && waitForLock) {
          const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
          while (!acquired && Date.now() < deadline) {
            const pending = await this.reservation.peekSettlementBatch(1);
            if (pending.length === 0) return 0;

            await new Promise((resolve) =>
              setTimeout(resolve, LOCK_RETRY_INTERVAL_MS),
            );
            acquired = await this.reservation.acquireSettlementLock!(
              this.workerId,
              SETTLEMENT_LOCK_TTL_MS,
            );
          }
        }

        if (!acquired) return 0;
      }

      try {
        let totalSettled = 0;

        while (true) {
          const batch = await this.reservation.peekSettlementBatch(MAX_BATCH_SIZE);
          if (batch.length === 0) break;

          await this.persistBatch(batch);
          await this.reservation.ackSettlementBatch(batch.length, batch[0].id);
          totalSettled += batch.length;

          if (batch.length < MAX_BATCH_SIZE) break;
        }

        return totalSettled;
      } finally {
        if (hasLock) {
          await this.reservation
            .releaseSettlementLock!(this.workerId)
            .catch(() => undefined);
        }
      }
    }

    if (!this.reservation.popSettlementBatch) return 0;

    let totalSettled = 0;

    while (true) {
      const batch = await this.reservation.popSettlementBatch(MAX_BATCH_SIZE);
      if (batch.length === 0) break;

      try {
        await this.persistBatch(batch);
        totalSettled += batch.length;
      } catch (err) {
        this.logger.error(`ghi lo ${batch.length} lenh rut that bai, tra lai hang doi: ${(err as Error).message}`);
        await this.reservation.requeueSettlementBatch?.(batch);
        throw err;
      }

      if (batch.length < MAX_BATCH_SIZE) break;
    }

    return totalSettled;
  }

  private async persistBatch(batch: QueuedWithdrawalItem[]): Promise<void> {
    // Khử trùng lặp ngay trong cùng 1 batch theo id và (accountId, idempotencyKey)
    const seenIds = new Set<string>();
    const seenIdem = new Set<string>();
    const dedupedBatch: QueuedWithdrawalItem[] = [];
    for (const item of batch) {
      if (seenIds.has(item.id)) continue;
      const idemComposite = item.idempotencyKey
        ? `${item.accountId}:${item.idempotencyKey}`
        : null;
      if (idemComposite && seenIdem.has(idemComposite)) continue;
      seenIds.add(item.id);
      if (idemComposite) seenIdem.add(idemComposite);
      dedupedBatch.push(item);
    }

    if (dedupedBatch.length === 0) return;

    // Sắp xếp accountId tăng dần để khóa hàng nhất quán, tránh deadlock với luồng Postgres fallback
    const allAccountIds = Array.from(
      new Set(dedupedBatch.map((item) => item.accountId)),
    ).sort();

    const outboxEvent = await this.prisma.$transaction(async (tx) => {
      // Khóa dòng tài khoản theo thứ tự tăng dần trước khi kiểm tra giao dịch đã tồn tại
      // để tuần tự hóa tuyệt đối với luồng fallback SELECT FOR UPDATE đang chạy song song
      if (allAccountIds.length > 0 && typeof tx.$queryRaw === "function") {
        await tx.$queryRaw(
          Prisma.sql`
            SELECT id
            FROM bank_accounts
            WHERE id IN (${Prisma.join(allAccountIds)})
            ORDER BY id ASC
            FOR UPDATE
          `,
        );
      }

      // Lọc bỏ các giao dịch đã được ghi xuống Postgres trước đó (ví dụ trong tình huống
      // Redis tắt đúng khoảnh khắc trả TCP reply -> fallback Postgres đã ghi cùng idempotencyKey)
      // để tuyệt đối KHÔNG trừ tiền 2 lần khi Redis khởi động lại và nạp lại queue từ dump.rdb!
      let itemsToPersist = dedupedBatch;
      if (typeof tx.financialTransaction?.findMany === "function") {
        const batchIds = dedupedBatch.map((item) => item.id);
        const idemFilters = dedupedBatch
          .filter((item) => Boolean(item.idempotencyKey))
          .map((item) => ({
            accountId: item.accountId,
            idempotencyKey: item.idempotencyKey!,
          }));

        const orConditions: Prisma.FinancialTransactionWhereInput[] = [
          { id: { in: batchIds } },
          ...idemFilters,
        ];

        const existingRows = await tx.financialTransaction.findMany({
          where: { OR: orConditions },
          select: { id: true, accountId: true, idempotencyKey: true },
        });

        if (existingRows.length > 0) {
          const existingIds = new Set(existingRows.map((r) => r.id));
          const existingIdem = new Set(
            existingRows
              .filter((r) => r.idempotencyKey !== null)
              .map((r) => `${r.accountId}:${r.idempotencyKey}`),
          );

          itemsToPersist = dedupedBatch.filter((item) => {
            if (existingIds.has(item.id)) return false;
            if (
              item.idempotencyKey &&
              existingIdem.has(`${item.accountId}:${item.idempotencyKey}`)
            ) {
              return false;
            }
            return true;
          });
        }
      }

      if (itemsToPersist.length === 0) {
        return null;
      }

      // Gom tổng tiền cần trừ CHỈ từ các giao dịch thực sự chưa ghi xuống Postgres
      const debitByAccount = new Map<string, bigint>();
      for (const item of itemsToPersist) {
        const prev = debitByAccount.get(item.accountId) ?? 0n;
        debitByAccount.set(item.accountId, prev + BigInt(item.amount));
      }

      const sortedAccountIds = Array.from(debitByAccount.keys()).sort();
      const touchedAccounts: AccountIdentityPayload[] = [];

      for (const accountId of sortedAccountIds) {
        const totalDebit = debitByAccount.get(accountId)!.toString();
        const updated = await tx.bankAccount.update({
          where: { id: accountId },
          data: {
            currentBalance: {
              decrement: totalDebit,
            },
          },
          select: {
            id: true,
            userId: true,
            accountNumber: true,
          },
        });

        touchedAccounts.push({
          accountId: updated.id,
          userId: updated.userId,
          accountNumber: updated.accountNumber,
        });
      }

      // Chèn toàn bộ bảng sao kê của các giao dịch mới trong 1 câu SQL duy nhất
      await tx.financialTransaction.createMany({
        data: itemsToPersist.map((item) => ({
          id: item.id,
          accountId: item.accountId,
          transferId: null,
          transactionType: "DEBIT",
          referenceType: "CASH_WITHDRAWAL",
          amount: item.amount,
          balanceAfter: item.balanceAfter,
          status: "COMPLETED",
          description: item.description,
          idempotencyKey: item.idempotencyKey,
          createdAt: new Date(item.createdAt),
        })),
        skipDuplicates: true,
      });

      if (touchedAccounts.length === 0) return null;

      return OutboxService.recordInTransaction<AccountBalanceChangedEventPayload>(tx, {
        aggregateType: "BankAccount",
        aggregateId: touchedAccounts[0].accountId,
        eventType: ACCOUNT_EVENTS.BALANCE_CHANGED,
        payload: { accounts: touchedAccounts },
      });
    });

    if (outboxEvent && this.outbox) {
      await this.outbox.dispatchCommitted([outboxEvent]);
    }
  }
}
