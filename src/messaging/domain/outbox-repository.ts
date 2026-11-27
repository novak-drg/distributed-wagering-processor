import type { OutboxMessage } from './outbox-message.ts';

export interface OutboxRepository {
  insertAll(messages: readonly OutboxMessage[]): Promise<void>;
  /** Pending and due rows, FOR UPDATE SKIP LOCKED, ordered by occurredAt then id. */
  claimDue(now: Date, limit: number): Promise<OutboxMessage[]>;
  /** UPDATE of attempts, nextAttemptAt and publishedAt, only while the row is unpublished. */
  update(message: OutboxMessage): Promise<void>;
}

export const OUTBOX_REPOSITORY = Symbol('OutboxRepository');
