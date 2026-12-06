import { describe, beforeEach, it, expect, jest } from '@jest/globals';
import { FakeUnitOfWork } from '../../helpers/fakes/fake-unit-of-work';
import { TransferMoneyUseCase } from '@src/modules/money-movement/application/use-cases/transfer-money.use-case';
import type {
  BalanceReservationPort,
  WithdrawSettlementPort,
} from '@src/modules/money-movement/application/ports/balance-reservation.port';
import type {
  AccountNumberResolverPort,
  BeginTransferIdempotencyInput,
  CompleteTransferIdempotencyInput,
  TransferIdempotencyPort,
} from '@src/modules/money-movement/application/ports/transfer-idempotency.port';
import type {
  CommitAtomicTransferInput,
  MoneyMovementTransactionContext,
  TransferRecord,
  UnitOfWorkPort,
} from '@src/modules/money-movement/application/ports/unit-of-work.port';
import {
  InsufficientFundsError,
  AccountNotFoundError,
  AccountClosedError,
  IdempotencyKeyReusedError,
  SameSourceDestinationError,
  TransferInProgressError,
} from '@src/modules/money-movement/domain/errors';

describe('TransferMoneyUseCase (Unit Tests)', () => {
  let fakeUnitOfWork: FakeUnitOfWork;
  let useCase: TransferMoneyUseCase;

  beforeEach(() => {
    fakeUnitOfWork = new FakeUnitOfWork();
    useCase = new TransferMoneyUseCase(fakeUnitOfWork);

    fakeUnitOfWork.accountsDb.set('ACCOUNT_A', {
      id: 'ACCOUNT_A',
      userId: 'User_1',
      accountNumber: 'ACC_NUM_A',
      currentBalance: '50000',
      status: 'ACTIVE',
    });

    fakeUnitOfWork.accountsDb.set('ACCOUNT_B', {
      id: 'ACCOUNT_B',
      userId: 'User_2',
      accountNumber: 'ACC_NUM_B',
      currentBalance: '0',
      status: 'ACTIVE',
    });
  });

  it('should reject when balance is insufficient (InsufficientFundsError)', async () => {
    const request = {
      sourceAccountId: 'ACCOUNT_A',
      destinationAccountNumber: 'ACC_NUM_B',
      amount: '100000',
      idempotencyKey: 'idem-key-123',
      initiatedByUserId: 'User_1',
    };

    await expect(useCase.execute(request)).rejects.toThrow(InsufficientFundsError);
  });

  it('should reject when initiatedByUserId does not own source account (AccountNotFoundError)', async () => {
    const request = {
      sourceAccountId: 'ACCOUNT_A',
      destinationAccountNumber: 'ACC_NUM_B',
      amount: '10000',
      idempotencyKey: 'idem-key-456',
      initiatedByUserId: 'Wrong_Attacker_User',
    };

    await expect(useCase.execute(request)).rejects.toThrow(AccountNotFoundError);
  });

  it('should successfully transfer and handle idempotency replay', async () => {
    const request = {
      sourceAccountId: 'ACCOUNT_A',
      destinationAccountNumber: 'ACC_NUM_B',
      amount: '20000',
      idempotencyKey: 'idem-key-unique',
      initiatedByUserId: 'User_1',
    };

    const result1 = await useCase.execute(request);
    expect(result1.isReplay).toBe(false);
    expect(result1.transfer.amount).toBe('20000');
    expect(fakeUnitOfWork.accountsDb.get('ACCOUNT_A')?.currentBalance).toBe('30000');
    expect(fakeUnitOfWork.accountsDb.get('ACCOUNT_B')?.currentBalance).toBe('20000');

    const result2 = await useCase.execute(request);
    expect(result2.isReplay).toBe(true);
    expect(result2.transfer.id).toBe(result1.transfer.id);
    expect(fakeUnitOfWork.accountsDb.get('ACCOUNT_A')?.currentBalance).toBe('30000');
  });

  const request = {
    sourceAccountId: 'ACCOUNT_A',
    destinationAccountNumber: 'ACC_NUM_B',
    amount: '50000',
    idempotencyKey: 'closed-account-replay',
    initiatedByUserId: 'User_1',
  };

  it('returns 404 for a closed destination without changing balances or history', async () => {
    fakeUnitOfWork.accountsDb.get('ACCOUNT_B')!.status = 'CLOSED';

    await expect(useCase.execute(request)).rejects.toMatchObject({
      errorCode: 'ACCOUNT_NOT_FOUND',
      httpStatus: 404,
    });
    expect(fakeUnitOfWork.accountsDb.get('ACCOUNT_A')!.currentBalance).toBe('50000');
    expect(fakeUnitOfWork.accountsDb.get('ACCOUNT_B')!.currentBalance).toBe('0');
    expect(fakeUnitOfWork.transfersDb.size).toBe(0);
    expect(fakeUnitOfWork.transactionsDb.size).toBe(0);
  });

  it('replays a completed transfer after the source closes without writing again', async () => {
    const original = await useCase.execute(request);
    fakeUnitOfWork.accountsDb.get('ACCOUNT_A')!.status = 'CLOSED';

    await expect(useCase.execute(request)).resolves.toEqual({
      transfer: original.transfer,
      isReplay: true,
    });
    expect(fakeUnitOfWork.accountsDb.get('ACCOUNT_A')!.currentBalance).toBe('0');
    expect(fakeUnitOfWork.accountsDb.get('ACCOUNT_B')!.currentBalance).toBe('50000');
    expect(fakeUnitOfWork.transfersDb.size).toBe(1);
    expect(fakeUnitOfWork.transactionsDb.size).toBe(2);
  });

  it('still rejects a new key when the source is closed', async () => {
    await useCase.execute(request);
    fakeUnitOfWork.accountsDb.get('ACCOUNT_A')!.status = 'CLOSED';

    await expect(useCase.execute({
      ...request, idempotencyKey: 'new-key',
    })).rejects.toThrow(AccountClosedError);
    expect(fakeUnitOfWork.transfersDb.size).toBe(1);
    expect(fakeUnitOfWork.transactionsDb.size).toBe(2);
  });

  it('does not expose a previous transfer to someone who does not own the source', async () => {
    await useCase.execute(request);
    fakeUnitOfWork.accountsDb.get('ACCOUNT_A')!.status = 'CLOSED';

    await expect(useCase.execute({
      ...request, initiatedByUserId: 'Wrong_Attacker_User',
    })).rejects.toMatchObject({
      errorCode: 'ACCOUNT_NOT_FOUND',
      httpStatus: 404,
    });
    expect(fakeUnitOfWork.transfersDb.size).toBe(1);
    expect(fakeUnitOfWork.transactionsDb.size).toBe(2);
  });

  describe('TSK-04 Optimizations & Redis Transfer Idempotency', () => {
    it('replay 10 lần qua TransferIdempotencyPort: không mở DB transaction, chỉ trừ tiền đúng 1 lần', async () => {
      const store = new Map<string, { userId: string; payloadHash: string; transfer: any }>();
      const uowSpy = jest.spyOn(fakeUnitOfWork, 'execute');

      const transferIdem: TransferIdempotencyPort = {
        begin: jest.fn(async (input: BeginTransferIdempotencyInput) => {
          const hit = store.get(`${input.sourceAccountId}:${input.idempotencyKey}`);
          if (!hit) return { status: 'ACQUIRED' as const, lockToken: 'tok-1' };
          if (hit.userId !== input.initiatedByUserId) return { status: 'FORBIDDEN_OWNER' as const };
          if (hit.payloadHash !== input.payloadHash) return { status: 'PAYLOAD_MISMATCH' as const };
          return { status: 'REPLAY' as const, transfer: hit.transfer };
        }),
        complete: jest.fn(async (input: CompleteTransferIdempotencyInput) => {
          store.set(`${input.sourceAccountId}:${input.idempotencyKey}`, {
            userId: input.initiatedByUserId,
            payloadHash: input.payloadHash,
            transfer: input.transfer,
          });
        }),
        abort: jest.fn(async () => undefined),
      };

      const optimizedUseCase = new TransferMoneyUseCase(
        fakeUnitOfWork,
        undefined,
        undefined,
        undefined,
        transferIdem,
      );

      const cmd = {
        sourceAccountId: 'ACCOUNT_A',
        destinationAccountNumber: 'ACC_NUM_B',
        amount: '10000',
        idempotencyKey: 'tsk04-replay-10x-0001',
        initiatedByUserId: 'User_1',
      };

      const first = await optimizedUseCase.execute(cmd);
      expect(first.isReplay).toBe(false);
      expect(uowSpy).toHaveBeenCalledTimes(1);

      for (let i = 0; i < 9; i++) {
        const replay = await optimizedUseCase.execute(cmd);
        expect(replay.isReplay).toBe(true);
        expect(replay.transfer.id).toBe(first.transfer.id);
      }

      // 9 lần replay sau hoàn toàn KHÔNG gọi unitOfWork.execute()
      expect(uowSpy).toHaveBeenCalledTimes(1);
      expect(fakeUnitOfWork.accountsDb.get('ACCOUNT_A')?.currentBalance).toBe('40000');
      expect(fakeUnitOfWork.accountsDb.get('ACCOUNT_B')?.currentBalance).toBe('10000');
    });

    it('xử lý PAYLOAD_MISMATCH (409), FORBIDDEN_OWNER (404), IN_PROGRESS (409) và gọi abort() khi DB lỗi', async () => {
      const abortMock = jest.fn<TransferIdempotencyPort['abort']>().mockResolvedValue(undefined);
      const transferIdem: jest.Mocked<TransferIdempotencyPort> = {
        begin: jest.fn<TransferIdempotencyPort['begin']>(),
        complete: jest.fn<TransferIdempotencyPort['complete']>().mockResolvedValue(undefined),
        abort: abortMock,
      };

      const optimizedUseCase = new TransferMoneyUseCase(
        fakeUnitOfWork,
        undefined,
        undefined,
        undefined,
        transferIdem,
      );

      transferIdem.begin.mockResolvedValueOnce({ status: 'PAYLOAD_MISMATCH' });
      await expect(
        optimizedUseCase.execute({
          sourceAccountId: 'ACCOUNT_A',
          destinationAccountNumber: 'ACC_NUM_B',
          amount: '10000',
          idempotencyKey: 'k-mismatch-0000001',
          initiatedByUserId: 'User_1',
        }),
      ).rejects.toThrow(IdempotencyKeyReusedError);

      transferIdem.begin.mockResolvedValueOnce({ status: 'FORBIDDEN_OWNER' });
      await expect(
        optimizedUseCase.execute({
          sourceAccountId: 'ACCOUNT_A',
          destinationAccountNumber: 'ACC_NUM_B',
          amount: '10000',
          idempotencyKey: 'k-idor-00000000001',
          initiatedByUserId: 'Attacker',
        }),
      ).rejects.toThrow(AccountNotFoundError);

      transferIdem.begin.mockResolvedValueOnce({ status: 'IN_PROGRESS' });
      await expect(
        optimizedUseCase.execute({
          sourceAccountId: 'ACCOUNT_A',
          destinationAccountNumber: 'ACC_NUM_B',
          amount: '10000',
          idempotencyKey: 'k-inprog-000000001',
          initiatedByUserId: 'User_1',
        }),
      ).rejects.toThrow(TransferInProgressError);

      // Khi ACQUIRED nhưng thiếu tiền -> phải gọi abort() để nhả khóa cho lần gửi sau
      transferIdem.begin.mockResolvedValueOnce({ status: 'ACQUIRED', lockToken: 'tok-abort' });
      await expect(
        optimizedUseCase.execute({
          sourceAccountId: 'ACCOUNT_A',
          destinationAccountNumber: 'ACC_NUM_B',
          amount: '9999999',
          idempotencyKey: 'k-abort-0000000001',
          initiatedByUserId: 'User_1',
        }),
      ).rejects.toThrow(InsufficientFundsError);
      expect(abortMock).toHaveBeenCalledWith('ACCOUNT_A', 'k-abort-0000000001', 'tok-abort');
    });

    it('dùng lockManyForUpdate (1 query), createMany (1 query), AccountNumberResolver và bỏ qua settlement.flush() khi hàng đợi trống', async () => {
      const lockManyMock = jest.fn(async (ids: readonly string[]) => {
        return ids.map((id) => fakeUnitOfWork.accountsDb.get(id)!).filter(Boolean);
      });
      const createManyMock = jest.fn(async () => undefined);
      const findByAccountNumberMock = jest.fn(async () => null);
      const lockForUpdateMock = jest.fn(async () => null);

      const batchUow: UnitOfWorkPort = {
        execute: async (work, options) => {
          // Đảm bảo lockKeys đã được chuẩn hóa thành 2 UUID thật thay vì 'acc_no:...'
          expect(options?.lockKeys).toEqual(['ACCOUNT_A', 'ACCOUNT_B']);
          const ctx: MoneyMovementTransactionContext = {
            accounts: {
              lockForUpdate: lockForUpdateMock,
              lockManyForUpdate: lockManyMock,
              findByAccountNumber: findByAccountNumberMock,
              updateBalance: async (id, newBalance) => {
                fakeUnitOfWork.accountsDb.get(id)!.currentBalance = newBalance;
              },
            },
            transactions: {
              findByAccountAndIdempotencyKey: async () => null,
              create: jest.fn(async () => {
                throw new Error('Should use createMany instead of create');
              }),
              createMany: createManyMock,
            },
            transfers: {
              findBySourceAndIdempotencyKey: async () => null,
              create: async (input) => ({
                id: 'tr-batch-001',
                ...input,
                description: input.description ?? null,
                status: 'COMPLETED',
                createdAt: new Date(),
              }),
            },
          };
          return work(ctx);
        },
      };

      const reservation: BalanceReservationPort = {
        seedAccount: jest.fn(async () => undefined),
        syncAccount: jest.fn(async () => undefined),
        reserveDebit: jest.fn(async () => ({ status: 'MISS' as const })),
        releaseDebit: jest.fn(async () => undefined),
        markIdempotencyKey: jest.fn(async () => undefined),
        invalidate: jest.fn(async () => undefined),
        hasPendingSettlement: jest.fn(async () => false),
      };
      const settlement: WithdrawSettlementPort = {
        flush: jest.fn(async () => 0),
      };
      const resolver: AccountNumberResolverPort = {
        resolveAccountId: jest.fn(async (accNo) =>
          accNo === 'ACC_NUM_B' ? 'ACCOUNT_B' : accNo === 'ACC_NUM_A' ? 'ACCOUNT_A' : null,
        ),
      };

      const fastUseCase = new TransferMoneyUseCase(
        batchUow,
        reservation,
        settlement,
        undefined,
        undefined,
        resolver,
      );

      // Chuyển cùng tài khoản -> chặn ngay ngoài DB transaction
      await expect(
        fastUseCase.execute({
          sourceAccountId: 'ACCOUNT_A',
          destinationAccountNumber: 'ACC_NUM_A',
          amount: '1000',
          idempotencyKey: 'same-acc-fast-0001',
          initiatedByUserId: 'User_1',
        }),
      ).rejects.toThrow(SameSourceDestinationError);

      const res = await fastUseCase.execute({
        sourceAccountId: 'ACCOUNT_A',
        destinationAccountNumber: 'ACC_NUM_B',
        amount: '15000',
        idempotencyKey: 'fast-path-key-0001',
        initiatedByUserId: 'User_1',
      });

      expect(res.isReplay).toBe(false);
      expect(lockManyMock).toHaveBeenCalledTimes(1);
      expect(lockManyMock).toHaveBeenCalledWith(['ACCOUNT_A', 'ACCOUNT_B']);
      expect(lockForUpdateMock).not.toHaveBeenCalled();
      expect(findByAccountNumberMock).not.toHaveBeenCalled();
      expect(createManyMock).toHaveBeenCalledTimes(1);
      expect(settlement.flush).not.toHaveBeenCalled();
      expect(fakeUnitOfWork.accountsDb.get('ACCOUNT_A')?.currentBalance).toBe('35000');
      expect(fakeUnitOfWork.accountsDb.get('ACCOUNT_B')?.currentBalance).toBe('15000');
    });

    it('ưu tiên dùng commitAtomicTransfer (1 SQL CTE) khi UnitOfWork hỗ trợ và khôi phục P2002 replay khi Redis TTL vừa hết hạn', async () => {
      const commitAtomicMock = jest.fn(async (input: CommitAtomicTransferInput): Promise<TransferRecord> => ({
        id: 'tr-cte-001',
        sourceAccountId: input.sourceAccountId,
        destinationAccountId: input.destinationAccountId,
        initiatedByUserId: input.initiatedByUserId,
        amount: input.amount,
        description: input.description ?? null,
        idempotencyKey: input.idempotencyKey,
        status: 'COMPLETED',
        createdAt: new Date('2026-12-06T00:00:00.000Z'),
      }));
      const legacyUpdateBalance = jest.fn(async () => undefined);
      const existingTransferRow: TransferRecord = {
        id: 'tr-expired-ttl-001',
        sourceAccountId: 'ACCOUNT_A',
        destinationAccountId: 'ACCOUNT_B',
        initiatedByUserId: 'User_1',
        amount: '12000',
        description: null,
        idempotencyKey: 'expired-ttl-key-0001',
        status: 'COMPLETED',
        createdAt: new Date('2026-12-05T00:00:00.000Z'),
      };

      let simulateP2002 = false;
      const cteUow: UnitOfWorkPort = {
        execute: async (work) => {
          const ctx: MoneyMovementTransactionContext = {
            accounts: {
              lockForUpdate: async () => null,
              lockManyForUpdate: async (ids) =>
                ids.map((id) => fakeUnitOfWork.accountsDb.get(id)!).filter(Boolean),
              findByAccountNumber: async () => null,
              updateBalance: legacyUpdateBalance,
            },
            transactions: {
              findByAccountAndIdempotencyKey: async () => null,
              create: jest.fn(async () => {
                throw new Error('Should not use legacy create');
              }),
            },
            transfers: {
              findBySourceAndIdempotencyKey: async (_src, key) =>
                key === 'expired-ttl-key-0001' ? existingTransferRow : null,
              create: jest.fn(async () => {
                throw new Error('Should not use legacy create');
              }),
              commitAtomicTransfer: async (input) => {
                if (simulateP2002) {
                  throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
                }
                return commitAtomicMock(input);
              },
            },
          };
          return work(ctx);
        },
      };

      const completeMock = jest.fn(async () => undefined);
      const abortMock = jest.fn(async () => undefined);
      const transferIdem: TransferIdempotencyPort = {
        begin: jest.fn(async () => ({ status: 'ACQUIRED' as const, lockToken: 'tok-cte' })),
        complete: completeMock,
        abort: abortMock,
      };
      const resolver: AccountNumberResolverPort = {
        resolveAccountId: jest.fn(async () => 'ACCOUNT_B'),
      };

      const cteUseCase = new TransferMoneyUseCase(
        cteUow,
        undefined,
        undefined,
        undefined,
        transferIdem,
        resolver,
      );

      // 1. Happy path dùng commitAtomicTransfer (không gọi updateBalance/create lẻ)
      const okRes = await cteUseCase.execute({
        sourceAccountId: 'ACCOUNT_A',
        destinationAccountNumber: 'ACC_NUM_B',
        amount: '12000',
        idempotencyKey: 'cte-happy-key-00001',
        initiatedByUserId: 'User_1',
      });
      expect(okRes.isReplay).toBe(false);
      expect(okRes.transfer.id).toBe('tr-cte-001');
      expect(commitAtomicMock).toHaveBeenCalledTimes(1);
      expect(legacyUpdateBalance).not.toHaveBeenCalled();

      // 2. Khi Redis TTL hết hạn (ACQUIRED) -> DB ném P2002 -> khôi phục 200 Replay & warm lại Redis
      simulateP2002 = true;
      const recovered = await cteUseCase.execute({
        sourceAccountId: 'ACCOUNT_A',
        destinationAccountNumber: 'ACC_NUM_B',
        amount: '12000',
        idempotencyKey: 'expired-ttl-key-0001',
        initiatedByUserId: 'User_1',
      });
      expect(recovered.isReplay).toBe(true);
      expect(recovered.transfer.id).toBe('tr-expired-ttl-001');
      expect(abortMock).not.toHaveBeenCalled();
      expect(completeMock).toHaveBeenCalledTimes(2);
    });
  });
});
