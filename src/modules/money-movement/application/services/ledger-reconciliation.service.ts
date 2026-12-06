import type {
  AccountReconciliationSnapshot,
  BalanceDiscrepancy,
  DuplicateIdempotencyViolation,
  InvalidTransactionRow,
  LedgerReconciliationDataPort,
  LedgerReconciliationReport,
  LedgerTransactionRow,
  ReconciliationScope,
  TransferDoubleEntryViolation,
} from "../ports/ledger-reconciliation.port";

function toBigInt(value: string): bigint {
  return BigInt(value);
}

/**
 * LedgerReconciliationService (TSK-05):
 * Kiểm toán & đối soát toàn bộ tính bất biến tài chính (Banking Ledger Invariants):
 *  1) Không tồn tại tài khoản số dư âm (`currentBalance >= 0`).
 *  2) Số dư từng tài khoản khớp tuyệt đối với tổng bút toán `SUM(CREDIT) - SUM(DEBIT)`.
 *  3) Mỗi giao dịch chuyển khoản (`transfers`) có đúng 1 bút toán `DEBIT / TRANSFER_OUT` ở nguồn
 *     và 1 bút toán `CREDIT / TRANSFER_IN` ở đích với cùng số tiền (không có bút toán mồ côi).
 *  4) Mọi bút toán đều có `amount > 0` và `balanceAfter >= 0`.
 *  5) Không trùng lặp `idempotencyKey` trong `transfers` hay `financial_transactions`.
 *  6) Bảo toàn dòng tiền toàn hệ thống (`Balance_End = Opening + Deposits - Withdrawals` khi khép kín).
 */
export class LedgerReconciliationService {
  constructor(private readonly dataPort: LedgerReconciliationDataPort) {}

