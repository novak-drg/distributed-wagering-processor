import { defineEntity, type InferEntity, p } from '@mikro-orm/core';

/** Row of `inbox_messages`. The composite primary key is the (consumer, message) uniqueness. */
export const InboxMessageRecord = defineEntity({
  name: 'InboxMessageRecord',
  tableName: 'inbox_messages',
  properties: {
    consumerName: p.string().length(100).fieldName('consumer_name').primary(),
    messageId: p.string().length(255).fieldName('message_id').primary(),
    payloadHash: p.string().length(64).fieldName('payload_hash'),
    receivedAt: p.datetime(3).fieldName('received_at'),
    processedAt: p.datetime(3).fieldName('processed_at').strictNullable(),
  },
  primaryKeys: ['consumerName', 'messageId'],
});

export type InboxMessageRow = InferEntity<typeof InboxMessageRecord>;
