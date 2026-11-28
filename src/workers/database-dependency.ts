import type { QueueDependency } from '../messaging/sqs/sqs-queue-consumer.ts';
import type { TransientFailureReason } from '../shared/errors.ts';
import type { TransactionRunner } from '../shared/transaction-runner.ts';

/**
 * Retry reasons of the wager handler that say the database is out of reach or overloaded for every
 * message. A lock conflict (LOCK_TIMEOUT, DEADLOCK, SERIALIZATION_FAILURE) belongs to one wallet
 * and UNEXPECTED_ERROR to one message, as for the reference worker: those count as an attempt.
 */
export const DATABASE_DOWN_REASONS: ReadonlySet<string> = new Set<TransientFailureReason>([
  'STATEMENT_TIMEOUT',
  'IDLE_IN_TRANSACTION_TIMEOUT',
  'CONNECTION',
  'DATABASE_UNAVAILABLE',
  'TOO_MANY_CONNECTIONS',
  'POOL_EXHAUSTED',
]);

/**
 * The database as the queue consumer's dependency. The probe is an empty transaction of the runner:
 * the pool, the connection and the first statement every message goes through.
 */
export function databaseDependency(runner: TransactionRunner): QueueDependency {
  return {
    isDown: (reason) => DATABASE_DOWN_REASONS.has(reason),
    probe: () => runner.run(async () => {}),
  };
}
