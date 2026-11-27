import type { WagerTransaction } from './wager-transaction.ts';

export interface WagerTransactionRepository {
  /** INSERT. DuplicateTransactionError on any unique violation. */
  insert(transaction: WagerTransaction): Promise<void>;
  /** UPDATE of the mutable fields, only while the stored row is PENDING or PENDING_REFERENCE. */
  update(transaction: WagerTransaction): Promise<void>;
  findById(id: string): Promise<WagerTransaction | undefined>;
  findByIdempotencyKey(idempotencyKey: string): Promise<WagerTransaction | undefined>;
  findByProviderAndExternalId(
    providerId: string,
    externalTransactionId: string,
  ): Promise<WagerTransaction | undefined>;
  /** Whether a PROCESSED REFUND or ROLLBACK points at this transaction (one at most exists). */
  hasProcessedReversal(referenceTransactionId: string): Promise<boolean>;
  /** PENDING_REFERENCE rows whose nextAttemptAt is due, oldest first. Plain read, no lock. */
  findDuePendingReferences(now: Date, limit: number): Promise<WagerTransaction[]>;
}

export const WAGER_TRANSACTION_REPOSITORY = Symbol('WagerTransactionRepository');
