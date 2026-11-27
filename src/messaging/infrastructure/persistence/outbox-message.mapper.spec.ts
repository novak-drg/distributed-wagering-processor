import { describe, expect, it } from 'bun:test';
import { IntegrationEvent } from '../../../shared/integration-event.ts';
import { OutboxMessage } from '../../domain/outbox-message.ts';
import { outboxMessageFromRow, outboxMessageToRow } from './outbox-message.mapper.ts';
import type { OutboxMessageRow } from './outbox-message.record.ts';

const EVENT_ID = '0196f1c2-7a3b-7c4d-8e5f-0a1b2c3d4e5f';
const WALLET_ID = '0196f1c2-7a3b-7c4d-8e5f-0a1b2c3d4e60';

/** Nested objects, arrays, decimals as strings, quotes and non-ASCII text. */
const NESTED_PAYLOAD = {
  eventId: EVENT_ID,
  eventType: 'SampleHappened',
  data: {
    walletId: WALLET_ID,
    money: { amount: '25.00', currency: 'BRL' },
    balances: [{ amount: '0.10' }, { amount: '99999999999999999.99' }],
    note: 'say "hi" — ação \u{1F412}',
    flags: { settled: true, reason: null },
  },
};

interface SampleData {
  walletId: string;
  money: { amount: string; currency: string };
}

class SampleHappened extends IntegrationEvent<SampleData> {
  readonly eventType = 'SampleHappened';
  readonly version = 1;

  constructor() {
    super({
      eventId: EVENT_ID,
      aggregateId: WALLET_ID,
      correlationId: 'correlation-1',
      occurredAt: new Date('2026-11-26T12:34:56.789Z'),
      data: { walletId: WALLET_ID, money: { amount: '25.00', currency: 'BRL' } },
    });
  }
}

function outboxRow(overrides: Partial<OutboxMessageRow> = {}): OutboxMessageRow {
  return {
    id: EVENT_ID,
    aggregateId: WALLET_ID,
    eventType: 'SampleHappened',
    payload: NESTED_PAYLOAD,
    occurredAt: new Date('2026-11-26T12:34:56.789Z'),
    attempts: 0,
    nextAttemptAt: null,
    publishedAt: null,
    ...overrides,
  };
}

describe('outboxMessageFromRow', () => {
  it('rebuilds every field of a pending message, NULL dates as undefined', () => {
    const message = outboxMessageFromRow(outboxRow());

    expect(message).toBeInstanceOf(OutboxMessage);
    expect(message.id).toBe(EVENT_ID);
    expect(message.aggregateId).toBe(WALLET_ID);
    expect(message.eventType).toBe('SampleHappened');
    expect(message.payload).toStrictEqual(NESTED_PAYLOAD);
    expect(message.occurredAt.toISOString()).toBe('2026-11-26T12:34:56.789Z');
    expect(message.attempts).toBe(0);
    expect(message.nextAttemptAt).toBeUndefined();
    expect(message.publishedAt).toBeUndefined();
    expect(message.isPending()).toBe(true);
  });

  it('rebuilds a retrying message', () => {
    const message = outboxMessageFromRow(
      outboxRow({ attempts: 3, nextAttemptAt: new Date('2026-11-26T12:35:00.001Z') }),
    );

    expect(message.attempts).toBe(3);
    expect(message.nextAttemptAt?.toISOString()).toBe('2026-11-26T12:35:00.001Z');
    expect(message.publishedAt).toBeUndefined();
  });

  it('rebuilds a published message', () => {
    const message = outboxMessageFromRow(
      outboxRow({ attempts: 1, publishedAt: new Date('2026-11-26T12:36:00.999Z') }),
    );

    expect(message.publishedAt?.toISOString()).toBe('2026-11-26T12:36:00.999Z');
    expect(message.isPending()).toBe(false);
  });

  it('keeps the payload content and key order', () => {
    const message = outboxMessageFromRow(outboxRow());

    expect(JSON.stringify(message.payload)).toBe(JSON.stringify(NESTED_PAYLOAD));
  });

  it('trusts the stored state instead of revalidating it', () => {
    // Published with a retry scheduled is impossible through the domain; rehydrate rebuilds it.
    const message = outboxMessageFromRow(
      outboxRow({
        attempts: -1,
        nextAttemptAt: new Date('2026-11-26T12:35:00.000Z'),
        publishedAt: new Date('2026-11-26T12:36:00.000Z'),
      }),
    );

    expect(message.attempts).toBe(-1);
    expect(message.nextAttemptAt).toBeDefined();
    expect(message.publishedAt).toBeDefined();
  });
});

describe('outboxMessageToRow', () => {
  it('writes every field of an enqueued event, undefined dates as NULL', () => {
    const { payload, ...columns } = outboxMessageToRow(OutboxMessage.enqueue(new SampleHappened()));

    expect(columns).toEqual({
      id: EVENT_ID,
      aggregateId: WALLET_ID,
      eventType: 'SampleHappened',
      occurredAt: new Date('2026-11-26T12:34:56.789Z'),
      attempts: 0,
      nextAttemptAt: null,
      publishedAt: null,
    });
    expect(payload).toStrictEqual({
      eventId: EVENT_ID,
      eventType: 'SampleHappened',
      aggregateId: WALLET_ID,
      correlationId: 'correlation-1',
      occurredAt: '2026-11-26T12:34:56.789Z',
      version: 1,
      data: { walletId: WALLET_ID, money: { amount: '25.00', currency: 'BRL' } },
    });
  });

  it('writes attempts and nextAttemptAt after a retry is scheduled', () => {
    const message = OutboxMessage.enqueue(new SampleHappened());
    message.scheduleRetry(new Date('2026-11-26T13:00:00.000Z'));

    const row = outboxMessageToRow(message);

    expect(row.attempts).toBe(1);
    expect(row.nextAttemptAt?.toISOString()).toBe(message.nextAttemptAt?.toISOString());
    expect(row.publishedAt).toBeNull();
  });

  it('writes publishedAt and clears nextAttemptAt once published', () => {
    const message = OutboxMessage.enqueue(new SampleHappened());
    message.scheduleRetry(new Date('2026-11-26T13:00:00.000Z'));
    message.markPublished(new Date('2026-11-26T13:05:00.123Z'));

    const row = outboxMessageToRow(message);

    expect(row.attempts).toBe(1);
    expect(row.nextAttemptAt).toBeNull();
    expect(row.publishedAt?.toISOString()).toBe('2026-11-26T13:05:00.123Z');
  });

  it.each([
    ['pending', outboxRow()],
    ['retrying', outboxRow({ attempts: 2, nextAttemptAt: new Date('2026-11-26T12:35:00.001Z') })],
    ['published', outboxRow({ attempts: 2, publishedAt: new Date('2026-11-26T12:36:00.999Z') })],
  ])('round-trips a %s row unchanged', (_label, row) => {
    expect(outboxMessageToRow(outboxMessageFromRow(row))).toStrictEqual(row);
  });
});
