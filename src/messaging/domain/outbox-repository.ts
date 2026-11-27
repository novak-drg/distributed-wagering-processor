import type { OutboxMessage } from './outbox-message.ts';

export interface OutboxRepository {
  insertAll(messages: readonly OutboxMessage[]): Promise<void>;
  /** Pending and due rows, FOR UPDATE SKIP LOCKED, ordered by occurredAt then id. */
  claimDue(now: Date, limit: number): Promise<OutboxMessage[]>;
  /**
   * UPDATE of attempts, nextAttemptAt and publishedAt of every message, each id once. Every row
   * must exist and still be unpublished, otherwise ConcurrentModificationError.
   */
  updateAll(messages: readonly OutboxMessage[]): Promise<void>;
}

export const OUTBOX_REPOSITORY = Symbol('OutboxRepository');
