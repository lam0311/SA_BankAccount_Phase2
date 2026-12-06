import { describe, expect, it, jest } from '@jest/globals';
import { LedgerReconciliationService } from '@src/modules/money-movement/application/services/ledger-reconciliation.service';
import type {
  AccountReconciliationSnapshot,
  LedgerReconciliationDataPort,
  LedgerTransactionRow,
  TransferReconciliationRow,
} from '@src/modules/money-movement/application/ports/ledger-reconciliation.port';
import type { RiskControlPort } from '@src/modules/money-movement/application/ports/risk-control.port';
import type { TransferIdempotencyPort } from '@src/modules/money-movement/application/ports/transfer-idempotency.port';
import type { UnitOfWorkPort } from '@src/modules/money-movement/application/ports/unit-of-work.port';
import { TransferMoneyUseCase } from '@src/modules/money-movement/application/use-cases/transfer-money.use-case';
import { FakeUnitOfWork } from '../../helpers/fakes/fake-unit-of-work';

function makeDataPort(dataset: {
  accounts: AccountReconciliationSnapshot[];
  transactions: LedgerTransactionRow[];
  transfers: TransferReconciliationRow[];
}): LedgerReconciliationDataPort {
  return {
    loadAccounts: jest.fn(async () => dataset.accounts),
    loadTransactions: jest.fn(async () => dataset.transactions),
    loadTransfers: jest.fn(async () => dataset.transfers),
  };
}

