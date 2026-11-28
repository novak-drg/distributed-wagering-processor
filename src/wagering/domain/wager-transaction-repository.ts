import type { ReversalState, UnreversedSettlements } from './reference-policy.ts';
import type { WagerTransaction } from './wager-transaction.ts';

/** What a read of the due PENDING_REFERENCE rows leaves out. */
export interface DuePendingReferencesFilter {
  /**
   * Wallets whose rows are left out while another transaction holds the wallet row. Each one is
   * probed with SELECT ... FOR UPDATE SKIP LOCKED, which never waits, before the read, and the lock
   * it takes on a free one is released before the read too: a free one is read as usual.
   */
  readonly skipWhileLocked?: readonly string[];
}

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
  /**
   * PENDING_REFERENCE rows whose nextAttemptAt is due, from a head of the ones due first that is a
   * fixed number of times the limit. Within the head the wallets take turns: the row due first of
   * every wallet comes before the second one of any, then the second ones, and so on, each turn in
   * the order they are due. So a wallet's rows come in that order, and one wallet with many due rows
   * cannot keep the other rows of the head out of the limit. No lock on the rows read, and none
   * left on the wallets of `skipWhileLocked`. With `skipWhileLocked`, inside a transaction only.
   */
  findDuePendingReferences(
    now: Date,
    limit: number,
    filter?: DuePendingReferencesFilter,
  ): Promise<WagerTransaction[]>;
  /**
   * SELECT ... FOR NO KEY UPDATE SKIP LOCKED of the row, if it is PENDING_REFERENCE. True when the
   * current transaction now holds its row lock; false, without waiting, when another transaction
   * holds it or the row no longer waits. Inside a transaction only.
   */
  claimPendingReference(id: string): Promise<boolean>;
}

export const WAGER_TRANSACTION_REPOSITORY = Symbol('WagerTransactionRepository');
