import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.ts';
import { OUTBOX_REPOSITORY, type OutboxRepository } from '../messaging/domain/outbox-repository.ts';
import { MessagingPersistenceModule } from '../messaging/infrastructure/persistence/messaging-persistence.module.ts';
import { APPLICATION_LOGGER, type ApplicationLogger } from '../shared/application-logger.ts';
import { CLOCK, type Clock } from '../shared/clock.ts';
import { ID_GENERATOR, type IdGenerator } from '../shared/id-generator.ts';
import { METRICS, type Metrics } from '../shared/metrics.ts';
import { TRANSACTION_RUNNER, type TransactionRunner } from '../shared/transaction-runner.ts';
import {
  WAGER_TRANSACTION_REPOSITORY,
  type WagerTransactionRepository,
} from '../wagering/domain/wager-transaction-repository.ts';
import { WageringPersistenceModule } from '../wagering/infrastructure/persistence/wagering-persistence.module.ts';
import { OpenWalletUseCase } from './application/open-wallet.use-case.ts';
import { ReconcileWalletUseCase } from './application/reconcile-wallet.use-case.ts';
import { OPEN_WALLET, RECONCILE_WALLET, WALLET_QUERIES } from './application/wallet.contract.ts';
import { WalletQueriesService } from './application/wallet-queries.service.ts';
import { LEDGER_READER, type LedgerReader } from './domain/ledger-reader.ts';
import { WALLET_REPOSITORY, type WalletRepository } from './domain/wallet-repository.ts';
import { WalletsController } from './http/wallets.controller.ts';
import { WalletPersistenceModule } from './infrastructure/persistence/wallet-persistence.module.ts';

/**
 * Wallet use cases bound to their ports, and the wallet endpoints. Opening a wallet with a balance
 * also writes its OPENING transaction and events, hence the wagering and messaging persistence.
 */
@Module({
  imports: [
    DatabaseModule,
    WalletPersistenceModule,
    WageringPersistenceModule,
    MessagingPersistenceModule,
  ],
  controllers: [WalletsController],
  providers: [
    {
      provide: OPEN_WALLET,
      inject: [
        TRANSACTION_RUNNER,
        WALLET_REPOSITORY,
        WAGER_TRANSACTION_REPOSITORY,
        OUTBOX_REPOSITORY,
        CLOCK,
        ID_GENERATOR,
        APPLICATION_LOGGER,
      ],
      useFactory: (
        runner: TransactionRunner,
        wallets: WalletRepository,
        transactions: WagerTransactionRepository,
        outbox: OutboxRepository,
        clock: Clock,
        ids: IdGenerator,
        logger: ApplicationLogger,
      ) => new OpenWalletUseCase(runner, wallets, transactions, outbox, clock, ids, logger),
    },
    {
      provide: WALLET_QUERIES,
      inject: [TRANSACTION_RUNNER, WALLET_REPOSITORY, LEDGER_READER],
      useFactory: (runner: TransactionRunner, wallets: WalletRepository, ledger: LedgerReader) =>
        new WalletQueriesService(runner, wallets, ledger),
    },
    {
      provide: RECONCILE_WALLET,
      inject: [TRANSACTION_RUNNER, WALLET_REPOSITORY, LEDGER_READER, METRICS, APPLICATION_LOGGER],
      useFactory: (
        runner: TransactionRunner,
        wallets: WalletRepository,
        ledger: LedgerReader,
        metrics: Metrics,
        logger: ApplicationLogger,
      ) => new ReconcileWalletUseCase(runner, wallets, ledger, metrics, logger),
    },
  ],
})
export class WalletModule {}