describe('LedgerReconciliationService & Rollback Safety (TSK-05)', () => {
  it('1. Sổ cái hợp lệ nhiều tài khoản (nạp mở TK, nạp tiền, rút tiền, chuyển khoản 2 chiều A<->B) -> ok=true và conservationDelta=0', async () => {
    const accounts: AccountReconciliationSnapshot[] = [
      { id: 'acc-A', accountNumber: '100000000001', currentBalance: '1150000', status: 'ACTIVE' },
      { id: 'acc-B', accountNumber: '100000000002', currentBalance: '350000', status: 'ACTIVE' },
    ];
    const transfers: TransferReconciliationRow[] = [
      {
        id: 'tr-1',
        sourceAccountId: 'acc-A',
        destinationAccountId: 'acc-B',
        amount: '300000',
        idempotencyKey: 'k-tr-1',
        status: 'COMPLETED',
      },
      {
        id: 'tr-2',
        sourceAccountId: 'acc-B',
        destinationAccountId: 'acc-A',
        amount: '50000',
        idempotencyKey: 'k-tr-2',
        status: 'COMPLETED',
      },
    ];
    const now = new Date('2026-12-06T00:00:00.000Z');
    const transactions: LedgerTransactionRow[] = [
      // Acc-A: +1,000,000 (open) + 500,000 (deposit) - 100,000 (withdraw) - 300,000 (tr-1) + 50,000 (tr-2) = 1,150,000
      { id: 'tx-1', accountId: 'acc-A', transferId: null, transactionType: 'CREDIT', referenceType: 'OPENING_DEPOSIT', amount: '1000000', balanceAfter: '1000000', idempotencyKey: null, createdAt: now },
      { id: 'tx-2', accountId: 'acc-A', transferId: null, transactionType: 'CREDIT', referenceType: 'CASH_DEPOSIT', amount: '500000', balanceAfter: '1500000', idempotencyKey: 'dep-1', createdAt: now },
      { id: 'tx-3', accountId: 'acc-A', transferId: null, transactionType: 'DEBIT', referenceType: 'CASH_WITHDRAWAL', amount: '100000', balanceAfter: '1400000', idempotencyKey: 'wd-1', createdAt: now },
      { id: 'tx-4', accountId: 'acc-A', transferId: 'tr-1', transactionType: 'DEBIT', referenceType: 'TRANSFER_OUT', amount: '300000', balanceAfter: '1100000', idempotencyKey: null, createdAt: now },
      // Acc-B: +100,000 (open) + 300,000 (tr-1) - 50,000 (tr-2) = 350,000
      { id: 'tx-5', accountId: 'acc-B', transferId: null, transactionType: 'CREDIT', referenceType: 'OPENING_DEPOSIT', amount: '100000', balanceAfter: '100000', idempotencyKey: null, createdAt: now },
      { id: 'tx-6', accountId: 'acc-B', transferId: 'tr-1', transactionType: 'CREDIT', referenceType: 'TRANSFER_IN', amount: '300000', balanceAfter: '400000', idempotencyKey: null, createdAt: now },
      { id: 'tx-7', accountId: 'acc-B', transferId: 'tr-2', transactionType: 'DEBIT', referenceType: 'TRANSFER_OUT', amount: '50000', balanceAfter: '350000', idempotencyKey: null, createdAt: now },
      { id: 'tx-8', accountId: 'acc-A', transferId: 'tr-2', transactionType: 'CREDIT', referenceType: 'TRANSFER_IN', amount: '50000', balanceAfter: '1150000', idempotencyKey: null, createdAt: now },
    ];

    const service = new LedgerReconciliationService(makeDataPort({ accounts, transactions, transfers }));
    const report = await service.reconcile();

    expect(report.ok).toBe(true);
    expect(report.checkedAccounts).toBe(2);
    expect(report.checkedTransactions).toBe(8);
    expect(report.checkedTransfers).toBe(2);
    expect(report.totals).toEqual({
      totalRecordedBalance: '1500000',
      totalLedgerBalance: '1500000',
      totalOpeningDeposits: '1100000',
      totalCashDeposits: '500000',
      totalCashWithdrawals: '100000',
      totalTransferOut: '350000',
      totalTransferIn: '350000',
      expectedConservationBalance: '1500000',
      conservationDelta: '0',
    });
    expect(report.negativeBalanceAccounts).toHaveLength(0);
    expect(report.balanceDiscrepancies).toHaveLength(0);
    expect(report.transferViolations).toHaveLength(0);
    expect(report.orphanTransferTransactionIds).toHaveLength(0);
    expect(report.invalidTransactionRows).toHaveLength(0);
    expect(report.duplicateIdempotencyKeys).toHaveLength(0);
  });

  it('2. Phát hiện tài khoản có số dư âm (Overdraft breach)', async () => {
    const accounts: AccountReconciliationSnapshot[] = [
      { id: 'acc-neg', accountNumber: '100000000099', currentBalance: '-10000', status: 'ACTIVE' },
    ];
    const now = new Date();
    const transactions: LedgerTransactionRow[] = [
      { id: 'tx-1', accountId: 'acc-neg', transferId: null, transactionType: 'DEBIT', referenceType: 'CASH_WITHDRAWAL', amount: '10000', balanceAfter: '-10000', idempotencyKey: 'wd-neg', createdAt: now },
    ];

    const service = new LedgerReconciliationService(makeDataPort({ accounts, transactions, transfers: [] }));
    const report = await service.reconcile();

    expect(report.ok).toBe(false);
    expect(report.negativeBalanceAccounts).toHaveLength(1);
    expect(report.negativeBalanceAccounts[0].id).toBe('acc-neg');
    expect(report.invalidTransactionRows).toHaveLength(1);
  });

  it('3. Phát hiện lệch số dư / tiền ảo khi currentBalance khác tổng bút toán sổ cái', async () => {
    const accounts: AccountReconciliationSnapshot[] = [
      { id: 'acc-A', accountNumber: '100000000001', currentBalance: '105000', status: 'ACTIVE' },
    ];
    const transactions: LedgerTransactionRow[] = [
      { id: 'tx-1', accountId: 'acc-A', transferId: null, transactionType: 'CREDIT', referenceType: 'CASH_DEPOSIT', amount: '100000', balanceAfter: '100000', idempotencyKey: 'dep-1', createdAt: new Date() },
    ];

    const service = new LedgerReconciliationService(makeDataPort({ accounts, transactions, transfers: [] }));
    const report = await service.reconcile();

    expect(report.ok).toBe(false);
    expect(report.balanceDiscrepancies).toEqual([
      {
        accountId: 'acc-A',
        accountNumber: '100000000001',
        recordedBalance: '105000',
        ledgerBalance: '100000',
        discrepancy: '5000',
      },
    ]);
    expect(report.totals.conservationDelta).toBe('5000');
  });

  it('4. Phát hiện chuyển khoản thiếu bút toán đối ứng (broken double-entry) và bút toán mồ côi', async () => {
    const accounts: AccountReconciliationSnapshot[] = [
      { id: 'acc-A', accountNumber: '100000000001', currentBalance: '400000', status: 'ACTIVE' },
      { id: 'acc-B', accountNumber: '100000000002', currentBalance: '0', status: 'ACTIVE' },
    ];
    const transfers: TransferReconciliationRow[] = [
      {
        id: 'tr-broken',
        sourceAccountId: 'acc-A',
        destinationAccountId: 'acc-B',
        amount: '100000',
        idempotencyKey: 'k-broken',
        status: 'COMPLETED',
      },
    ];
    const now = new Date();
    const transactions: LedgerTransactionRow[] = [
      { id: 'tx-open', accountId: 'acc-A', transferId: null, transactionType: 'CREDIT', referenceType: 'OPENING_DEPOSIT', amount: '500000', balanceAfter: '500000', idempotencyKey: null, createdAt: now },
      // Chỉ có DEBIT ở acc-A, bị mất CREDIT ở acc-B + 1 bút toán mồ côi tr-ghost
      { id: 'tx-out', accountId: 'acc-A', transferId: 'tr-broken', transactionType: 'DEBIT', referenceType: 'TRANSFER_OUT', amount: '100000', balanceAfter: '400000', idempotencyKey: null, createdAt: now },
      { id: 'tx-orphan', accountId: 'acc-B', transferId: 'tr-ghost', transactionType: 'CREDIT', referenceType: 'TRANSFER_IN', amount: '0', balanceAfter: '0', idempotencyKey: null, createdAt: now },
    ];

    const service = new LedgerReconciliationService(makeDataPort({ accounts, transactions, transfers }));
    const report = await service.reconcile();

    expect(report.ok).toBe(false);
    expect(report.transferViolations).toHaveLength(1);
    expect(report.transferViolations[0]).toMatchObject({
      transferId: 'tr-broken',
      debitCount: 1,
      creditCount: 0,
    });
    expect(report.orphanTransferTransactionIds).toEqual(['tx-orphan']);
    expect(report.invalidTransactionRows).toHaveLength(1);
  });

  it('5. Phát hiện dòng bút toán không hợp lệ (amount <= 0 hoặc balanceAfter < 0)', async () => {
    const accounts: AccountReconciliationSnapshot[] = [
      { id: 'acc-A', accountNumber: '100000000001', currentBalance: '0', status: 'ACTIVE' },
    ];
    const transactions: LedgerTransactionRow[] = [
      { id: 'tx-zero', accountId: 'acc-A', transferId: null, transactionType: 'CREDIT', referenceType: 'CASH_DEPOSIT', amount: '0', balanceAfter: '0', idempotencyKey: 'k1', createdAt: new Date() },
    ];

    const service = new LedgerReconciliationService(makeDataPort({ accounts, transactions, transfers: [] }));
    const report = await service.reconcile();

    expect(report.ok).toBe(false);
    expect(report.invalidTransactionRows).toEqual([
      { transactionId: 'tx-zero', accountId: 'acc-A', reason: 'non_positive_amount:0' },
    ]);
  });

  it('6. Phát hiện trùng lặp idempotencyKey trong transfers và financial_transactions', async () => {
    const accounts: AccountReconciliationSnapshot[] = [
      { id: 'acc-A', accountNumber: '100000000001', currentBalance: '100000', status: 'ACTIVE' },
      { id: 'acc-B', accountNumber: '100000000002', currentBalance: '200000', status: 'ACTIVE' },
    ];
    const now = new Date();
    const transfers: TransferReconciliationRow[] = [
      { id: 'tr-1', sourceAccountId: 'acc-A', destinationAccountId: 'acc-B', amount: '100000', idempotencyKey: 'dup-tr-key', status: 'COMPLETED' },
      { id: 'tr-2', sourceAccountId: 'acc-A', destinationAccountId: 'acc-B', amount: '100000', idempotencyKey: 'dup-tr-key', status: 'COMPLETED' },
    ];
    const transactions: LedgerTransactionRow[] = [
      { id: 'tx-o1', accountId: 'acc-A', transferId: null, transactionType: 'CREDIT', referenceType: 'OPENING_DEPOSIT', amount: '300000', balanceAfter: '300000', idempotencyKey: 'dup-tx-key', createdAt: now },
      { id: 'tx-o2', accountId: 'acc-A', transferId: null, transactionType: 'CREDIT', referenceType: 'CASH_DEPOSIT', amount: '0', balanceAfter: '300000', idempotencyKey: 'dup-tx-key', createdAt: now },
      { id: 'tx-1a', accountId: 'acc-A', transferId: 'tr-1', transactionType: 'DEBIT', referenceType: 'TRANSFER_OUT', amount: '100000', balanceAfter: '200000', idempotencyKey: null, createdAt: now },
      { id: 'tx-1b', accountId: 'acc-B', transferId: 'tr-1', transactionType: 'CREDIT', referenceType: 'TRANSFER_IN', amount: '100000', balanceAfter: '100000', idempotencyKey: null, createdAt: now },
      { id: 'tx-2a', accountId: 'acc-A', transferId: 'tr-2', transactionType: 'DEBIT', referenceType: 'TRANSFER_OUT', amount: '100000', balanceAfter: '100000', idempotencyKey: null, createdAt: now },
      { id: 'tx-2b', accountId: 'acc-B', transferId: 'tr-2', transactionType: 'CREDIT', referenceType: 'TRANSFER_IN', amount: '100000', balanceAfter: '200000', idempotencyKey: null, createdAt: now },
    ];

    const service = new LedgerReconciliationService(makeDataPort({ accounts, transactions, transfers }));
    const report = await service.reconcile();

    expect(report.ok).toBe(false);
    expect(report.duplicateIdempotencyKeys).toEqual(
      expect.arrayContaining([
        { table: 'financial_transactions', scopeId: 'acc-A', idempotencyKey: 'dup-tx-key', count: 2 },
        { table: 'transfers', scopeId: 'acc-A', idempotencyKey: 'dup-tr-key', count: 2 },
      ]),
    );
  });

  it('7. Rollback Safety: TransferMoneyUseCase gặp lỗi DB giữa chừng sẽ rollback toàn bộ, nhả khóa Redis & hoàn tác hạn mức Risk', async () => {
    const inner = new FakeUnitOfWork();
    inner.accountsDb.set('acc-A', {
      id: 'acc-A',
      userId: 'user-1',
      accountNumber: '100000000001',
      currentBalance: '500000',
      status: 'ACTIVE',
    });
    inner.accountsDb.set('acc-B', {
      id: 'acc-B',
      userId: 'user-2',
      accountNumber: '100000000002',
      currentBalance: '100000',
      status: 'ACTIVE',
    });

    const rollbackUow: UnitOfWorkPort = {
      execute: async (work) => {
        const snapAccounts = new Map(
          Array.from(inner.accountsDb.entries()).map(([k, v]) => [k, { ...v }]),
        );
        const snapTransfers = new Map(inner.transfersDb);
        const snapTx = new Map(inner.transactionsDb);
        try {
          return await inner.execute(async (ctx) => {
            const crashingCtx = {
              ...ctx,
              transfers: {
                ...ctx.transfers,
                create: async () => {
                  throw new Error('SIMULATED_MID_FLIGHT_DB_DISCONNECT');
                },
              },
            };
            return work(crashingCtx);
          });
        } catch (err) {
          inner.accountsDb = snapAccounts;
          inner.transfersDb = snapTransfers;
          inner.transactionsDb = snapTx;
          throw err;
        }
      },
    };

    const abortMock = jest.fn<TransferIdempotencyPort['abort']>(async () => undefined);
    const completeMock = jest.fn<TransferIdempotencyPort['complete']>(async () => undefined);
    const transferIdem: TransferIdempotencyPort = {
      begin: jest.fn<TransferIdempotencyPort['begin']>(async () => ({
        status: 'ACQUIRED' as const,
        lockToken: 'tok-rollback',
      })),
      complete: completeMock,
      abort: abortMock,
    };
    const releaseOutflowMock = jest.fn<RiskControlPort['releaseOutflow']>(async () => undefined);
    const riskControl: RiskControlPort = {
      checkAndConsumeOutflow: jest.fn<RiskControlPort['checkAndConsumeOutflow']>(async () => ({
        status: 'OK' as const,
        memberId: 'risk-m-1',
        dailySpent: '200000',
      })),
      releaseOutflow: releaseOutflowMock,
    };

    const uc = new TransferMoneyUseCase(
      rollbackUow,
      undefined,
      undefined,
      riskControl,
      transferIdem,
    );

    await expect(
      uc.execute({
        sourceAccountId: 'acc-A',
        destinationAccountNumber: '100000000002',
        initiatedByUserId: 'user-1',
        amount: '200000',
        idempotencyKey: 'rollback-test-key-0001',
      }),
    ).rejects.toThrow('SIMULATED_MID_FLIGHT_DB_DISCONNECT');

    expect(inner.accountsDb.get('acc-A')?.currentBalance).toBe('500000');
    expect(inner.accountsDb.get('acc-B')?.currentBalance).toBe('100000');
    expect(inner.transfersDb.size).toBe(0);
    expect(inner.transactionsDb.size).toBe(0);
    expect(abortMock).toHaveBeenCalledWith('acc-A', 'rollback-test-key-0001', 'tok-rollback');
    expect(releaseOutflowMock).toHaveBeenCalledWith('acc-A', '200000', 'risk-m-1');
    expect(completeMock).not.toHaveBeenCalled();
  });
});
