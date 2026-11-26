/**
 * Valid transitions of a WagerTransaction:
 *
 * | From              | To                | Method                 |
 * |-------------------|-------------------|------------------------|
 * | PENDING           | PROCESSED         | markProcessed          |
 * | PENDING           | REJECTED          | reject                 |
 * | PENDING           | PENDING_REFERENCE | markPendingReference   |
 * | PENDING           | FAILED            | fail                   |
 * | PENDING_REFERENCE | PROCESSED         | markProcessed          |
 * | PENDING_REFERENCE | REJECTED          | reject                 |
 * | PENDING_REFERENCE | FAILED            | fail                   |
 * | PENDING_REFERENCE | PENDING_REFERENCE | scheduleReferenceRetry |
 *
 * scheduleReferenceRetry keeps the status and schedules the next attempt with backoff.
 * PROCESSED, REJECTED and FAILED are terminal: every transition method throws
 * InvalidTransactionStateError on them and leaves the transaction unchanged.
 */
export enum WagerTransactionStatus {
  /** Accepted, not applied yet. */
  Pending = 'PENDING',
  /** Waiting for the referenced transaction to arrive or to be resolved. */
  PendingReference = 'PENDING_REFERENCE',
  /** Applied (terminal). */
  Processed = 'PROCESSED',
  /** Business-rule violation (terminal). */
  Rejected = 'REJECTED',
  /** Permanent infrastructure error (terminal, auditable). */
  Failed = 'FAILED',
}
