import { defineEntity, type InferEntity, p } from '@mikro-orm/core';

/** Row of `outbox_messages`. `payload` is a JSON object stored as jsonb. */
export const OutboxMessageRecord = defineEntity({
  name: 'OutboxMessageRecord',
  tableName: 'outbox_messages',
  properties: {
    id: p.uuid().primary(),
    aggregateId: p.uuid().fieldName('aggregate_id'),
    eventType: p.string().length(100).fieldName('event_type'),
    payload: p.json<Record<string, unknown>>().columnType('jsonb'),
    occurredAt: p.datetime(3).fieldName('occurred_at'),
    attempts: p.integer(),
    nextAttemptAt: p.datetime(3).fieldName('next_attempt_at').strictNullable(),
    publishedAt: p.datetime(3).fieldName('published_at').strictNullable(),
  },
});

export type OutboxMessageRow = InferEntity<typeof OutboxMessageRecord>;
