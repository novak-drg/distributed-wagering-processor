import type { TransactionRunner } from '../../shared/transaction-runner.ts';
import type { WagerTransaction } from '../domain/wager-transaction.ts';
import type { WagerTransactionRepository } from '../domain/wager-transaction-repository.ts';
import type { WagerTransactionQueries } from './wager-transaction-queries.contract.ts';

/**
 * Reads of stored transactions. Each one runs in its own SQL transaction, so a database failure
 * leaves classified (transient or PersistenceError) like any other.
 */
export class WagerTransactionQueriesService implements WagerTransactionQueries {
  constructor(
    private readonly runner: TransactionRunner,
    private readonly transactions: WagerTransactionRepository,
  ) {}

  byId(transactionId: string): Promise<WagerTransaction | undefined> {
    return this.runner.run(() => this.transactions.findById(transactionId));
  }

  byProviderAndExternalId(
    providerId: string,
    externalTransactionId: string,
  ): Promise<WagerTransaction | undefined> {
    return this.runner.run(() =>
      this.transactions.findByProviderAndExternalId(providerId, externalTransactionId),
    );
  }
}
