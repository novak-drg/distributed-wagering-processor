import { describe, expect, it } from 'bun:test';
import { InvalidMessageStateError } from '../../shared/errors.ts';
import { IntegrationEvent } from '../../shared/integration-event.ts';
import { OutboxMessage } from './outbox-message.ts';

interface SampleData {
  walletId: string;
}

class SampleHappened extends IntegrationEvent<SampleData> {
  readonly eventType = 'SampleHappened';
  readonly version = 1;

  constructor(causationId?: string) {
    super({
      eventId: 'event-1',
      aggregateId: 'wallet-1',
      correlationId: 'correlation-1',
      causationId,
      occurredAt: new Date('2026-11-26T12:34:56.789Z'),
      data: { walletId: 'wallet-1' },
    });
  }
}

interface NestedData {
  wallet: { id: string; tags: string[] };
}

class NestedHappened extends IntegrationEvent<NestedData> {
  readonly eventType = 'NestedHappened';
  readonly version = 1;

  constructor(data: NestedData) {
    super({
      eventId: 'event-2',
      aggregateId: 'wallet-1',
      correlationId: 'correlation-1',
      occurredAt: new Date('2026-11-26T12:34:56.789Z'),
      data,
    });
  }
}

const now = new Date('2026-11-26T13:00:00.000Z');
const later = new Date('2026-11-26T13:30:00.000Z');

describe('OutboxMessage construction', () => {
  it('is built only through its factories: the private constructor is checked by the compiler, not at run time', () => {
    // Never called: `bun run typecheck` fails when the constructor stops being private.
    const construct = () =>
      // @ts-expect-error the constructor is private, so only enqueue and rehydrate build one
      new OutboxMessage('event-1', 'wallet-1', 'SampleHappened', {}, now, 0);
    void construct;
  });
});

function pending(): OutboxMessage {
  return OutboxMessage.enqueue(new SampleHappened('message-1'));
}

function afterAttempts(count: number): OutboxMessage {
  const message = pending();
  for (let i = 0; i < count; i += 1) {
    message.scheduleRetry(now);
  }
  return message;
}

describe('OutboxMessage.enqueue', () => {
  it('copies the event identity and starts pending with no attempts', () => {
    const event = new SampleHappened('message-1');
    const message = OutboxMessage.enqueue(event);

    expect(message.id).toBe('event-1');
    expect(message.aggregateId).toBe('wallet-1');
    expect(message.eventType).toBe('SampleHappened');
    expect(message.occurredAt).toEqual(event.occurredAt);
    expect(message.attempts).toBe(0);
    expect(message.nextAttemptAt).toBeUndefined();
    expect(message.publishedAt).toBeUndefined();
    expect(message.isPending()).toBe(true);
  });

  it('stores the serialized envelope as payload, with occurredAt as an ISO string', () => {
    const message = pending();

    expect(message.payload).toEqual({
      eventId: 'event-1',
      eventType: 'SampleHappened',
      aggregateId: 'wallet-1',
      correlationId: 'correlation-1',
      causationId: 'message-1',
      occurredAt: '2026-11-26T12:34:56.789Z',
      version: 1,
      data: { walletId: 'wallet-1' },
    });
  });

  it('stores a payload that later changes to the event data cannot alter', () => {
    const data: NestedData = { wallet: { id: 'wallet-1', tags: ['a'] } };
    const event = new NestedHappened(data);
    const original = JSON.parse(JSON.stringify(event.toJSON()));

    const message = OutboxMessage.enqueue(event);
    data.wallet.id = 'changed';
    data.wallet.tags.push('b');

    expect(message.payload).toEqual(original);
    expect(message.payload).toEqual({
      eventId: 'event-2',
      eventType: 'NestedHappened',
      aggregateId: 'wallet-1',
      correlationId: 'correlation-1',
      occurredAt: '2026-11-26T12:34:56.789Z',
      version: 1,
      data: { wallet: { id: 'wallet-1', tags: ['a'] } },
    });
  });

  it('keeps its own copy of occurredAt and returns copies', () => {
    const event = new SampleHappened('message-1');
    const message = OutboxMessage.enqueue(event);

    event.occurredAt.setTime(0);
    expect(message.occurredAt).toEqual(new Date('2026-11-26T12:34:56.789Z'));

    message.occurredAt.setTime(0);
    expect(message.occurredAt).toEqual(new Date('2026-11-26T12:34:56.789Z'));
  });

  it('omits causationId from the payload when the event has none', () => {
    const message = OutboxMessage.enqueue(new SampleHappened());

    expect('causationId' in message.payload).toBe(false);
  });
});

