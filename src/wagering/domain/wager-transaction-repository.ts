import type { ReversalState, UnreversedSettlements } from './reference-policy.ts';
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
  /**
   * The PROCESSED REFUND or ROLLBACK that points at this transaction (one at most exists): NONE,
   * STANDING, or UNDONE when a PROCESSED ROLLBACK points at that reversal in turn.
   */
  findReversalState(referenceTransactionId: string): Promise<ReversalState>;
  /** Which kinds of PROCESSED WIN or LOSS point at this BET with no PROCESSED ROLLBACK undoing them. */
  findUnreversedSettlements(betTransactionId: string): Promise<UnreversedSettlements>;
  /** PENDING_REFERENCE rows whose nextAttemptAt is due, oldest first. Plain read, no lock. */
  findDuePendingReferences(now: Date, limit: number): Promise<WagerTransaction[]>;
  /**
   * SELECT ... FOR NO KEY UPDATE SKIP LOCKED of the row, if it is PENDING_REFERENCE. True when the
   * current transaction now holds its row lock; false, without waiting, when another transaction
   * holds it or the row no longer waits. Inside a transaction only.
   */
  claimPendingReference(id: string): Promise<boolean>;
}

export const WAGER_TRANSACTION_REPOSITORY = Symbol('WagerTransactionRepository');
