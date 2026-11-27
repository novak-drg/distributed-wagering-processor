import type { InboxMessage } from './inbox-message.ts';

export interface InboxRepository {
  /** INSERT ... ON CONFLICT DO NOTHING. True when this call inserted the row. */
  insertIfAbsent(message: InboxMessage): Promise<boolean>;
  find(consumerName: string, messageId: string): Promise<InboxMessage | undefined>;
  /** UPDATE processed_at, only while it is still NULL. */
  markProcessed(message: InboxMessage): Promise<void>;
}

export const INBOX_REPOSITORY = Symbol('InboxRepository');
