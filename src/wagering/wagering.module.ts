import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.ts';
import { INBOX_REPOSITORY, type InboxRepository } from '../messaging/domain/inbox-repository.ts';
import { OUTBOX_REPOSITORY, type OutboxRepository } from '../messaging/domain/outbox-repository.ts';
import { MessagingPersistenceModule } from '../messaging/infrastructure/persistence/messaging-persistence.module.ts';
import { APPLICATION_LOGGER, type ApplicationLogger } from '../shared/application-logger.ts';
import { CLOCK, type Clock } from '../shared/clock.ts';
import { ID_GENERATOR, type IdGenerator } from '../shared/id-generator.ts';
import { METRICS, type Metrics } from '../shared/metrics.ts';
import { TRANSACTION_RUNNER, type TransactionRunner } from '../shared/transaction-runner.ts';
import { WALLET_REPOSITORY, type WalletRepository } from '../wallet/domain/wallet-repository.ts';
import { WalletPersistenceModule } from '../wallet/infrastructure/persistence/wallet-persistence.module.ts';
import { WORKERS_OPTIONS, type WorkersOptions } from '../workers/workers.options.ts';
import { APPLY_WAGER_TRANSACTION } from './application/apply-wager-transaction.contract.ts';
import { ApplyWagerTransactionUseCase } from './application/apply-wager-transaction.use-case.ts';
import { RETRY_PENDING_REFERENCES } from './application/retry-pending-references.contract.ts';
import { RetryPendingReferencesUseCase } from './application/retry-pending-references.use-case.ts';
import { WAGER_TRANSACTION_QUERIES } from './application/wager-transaction-queries.contract.ts';
import { WagerTransactionQueriesService } from './application/wager-transaction-queries.service.ts';
import {
  WAGER_TRANSACTION_REPOSITORY,
  type WagerTransactionRepository,
} from './domain/wager-transaction-repository.ts';
import { WagerTransactionsController } from './http/wager-transactions.controller.ts';
import { WageringPersistenceModule } from './infrastructure/persistence/wagering-persistence.module.ts';

/**
 * The apply use case, the pending reference retry and the transaction queries bound to their ports,
 * and the wagering endpoints. Applying a transaction touches the wallet, the transaction, the inbox
 * and the outbox. The retry limit and batch come from WORKERS_OPTIONS, provided globally.
 */
@Module({
  imports: [
    DatabaseModule,
    WalletPersistenceModule,
    WageringPersistenceModule,
    MessagingPersistenceModule,
  ],
  controllers: [WagerTransactionsController],
  providers: [
    {
      provide: APPLY_WAGER_TRANSACTION,
      inject: [
        TRANSACTION_RUNNER,
        WALLET_REPOSITORY,
        WAGER_TRANSACTION_REPOSITORY,
        INBOX_REPOSITORY,
        OUTBOX_REPOSITORY,
        CLOCK,
        ID_GENERATOR,
        METRICS,
        APPLICATION_LOGGER,
      ],
      useFactory: (
        runner: TransactionRunner,
        wallets: WalletRepository,
        transactions: WagerTransactionRepository,
        inbox: InboxRepository,
        outbox: OutboxRepository,
        clock: Clock,
        ids: IdGenerator,
        metrics: Metrics,
        logger: ApplicationLogger,
      ) =>
        new ApplyWagerTransactionUseCase({
          runner,
          wallets,
          transactions,
          inbox,
          outbox,
          clock,
          ids,
          metrics,
          logger,
        }),
    },
    {
      provide: RETRY_PENDING_REFERENCES,
      inject: [
        TRANSACTION_RUNNER,
        WALLET_REPOSITORY,
        WAGER_TRANSACTION_REPOSITORY,
        OUTBOX_REPOSITORY,
        CLOCK,
        ID_GENERATOR,
        METRICS,
        APPLICATION_LOGGER,
        WORKERS_OPTIONS,
      ],
      useFactory: (
        runner: TransactionRunner,
        wallets: WalletRepository,
        transactions: WagerTransactionRepository,
        outbox: OutboxRepository,
        clock: Clock,
        ids: IdGenerator,
        metrics: Metrics,
        logger: ApplicationLogger,
        options: WorkersOptions,
      ) =>
        new RetryPendingReferencesUseCase({
          runner,
          wallets,
          transactions,
          outbox,
          clock,
          ids,
          metrics,
          logger,
          options: {
            maxAttempts: options.pendingReferences.maxAttempts,
            batchSize: options.pendingReferences.batchSize,
          },
        }),
    },
    {
      provide: WAGER_TRANSACTION_QUERIES,
      inject: [TRANSACTION_RUNNER, WAGER_TRANSACTION_REPOSITORY],
      useFactory: (runner: TransactionRunner, transactions: WagerTransactionRepository) =>
        new WagerTransactionQueriesService(runner, transactions),
    },
  ],
  // What the queue consumer and the reference worker run.
  exports: [APPLY_WAGER_TRANSACTION, RETRY_PENDING_REFERENCES],
})
export class WageringModule {}