  async reconcile(scope?: ReconciliationScope): Promise<LedgerReconciliationReport> {
    const [accounts, transactions, transfers] = await Promise.all([
      this.dataPort.loadAccounts(scope),
      this.dataPort.loadTransactions(scope),
      this.dataPort.loadTransfers(scope),
    ]);

    const accountIdSet =
      scope?.accountIds && scope.accountIds.length > 0
        ? new Set(scope.accountIds)
        : null;

    const negativeBalanceAccounts: AccountReconciliationSnapshot[] = [];
    const balanceDiscrepancies: BalanceDiscrepancy[] = [];
    const transferViolations: TransferDoubleEntryViolation[] = [];
    const orphanTransferTransactionIds: string[] = [];
    const invalidTransactionRows: InvalidTransactionRow[] = [];
    const duplicateIdempotencyKeys: DuplicateIdempotencyViolation[] = [];

    const ledgerByAccount = new Map<string, bigint>();
    const transfersById = new Map(transfers.map((tr) => [tr.id, tr]));
    const legsByTransfer = new Map<string, LedgerTransactionRow[]>();

    let totalOpeningDeposits = 0n;
    let totalCashDeposits = 0n;
    let totalCashWithdrawals = 0n;
    let totalTransferOut = 0n;
    let totalTransferIn = 0n;

    const txIdemCounts = new Map<string, { scopeId: string; key: string; count: number }>();

    for (const tx of transactions) {
      const amount = toBigInt(tx.amount);
      const balanceAfter = toBigInt(tx.balanceAfter);

      if (amount <= 0n) {
        invalidTransactionRows.push({
          transactionId: tx.id,
          accountId: tx.accountId,
          reason: `non_positive_amount:${tx.amount}`,
        });
      }
      if (balanceAfter < 0n) {
        invalidTransactionRows.push({
          transactionId: tx.id,
          accountId: tx.accountId,
          reason: `negative_balance_after:${tx.balanceAfter}`,
        });
      }

      const prev = ledgerByAccount.get(tx.accountId) ?? 0n;
      ledgerByAccount.set(
        tx.accountId,
        tx.transactionType === "CREDIT" ? prev + amount : prev - amount,
      );

      switch (tx.referenceType) {
        case "OPENING_DEPOSIT":
          totalOpeningDeposits += amount;
          break;
        case "CASH_DEPOSIT":
          totalCashDeposits += amount;
          break;
        case "CASH_WITHDRAWAL":
          totalCashWithdrawals += amount;
          break;
        case "TRANSFER_OUT":
          totalTransferOut += amount;
          break;
        case "TRANSFER_IN":
          totalTransferIn += amount;
          break;
      }

      const isTransferLeg =
        tx.referenceType === "TRANSFER_OUT" ||
        tx.referenceType === "TRANSFER_IN" ||
        tx.transferId !== null;

      if (isTransferLeg) {
        if (!tx.transferId || !transfersById.has(tx.transferId)) {
          orphanTransferTransactionIds.push(tx.id);
        } else {
          const list = legsByTransfer.get(tx.transferId) ?? [];
          list.push(tx);
          legsByTransfer.set(tx.transferId, list);
        }
      }

      if (tx.idempotencyKey !== null && tx.idempotencyKey !== "") {
        const composite = `${tx.accountId}\u0000${tx.idempotencyKey}`;
        const entry = txIdemCounts.get(composite);
        if (entry) {
          entry.count += 1;
        } else {
          txIdemCounts.set(composite, {
            scopeId: tx.accountId,
            key: tx.idempotencyKey,
            count: 1,
          });
        }
      }
    }

    for (const item of txIdemCounts.values()) {
      if (item.count > 1) {
        duplicateIdempotencyKeys.push({
          table: "financial_transactions",
          scopeId: item.scopeId,
          idempotencyKey: item.key,
          count: item.count,
        });
      }
    }

    let totalRecordedBalance = 0n;
    let totalLedgerBalance = 0n;

    for (const acc of accounts) {
      const recordedBalance = toBigInt(acc.currentBalance);
      const ledgerBalance = ledgerByAccount.get(acc.id) ?? 0n;

      totalRecordedBalance += recordedBalance;
      totalLedgerBalance += ledgerBalance;

      if (recordedBalance < 0n) {
        negativeBalanceAccounts.push(acc);
      }

      if (recordedBalance !== ledgerBalance) {
        balanceDiscrepancies.push({
          accountId: acc.id,
          accountNumber: acc.accountNumber,
          recordedBalance: recordedBalance.toString(),
          ledgerBalance: ledgerBalance.toString(),
          discrepancy: (recordedBalance - ledgerBalance).toString(),
        });
      }
    }

    const transferIdemCounts = new Map<
      string,
      { scopeId: string; key: string; count: number }
    >();
    let allTransfersClosed = true;

    for (const tr of transfers) {
      const composite = `${tr.sourceAccountId}\u0000${tr.idempotencyKey}`;
      const idemEntry = transferIdemCounts.get(composite);
      if (idemEntry) {
        idemEntry.count += 1;
      } else {
        transferIdemCounts.set(composite, {
          scopeId: tr.sourceAccountId,
          key: tr.idempotencyKey,
          count: 1,
        });
      }

      const sourceInScope = !accountIdSet || accountIdSet.has(tr.sourceAccountId);
      const destInScope =
        !accountIdSet || accountIdSet.has(tr.destinationAccountId);
      if (!sourceInScope || !destInScope) {
        allTransfersClosed = false;
      }

      const expectedAmount = toBigInt(tr.amount);
      const legs = legsByTransfer.get(tr.id) ?? [];
      const debitLegs = legs.filter(
        (l) => l.transactionType === "DEBIT" && l.referenceType === "TRANSFER_OUT",
      );
      const creditLegs = legs.filter(
        (l) => l.transactionType === "CREDIT" && l.referenceType === "TRANSFER_IN",
      );

      const expectedDebits = sourceInScope ? 1 : 0;
      const expectedCredits = destInScope ? 1 : 0;
      const reasons: string[] = [];

      if (debitLegs.length !== expectedDebits || creditLegs.length !== expectedCredits) {
        reasons.push(
          `unexpected_leg_count(debit=${debitLegs.length}/${expectedDebits},credit=${creditLegs.length}/${expectedCredits})`,
        );
      }
      if (legs.length !== expectedDebits + expectedCredits) {
        reasons.push(`unexpected_total_legs(${legs.length})`);
      }

      for (const leg of debitLegs) {
        if (leg.accountId !== tr.sourceAccountId) {
          reasons.push(`debit_wrong_account(${leg.accountId})`);
        }
        if (toBigInt(leg.amount) !== expectedAmount) {
          reasons.push(`debit_amount_mismatch(${leg.amount}!=${tr.amount})`);
        }
      }

      for (const leg of creditLegs) {
        if (leg.accountId !== tr.destinationAccountId) {
          reasons.push(`credit_wrong_account(${leg.accountId})`);
        }
        if (toBigInt(leg.amount) !== expectedAmount) {
          reasons.push(`credit_amount_mismatch(${leg.amount}!=${tr.amount})`);
        }
      }

      if (reasons.length > 0) {
        transferViolations.push({
          transferId: tr.id,
          reason: reasons.join("; "),
          expectedAmount: tr.amount,
          debitCount: debitLegs.length,
          creditCount: creditLegs.length,
        });
      }
    }

    for (const item of transferIdemCounts.values()) {
      if (item.count > 1) {
        duplicateIdempotencyKeys.push({
          table: "transfers",
          scopeId: item.scopeId,
          idempotencyKey: item.key,
          count: item.count,
        });
      }
    }

    const expectedConservationBalance =
      totalOpeningDeposits +
      totalCashDeposits -
      totalCashWithdrawals +
      (totalTransferIn - totalTransferOut);
    const conservationDelta = totalRecordedBalance - expectedConservationBalance;

    const ok =
      negativeBalanceAccounts.length === 0 &&
      balanceDiscrepancies.length === 0 &&
      transferViolations.length === 0 &&
      orphanTransferTransactionIds.length === 0 &&
      invalidTransactionRows.length === 0 &&
      duplicateIdempotencyKeys.length === 0 &&
      conservationDelta === 0n &&
      totalRecordedBalance === totalLedgerBalance &&
      (!allTransfersClosed || totalTransferOut === totalTransferIn);

    return {
      ok,
      checkedAccounts: accounts.length,
      checkedTransactions: transactions.length,
      checkedTransfers: transfers.length,
      totals: {
        totalRecordedBalance: totalRecordedBalance.toString(),
        totalLedgerBalance: totalLedgerBalance.toString(),
        totalOpeningDeposits: totalOpeningDeposits.toString(),
        totalCashDeposits: totalCashDeposits.toString(),
        totalCashWithdrawals: totalCashWithdrawals.toString(),
        totalTransferOut: totalTransferOut.toString(),
        totalTransferIn: totalTransferIn.toString(),
        expectedConservationBalance: expectedConservationBalance.toString(),
        conservationDelta: conservationDelta.toString(),
      },
      negativeBalanceAccounts,
      balanceDiscrepancies,
      transferViolations,
      orphanTransferTransactionIds,
      invalidTransactionRows,
      duplicateIdempotencyKeys,
    };
  }
}
