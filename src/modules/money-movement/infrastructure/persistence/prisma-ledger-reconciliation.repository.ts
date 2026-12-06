import { Injectable } from "@nestjs/common";
import { PrismaService } from "@src/infrastructure/prisma/prisma.service";
import type {
  AccountReconciliationSnapshot,
  LedgerReconciliationDataPort,
  LedgerTransactionRow,
  ReconciliationScope,
  TransferReconciliationRow,
} from "../../application/ports/ledger-reconciliation.port";

@Injectable()
export class PrismaLedgerReconciliationRepository
  implements LedgerReconciliationDataPort
{
  constructor(private readonly prisma: PrismaService) {}

  async loadAccounts(
    scope?: ReconciliationScope,
  ): Promise<AccountReconciliationSnapshot[]> {
    const accountIds = scope?.accountIds?.filter(Boolean);
    const rows = await this.prisma.bankAccount.findMany({
      where: accountIds?.length ? { id: { in: [...accountIds] } } : undefined,
      select: {
        id: true,
        accountNumber: true,
        currentBalance: true,
        status: true,
      },
      orderBy: { id: "asc" },
    });

    return rows.map((row) => ({
      id: row.id,
      accountNumber: row.accountNumber,
      currentBalance: row.currentBalance.toString(),
      status: row.status as AccountReconciliationSnapshot["status"],
    }));
  }

  async loadTransactions(
    scope?: ReconciliationScope,
  ): Promise<LedgerTransactionRow[]> {
    const accountIds = scope?.accountIds?.filter(Boolean);
    const rows = await this.prisma.financialTransaction.findMany({
      where: accountIds?.length
        ? { accountId: { in: [...accountIds] } }
        : undefined,
      select: {
        id: true,
        accountId: true,
        transferId: true,
        transactionType: true,
        referenceType: true,
        amount: true,
        balanceAfter: true,
        idempotencyKey: true,
        createdAt: true,
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });

    return rows.map((row) => ({
      id: row.id,
      accountId: row.accountId,
      transferId: row.transferId ?? null,
      transactionType:
        row.transactionType as LedgerTransactionRow["transactionType"],
      referenceType: row.referenceType as LedgerTransactionRow["referenceType"],
      amount: row.amount.toString(),
      balanceAfter: row.balanceAfter.toString(),
      idempotencyKey: row.idempotencyKey ?? null,
      createdAt: row.createdAt,
    }));
  }

  async loadTransfers(
    scope?: ReconciliationScope,
  ): Promise<TransferReconciliationRow[]> {
    const accountIds = scope?.accountIds?.filter(Boolean);
    const rows = await this.prisma.transfer.findMany({
      where: accountIds?.length
        ? {
            OR: [
              { sourceAccountId: { in: [...accountIds] } },
              { destinationAccountId: { in: [...accountIds] } },
            ],
          }
        : undefined,
      select: {
        id: true,
        sourceAccountId: true,
        destinationAccountId: true,
        amount: true,
        idempotencyKey: true,
        status: true,
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });

    return rows.map((row) => ({
      id: row.id,
      sourceAccountId: row.sourceAccountId,
      destinationAccountId: row.destinationAccountId,
      amount: row.amount.toString(),
      idempotencyKey: row.idempotencyKey,
      status: row.status,
    }));
  }
}
