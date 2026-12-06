export const LEDGER_RECONCILIATION_DATA = Symbol("LEDGER_RECONCILIATION_DATA");

export interface AccountReconciliationSnapshot {
  id: string;
  accountNumber: string;
  currentBalance: string;
  status: "ACTIVE" | "FROZEN" | "CLOSED";
}

export interface LedgerTransactionRow {
  id: string;
  accountId: string;
  transferId: string | null;
  transactionType: "CREDIT" | "DEBIT";
  referenceType:
    | "OPENING_DEPOSIT"
    | "CASH_DEPOSIT"
    | "CASH_WITHDRAWAL"
    | "TRANSFER_IN"
    | "TRANSFER_OUT";
  amount: string;
  balanceAfter: string;
  idempotencyKey: string | null;
  createdAt: Date;
}

export interface TransferReconciliationRow {
  id: string;
  sourceAccountId: string;
  destinationAccountId: string;
  amount: string;
  idempotencyKey: string;
  status: string;
}

export interface ReconciliationScope {
  accountIds?: readonly string[];
}

export interface BalanceDiscrepancy {
  accountId: string;
  accountNumber: string;
  recordedBalance: string;
  ledgerBalance: string;
  discrepancy: string;
}

export interface TransferDoubleEntryViolation {
  transferId: string;
  reason: string;
  expectedAmount: string;
  debitCount: number;
  creditCount: number;
}

export interface InvalidTransactionRow {
  transactionId: string;
  accountId: string;
  reason: string;
}

export interface DuplicateIdempotencyViolation {
  table: "transfers" | "financial_transactions";
  scopeId: string;
  idempotencyKey: string;
  count: number;
}

export interface LedgerReconciliationTotals {
  totalRecordedBalance: string;
  totalLedgerBalance: string;
  totalOpeningDeposits: string;
  totalCashDeposits: string;
  totalCashWithdrawals: string;
  totalTransferOut: string;
  totalTransferIn: string;
  expectedConservationBalance: string;
  conservationDelta: string;
}

export interface LedgerReconciliationReport {
  ok: boolean;
  checkedAccounts: number;
  checkedTransactions: number;
  checkedTransfers: number;
  totals: LedgerReconciliationTotals;
  negativeBalanceAccounts: AccountReconciliationSnapshot[];
  balanceDiscrepancies: BalanceDiscrepancy[];
  transferViolations: TransferDoubleEntryViolation[];
  orphanTransferTransactionIds: string[];
  invalidTransactionRows: InvalidTransactionRow[];
  duplicateIdempotencyKeys: DuplicateIdempotencyViolation[];
}

export interface LedgerReconciliationDataPort {
  loadAccounts(scope?: ReconciliationScope): Promise<AccountReconciliationSnapshot[]>;
  loadTransactions(scope?: ReconciliationScope): Promise<LedgerTransactionRow[]>;
  loadTransfers(scope?: ReconciliationScope): Promise<TransferReconciliationRow[]>;
}
