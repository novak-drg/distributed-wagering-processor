import { REFERENCE_RETRY_MAX_ATTEMPTS } from '../wagering/application/retry-pending-references.contract.ts';

export interface WorkersOptions {
  readonly consumer: {
    readonly enabled: boolean;
    /** Long poll of one receive; stays below the SQS client's 10 s request timeout. */
    readonly waitTimeSeconds: number;
    /**
     * Receive loops, one message per receive each: at most this many messages are handled at once,
     * each on a connection of the pool.
     */
    readonly receivers: number;
    /** After stop(), how long messages already being handled may take before they are released. */
    readonly drainTimeoutMs: number;
  };
  readonly outboxPublisher: {
    readonly enabled: boolean;
    /** Pause after a pass that claimed less than a full batch. */
    readonly idleDelayMs: number;
    /** Rows claimed per pass: at most 10, the size of one SendMessageBatch. */
    readonly batchSize: number;
  };
  readonly pendingReferences: {
    readonly enabled: boolean;
    readonly idleDelayMs: number;
    readonly batchSize: number;
    /** Reference retries before the transaction is rejected with REFERENCE_NOT_FOUND. */
    readonly maxAttempts: number;
  };
  /** How long the publisher and the reference worker may take to finish the pass in progress. */
  readonly stopTimeoutMs: number;
  /** Cap of the pause after consecutive failed passes of a worker. */
  readonly maxFailureDelayMs: number;
}

export const WORKERS_OPTIONS = Symbol('WorkersOptions');

export const DEFAULT_WORKERS_OPTIONS: WorkersOptions = {
  consumer: { enabled: true, waitTimeSeconds: 5, receivers: 10, drainTimeoutMs: 10_000 },
  outboxPublisher: { enabled: true, idleDelayMs: 500, batchSize: 10 },
  pendingReferences: {
    enabled: true,
    idleDelayMs: 1_000,
    batchSize: 20,
    maxAttempts: REFERENCE_RETRY_MAX_ATTEMPTS,
  },
  stopTimeoutMs: 10_000,
  maxFailureDelayMs: 30_000,
};
