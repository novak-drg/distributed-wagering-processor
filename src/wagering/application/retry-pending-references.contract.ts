export interface RetryPendingReferencesReport {
  readonly examined: number;
  readonly processed: number;
  readonly rejected: number;
  readonly rescheduled: number;
  readonly failed: number;
  readonly skipped: number;
}

export interface RetryPendingReferences {
  /**
   * One pass over the due PENDING_REFERENCE transactions, oldest first. Throws on a transient
   * failure.
   */
  runOnce(): Promise<RetryPendingReferencesReport>;
}

export const RETRY_PENDING_REFERENCES = Symbol('RetryPendingReferences');

/** Reference retries before REFERENCE_NOT_FOUND: about 18.5 minutes after the wait started. */
export const REFERENCE_RETRY_MAX_ATTEMPTS = 10;

export interface RetryPendingReferencesOptions {
  readonly maxAttempts: number;
  readonly batchSize: number;
}
