import { storableTextColumn } from '../../../database/storable-text.ts';
import { InboxMessage } from '../../domain/inbox-message.ts';
import type { InboxMessageRow } from './inbox-message.record.ts';

export function inboxMessageFromRow(row: InboxMessageRow): InboxMessage {
  return InboxMessage.rehydrate({
    messageId: row.messageId,
    consumerName: row.consumerName,
    payloadHash: row.payloadHash,
    receivedAt: row.receivedAt,
    processedAt: row.processedAt ?? undefined,
  });
}

/**
 * The row of a message. Its keys come from outside: one the columns would not keep unchanged
 * fails here, before any SQL.
 */
export function inboxMessageToRow(message: InboxMessage): InboxMessageRow {
  return {
    consumerName: storableTextColumn(message.consumerName, 'inbox_messages.consumer_name'),
    messageId: storableTextColumn(message.messageId, 'inbox_messages.message_id'),
    payloadHash: message.payloadHash,
    receivedAt: message.receivedAt,
    processedAt: message.processedAt ?? null,
  };
}
