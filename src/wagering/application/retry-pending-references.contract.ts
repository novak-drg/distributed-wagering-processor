export interface RetryPendingReferencesReport {
  /**
   * Due transactions the pass evaluated. The later ones of a wallet whose earlier candidate was
   * left unresolved wait for the next pass and are not counted.
   */
  readonly examined: number;
  readonly processed: number;
  readonly rejected: number;
  readonly rescheduled: number;
  readonly failed: number;
  readonly skipped: number;
}

export interface RetryPendingReferences {
  /**
   * One pass over the PENDING_REFERENCE transactions due first, the wallets taking turns among
   * them: the one due first of each wallet, then the next ones, and within a wallet in the order
   * they are due. Throws on a transient failure of the database itself (not on a lock timeout,
   * deadlock or serialization failure of one transaction, which waits for the next pass), and
   * PendingReferencesStalledError when not one of the due transactions could be recorded. Once
   * `stopRequested` is aborted, it evaluates no other candidate and returns what it did so far.
   */
  runOnce(stopRequested?: AbortSignal): Promise<RetryPendingReferencesReport>;
}

/**
 * A pass found due transactions and recorded none of them: their settlement and its recovery both
 * failed. Thrown so the polling loop backs off instead of reading the same rows again at once.
 */
export class PendingReferencesStalledError extends Error {
  override readonly name = 'PendingReferencesStalledError';

  constructor() {
    super('no due pending reference could be recorded');
  }
}

export const RETRY_PENDING_REFERENCES = Symbol('RetryPendingReferences');

/**
 * Reference retries before REFERENCE_NOT_FOUND, for a reference still not stored: about 18.5
 * minutes after the wait started. A reference stored and still waiting is waited for past it.
 */
export const REFERENCE_RETRY_MAX_ATTEMPTS = 10;

export interface RetryPendingReferencesOptions {
  readonly maxAttempts: number;
  readonly batchSize: number;
}
