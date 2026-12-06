import { Module } from "@nestjs/common";
import { AccountContentionGate } from "@src/common/concurrency";
import { OutboxService } from "@src/infrastructure/outbox";
import { PrismaModule } from "@src/infrastructure/prisma/prisma.module";
import { PrismaService } from "@src/infrastructure/prisma/prisma.service";
import { TransactionController } from "./presentation/http/transactions.controller";
import { TransfersController } from "./presentation/http/transfers.controller";
import { DepositMoneyUseCase } from "./application/use-cases/deposit-money.use-case";
import { WithdrawMoneyUseCase } from "./application/use-cases/withdraw-money.use-case";
import { TransferMoneyUseCase } from "./application/use-cases/transfer-money.use-case";
import { GetTransactionHistoryUseCase } from "./application/use-cases/get-transaction-history.use-case";
import { UNIT_OF_WORK, UnitOfWorkPort } from "./application/ports/unit-of-work.port";
import { TRANSACTION_QUERY, TransactionQueryPort } from "./application/ports/transaction-query.port";
import {
  BALANCE_RESERVATION,
  WITHDRAW_SETTLEMENT,
  type BalanceReservationPort,
  type WithdrawSettlementPort,
} from "./application/ports/balance-reservation.port";
import {
  RISK_CONTROL,
  type RiskControlPort,
} from "./application/ports/risk-control.port";
import {
  ACCOUNT_NUMBER_RESOLVER,
  TRANSFER_IDEMPOTENCY,
  type AccountNumberResolverPort,
  type TransferIdempotencyPort,
} from "./application/ports/transfer-idempotency.port";
import {
  LEDGER_RECONCILIATION_DATA,
  type LedgerReconciliationDataPort,
} from "./application/ports/ledger-reconciliation.port";
import { PrismaUnitOfWork } from "./infrastructure/persistence/prisma-unit-of-work";
import { PrismaTransactionQuery } from "./infrastructure/persistence/prisma-transaction-query";
import { PrismaLedgerReconciliationRepository } from "./infrastructure/persistence/prisma-ledger-reconciliation.repository";
import { LedgerReconciliationService } from "./application/services/ledger-reconciliation.service";
import { RedisAtomicReservationService } from "./infrastructure/cache/redis-atomic-reservation.service";
import { RedisTransferIdempotencyService } from "./infrastructure/cache/redis-transfer-idempotency.service";
import { CachedAccountNumberResolverService } from "./infrastructure/cache/cached-account-number-resolver.service";
import { RedisRiskControlService } from "./infrastructure/risk/redis-risk-control.service";
import { WithdrawSettlementWorker } from "./infrastructure/workers/withdraw-settlement.worker";

@Module({
  imports: [PrismaModule],
  controllers: [
    TransactionController,
    TransfersController,
  ],
  providers: [
    RedisAtomicReservationService,
    {
      provide: BALANCE_RESERVATION,
      useExisting: RedisAtomicReservationService,
    },
    RedisRiskControlService,
    {
      provide: RISK_CONTROL,
      useExisting: RedisRiskControlService,
    },
    RedisTransferIdempotencyService,
    {
      provide: TRANSFER_IDEMPOTENCY,
      useExisting: RedisTransferIdempotencyService,
    },
    CachedAccountNumberResolverService,
    {
      provide: ACCOUNT_NUMBER_RESOLVER,
      useExisting: CachedAccountNumberResolverService,
    },
    WithdrawSettlementWorker,
    {
      provide: WITHDRAW_SETTLEMENT,
      useExisting: WithdrawSettlementWorker,
    },
    {
      provide: UNIT_OF_WORK,
      useFactory: (
        prisma: PrismaService,
        outbox: OutboxService,
        contentionGate: AccountContentionGate,
      ) => new PrismaUnitOfWork(prisma, outbox, contentionGate),
      inject: [PrismaService, OutboxService, AccountContentionGate],
    },
    {
      provide: TRANSACTION_QUERY,
      useClass: PrismaTransactionQuery,
    },
    PrismaLedgerReconciliationRepository,
    {
      provide: LEDGER_RECONCILIATION_DATA,
      useExisting: PrismaLedgerReconciliationRepository,
    },
    {
      provide: LedgerReconciliationService,
      useFactory: (dataPort: LedgerReconciliationDataPort) =>
        new LedgerReconciliationService(dataPort),
      inject: [LEDGER_RECONCILIATION_DATA],
    },
    {
      provide: DepositMoneyUseCase,
      useFactory: (
        uow: UnitOfWorkPort,
        reservation: BalanceReservationPort,
        settlement: WithdrawSettlementPort,
      ) => new DepositMoneyUseCase(uow, reservation, settlement),
      inject: [UNIT_OF_WORK, BALANCE_RESERVATION, WITHDRAW_SETTLEMENT],
    },
    {
      provide: WithdrawMoneyUseCase,
      useFactory: (
        uow: UnitOfWorkPort,
        reservation: BalanceReservationPort,
        settlement: WithdrawSettlementPort,
        riskControl: RiskControlPort,
      ) => new WithdrawMoneyUseCase(uow, reservation, settlement, riskControl),
      inject: [UNIT_OF_WORK, BALANCE_RESERVATION, WITHDRAW_SETTLEMENT, RISK_CONTROL],
    },
    {
      provide: TransferMoneyUseCase,
      useFactory: (
        uow: UnitOfWorkPort,
        reservation: BalanceReservationPort,
        settlement: WithdrawSettlementPort,
        riskControl: RiskControlPort,
        transferIdempotency: TransferIdempotencyPort,
        accountNumberResolver: AccountNumberResolverPort,
      ) =>
        new TransferMoneyUseCase(
          uow,
          reservation,
          settlement,
          riskControl,
          transferIdempotency,
          accountNumberResolver,
        ),
      inject: [
        UNIT_OF_WORK,
        BALANCE_RESERVATION,
        WITHDRAW_SETTLEMENT,
        RISK_CONTROL,
        TRANSFER_IDEMPOTENCY,
        ACCOUNT_NUMBER_RESOLVER,
      ],
    },
    {
      provide: GetTransactionHistoryUseCase,
      useFactory: (query: TransactionQueryPort) => new GetTransactionHistoryUseCase(query),
      inject: [TRANSACTION_QUERY],
    },
  ],
  exports: [
    BALANCE_RESERVATION,
    WITHDRAW_SETTLEMENT,
    RISK_CONTROL,
    LedgerReconciliationService,
  ],
})
export class MoneyMovementModule {}
