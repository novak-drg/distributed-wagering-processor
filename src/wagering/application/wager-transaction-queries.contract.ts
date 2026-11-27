import type { WagerTransaction } from '../domain/wager-transaction.ts';

export interface WagerTransactionQueries {
  byId(transactionId: string): Promise<WagerTransaction | undefined>;
  byProviderAndExternalId(
    providerId: string,
    externalTransactionId: string,
  ): Promise<WagerTransaction | undefined>;
}

export const WAGER_TRANSACTION_QUERIES = Symbol('WagerTransactionQueries');