describe('OutboxMessage.rehydrate', () => {
  it('rebuilds persisted state without validating it', () => {
    const occurredAt = new Date('2026-11-26T12:00:00.000Z');
    const message = OutboxMessage.rehydrate({
      id: '',
      aggregateId: 'wallet-1',
      eventType: 'SampleHappened',
      payload: { a: 1 },
      occurredAt,
      attempts: 3,
      nextAttemptAt: later,
      publishedAt: now,
    });

    expect(message.id).toBe('');
    expect(message.payload).toEqual({ a: 1 });
    expect(message.occurredAt).toEqual(occurredAt);
    expect(message.attempts).toBe(3);
    expect(message.nextAttemptAt).toEqual(later);
    expect(message.publishedAt).toEqual(now);
    expect(message.isPending()).toBe(false);
  });
});

describe('OutboxMessage dates', () => {
  it('markPublished keeps its own copy of the date passed in and returns copies', () => {
    const message = pending();
    const at = new Date(now);

    message.markPublished(at);
    at.setTime(0);
    expect(message.publishedAt).toEqual(now);

    message.publishedAt?.setTime(0);
    expect(message.publishedAt).toEqual(now);
  });

  it('nextAttemptAt is returned as a copy', () => {
    const message = afterAttempts(1);
    const expected = message.nextAttemptAt;

    message.nextAttemptAt?.setTime(0);

    expect(message.nextAttemptAt).toEqual(expected);
    expect(message.isDue(new Date(now.getTime() + 999))).toBe(false);
  });

  it('rehydrate keeps its own copy of every date in the state', () => {
    const occurredAt = new Date('2026-11-26T12:00:00.000Z');
    const nextAttemptAt = new Date(later);
    const publishedAt = new Date(now);
    const occurred = new Date(occurredAt);
    const message = OutboxMessage.rehydrate({
      id: 'event-1',
      aggregateId: 'wallet-1',
      eventType: 'SampleHappened',
      payload: {},
      occurredAt: occurred,
      attempts: 1,
      nextAttemptAt,
      publishedAt,
    });

    occurred.setTime(0);
    nextAttemptAt.setTime(0);
    publishedAt.setTime(0);

    expect(message.occurredAt).toEqual(occurredAt);
    expect(message.nextAttemptAt).toEqual(later);
    expect(message.publishedAt).toEqual(now);
  });
});

describe('OutboxMessage.isDue', () => {
  it('is due right after enqueue', () => {
    expect(pending().isDue(now)).toBe(true);
  });

  it('is not due before nextAttemptAt', () => {
    const message = afterAttempts(1);

    expect(message.isDue(new Date(now.getTime() + 999))).toBe(false);
  });

  it('is due exactly at nextAttemptAt', () => {
    const message = afterAttempts(1);

    expect(message.isDue(new Date(now.getTime() + 1_000))).toBe(true);
  });

  it('is due after nextAttemptAt', () => {
    const message = afterAttempts(1);

    expect(message.isDue(new Date(now.getTime() + 1_001))).toBe(true);
  });

  it('is never due once published', () => {
    const message = pending();
    message.markPublished(now);

    expect(message.isDue(later)).toBe(false);
  });
});

describe('OutboxMessage.markPublished', () => {
  it('records publishedAt and stops being pending', () => {
    const message = pending();

    message.markPublished(now);

    expect(message.publishedAt).toEqual(now);
    expect(message.isPending()).toBe(false);
  });

  it('clears a scheduled retry', () => {
    const message = afterAttempts(2);

    message.markPublished(later);

    expect(message.nextAttemptAt).toBeUndefined();
    expect(message.attempts).toBe(2);
  });

  it('refuses a second call and changes nothing', () => {
    const message = pending();
    message.markPublished(now);

    expect(() => message.markPublished(later)).toThrow(InvalidMessageStateError);
    expect(message.publishedAt).toEqual(now);
  });
});

describe('OutboxMessage.scheduleRetry', () => {
  it.each([
    [1, 1_000],
    [2, 2_000],
    [3, 4_000],
  ])('delays attempt %i by %i ms', (attempts, delayMs) => {
    const message = afterAttempts(attempts);

    expect(message.attempts).toBe(attempts);
    expect(message.nextAttemptAt).toEqual(new Date(now.getTime() + delayMs));
  });

  it('caps the delay at 5 minutes', () => {
    const message = afterAttempts(20);

    expect(message.attempts).toBe(20);
    expect(message.nextAttemptAt).toEqual(new Date(now.getTime() + 300_000));
  });

  it('measures the delay from the given instant on each call', () => {
    const message = pending();
    message.scheduleRetry(now);
    message.scheduleRetry(later);

    expect(message.nextAttemptAt).toEqual(new Date(later.getTime() + 2_000));
  });

  it('refuses a published message and changes nothing', () => {
    const message = afterAttempts(1);
    const scheduled = message.nextAttemptAt;
    message.markPublished(later);

    expect(() => message.scheduleRetry(later)).toThrow(InvalidMessageStateError);
    expect(message.attempts).toBe(1);
    expect(message.nextAttemptAt).toBeUndefined();
    expect(scheduled).toBeDefined();
  });
});
