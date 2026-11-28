import { describe, expect, it } from 'bun:test';
import type { ApplicationLogger, LogFields } from '../../shared/application-logger.ts';
import type { Clock } from '../../shared/clock.ts';
import type { CounterName, HistogramName, MetricLabels, Metrics } from '../../shared/metrics.ts';
import type { TransactionRunner } from '../../shared/transaction-runner.ts';
import { OutboxMessage } from '../domain/outbox-message.ts';
import type { OutboxRepository } from '../domain/outbox-repository.ts';
import type { EventPublisher, PublishResult } from './event-publisher.ts';
import { OutboxPublisher } from './outbox-publisher.ts';

const SECRET = 'secret-value-4242';
const OCCURRED_AT = new Date('2026-11-27T10:00:00.000Z');
const CLAIMED_AT = new Date('2026-11-27T10:00:01.000Z');
const PUBLISHED_AT = new Date('2026-11-27T10:00:01.250Z');

interface Line {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly fields: LogFields;
  readonly message: string;
}

class CapturingLogger implements ApplicationLogger {
  readonly lines: Line[] = [];

  debug(fields: LogFields, message: string): void {
    this.lines.push({ level: 'debug', fields, message });
  }

  info(fields: LogFields, message: string): void {
    this.lines.push({ level: 'info', fields, message });
  }

  warn(fields: LogFields, message: string): void {
    this.lines.push({ level: 'warn', fields, message });
  }

  error(fields: LogFields, message: string): void {
    this.lines.push({ level: 'error', fields, message });
  }
}

class RecordingMetrics implements Metrics {
  readonly counters: { name: CounterName; labels?: MetricLabels }[] = [];
  readonly observations: { name: HistogramName; value: number; labels?: MetricLabels }[] = [];

  increment(name: CounterName, labels?: MetricLabels): void {
    this.counters.push({ name, labels });
  }

  observe(name: HistogramName, value: number, labels?: MetricLabels): void {
    this.observations.push({ name, value, labels });
  }
}

class CommitFailed extends Error {
  override readonly name = 'CommitFailed';
}

/** Runs the work as one transaction; `commitError` makes the commit fail after the work. */
class FakeRunner implements TransactionRunner {
  runs = 0;
  inTransaction = false;
  commitError: Error | undefined;

  async run<T>(work: () => Promise<T>): Promise<T> {
    this.runs += 1;
    this.inTransaction = true;
    try {
      const result = await work();
      if (this.commitError !== undefined) {
        throw this.commitError;
      }
      return result;
    } finally {
      this.inTransaction = false;
    }
  }
}

interface StoredState {
  readonly id: string;
  readonly attempts: number;
  readonly nextAttemptAt?: string;
  readonly publishedAt?: string;
}

class FakeOutbox implements OutboxRepository {
  readonly claims: { now: Date; limit: number; inTransaction: boolean }[] = [];
  /** The state of the messages of each updateAll call, as they were at the call. */
  readonly batches: StoredState[][] = [];
  updateError: Error | undefined;

  constructor(
    private readonly runner: FakeRunner,
    private readonly due: OutboxMessage[],
  ) {}

  /** Every message written, over all the calls. */
  get updates(): StoredState[] {
    return this.batches.flat();
  }

  async insertAll(): Promise<void> {
    throw new Error('not used');
  }

  async claimDue(now: Date, limit: number): Promise<OutboxMessage[]> {
    this.claims.push({ now, limit, inTransaction: this.runner.inTransaction });
    return this.due.slice(0, limit);
  }

  async updateAll(messages: readonly OutboxMessage[]): Promise<void> {
    if (!this.runner.inTransaction) {
      throw new Error('updateAll outside the transaction');
    }
    if (this.updateError !== undefined) {
      throw this.updateError;
    }
    this.batches.push(
      messages.map((message) => ({
        id: message.id,
        attempts: message.attempts,
        nextAttemptAt: message.nextAttemptAt?.toISOString(),
        publishedAt: message.publishedAt?.toISOString(),
      })),
    );
  }
}

class FakePublisher implements EventPublisher {
  readonly calls: { ids: string[]; inTransaction: boolean }[] = [];

  constructor(
    private readonly runner: FakeRunner,
    private readonly answer: (ids: string[]) => PublishResult,
  ) {}

  async publish(messages: readonly OutboxMessage[]): Promise<PublishResult> {
    const ids = messages.map((message) => message.id);
    this.calls.push({ ids, inTransaction: this.runner.inTransaction });
    return this.answer(ids);
  }
}

/** Answers the given instants in order, then keeps the last one. */
class ScriptedClock implements Clock {
  readings = 0;

  constructor(private readonly instants: readonly Date[]) {}

  now(): Date {
    const instant = this.instants[Math.min(this.readings, this.instants.length - 1)];
    this.readings += 1;
    return new Date(instant ?? 0);
  }
}

const PLAYER = 'player-secret-77';
const AMOUNT = '73.19';

function message(
  id: string,
  eventType = 'WagerTransactionProcessed',
  attempts = 0,
  occurredAt = OCCURRED_AT,
) {
  return OutboxMessage.rehydrate({
    id,
    aggregateId: `aggregate-${id}`,
    eventType,
    payload: {
      eventId: id,
      eventType,
      correlationId: `correlation-${id}`,
      data: {
        walletId: 'wallet-1',
        providerId: 'provider-a',
        playerId: PLAYER,
        money: { amount: AMOUNT, currency: 'BRL' },
        balance: { amount: '1234.56', currency: 'BRL' },
        note: SECRET,
      },
    },
    occurredAt,
    attempts,
    ...(attempts > 0 ? { nextAttemptAt: CLAIMED_AT } : {}),
  });
}

const allPublished = (ids: string[]): PublishResult => ({
  published: new Set(ids),
  failed: new Map(),
});

function setup(
  due: OutboxMessage[],
  answer: (ids: string[]) => PublishResult = allPublished,
  batchSize = 10,
) {
  const runner = new FakeRunner();
  const outbox = new FakeOutbox(runner, due);
  const publisher = new FakePublisher(runner, answer);
  const clock = new ScriptedClock([CLAIMED_AT, PUBLISHED_AT]);
  const metrics = new RecordingMetrics();
  const logger = new CapturingLogger();
  const outboxPublisher = new OutboxPublisher(
    runner,
    outbox,
    publisher,
    clock,
    metrics,
    logger,
    batchSize,
  );
  return { runner, outbox, publisher, clock, metrics, logger, outboxPublisher };
}

const linesOf = (logger: CapturingLogger, text: string) =>
  logger.lines.filter((line) => line.message === text);

describe('OutboxPublisher', () => {
  it.each([0, -1, 11, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses batchSize %p with RangeError',
    (batchSize) => {
      expect(() => setup([], allPublished, batchSize)).toThrow(RangeError);
    },
  );

  it.each([1, 10])('accepts batchSize %p', (batchSize) => {
    expect(() => setup([], allPublished, batchSize)).not.toThrow();
  });

  it('claims with the clock time and the batch size, inside one transaction', async () => {
    const { runner, outbox, outboxPublisher } = setup([], allPublished, 7);

    await outboxPublisher.publishDue();

    expect(runner.runs).toBe(1);
    expect(outbox.claims).toEqual([{ now: CLAIMED_AT, limit: 7, inTransaction: true }]);
  });

  it('does nothing else when nothing is due', async () => {
    const { outbox, publisher, metrics, logger, outboxPublisher } = setup([]);

    expect(await outboxPublisher.publishDue()).toEqual({ claimed: 0, published: 0, failed: 0 });
    expect(publisher.calls).toEqual([]);
    expect(outbox.batches).toEqual([]);
    expect(metrics.counters).toEqual([]);
    expect(metrics.observations).toEqual([]);
    expect(logger.lines).toEqual([]);
  });

  it('publishes the claimed messages in one call with the rows still locked', async () => {
    const { publisher, outboxPublisher } = setup([
      message('event-1'),
      message('event-2'),
      message('event-3'),
    ]);

    await outboxPublisher.publishDue();

    expect(publisher.calls).toEqual([
      { ids: ['event-1', 'event-2', 'event-3'], inTransaction: true },
    ]);
  });

  it('marks every accepted message published at the time read after the publish', async () => {
    const { outbox, clock, outboxPublisher } = setup([
      message('event-1'),
      message('event-2', 'X', 2),
    ]);

    const report = await outboxPublisher.publishDue();

    expect(report).toEqual({ claimed: 2, published: 2, failed: 0 });
    expect(clock.readings).toBe(2);
    expect(outbox.updates).toEqual([
      {
        id: 'event-1',
        attempts: 0,
        nextAttemptAt: undefined,
        publishedAt: PUBLISHED_AT.toISOString(),
      },
      {
        id: 'event-2',
        attempts: 2,
        nextAttemptAt: undefined,
        publishedAt: PUBLISHED_AT.toISOString(),
      },
    ]);
  });

  it('counts each published event by type and observes its lag in seconds', async () => {
    const { metrics, outboxPublisher } = setup([
      message('event-1', 'WagerTransactionProcessed'),
      message('event-2', 'WalletBalanceChanged'),
    ]);

    await outboxPublisher.publishDue();

    expect(metrics.counters).toEqual([
      {
        name: 'outbox_events_published_total',
        labels: { event_type: 'WagerTransactionProcessed' },
      },
      { name: 'outbox_events_published_total', labels: { event_type: 'WalletBalanceChanged' } },
    ]);
    expect(metrics.observations).toEqual([
      { name: 'outbox_publish_lag_seconds', value: 1.25, labels: undefined },
      { name: 'outbox_publish_lag_seconds', value: 1.25, labels: undefined },
    ]);
  });

  it('observes a lag of 0 for an event stamped by a clock ahead of this one', async () => {
    const ahead = new Date(PUBLISHED_AT.getTime() + 2_000);
    const { metrics, outboxPublisher } = setup([
      message('event-1', 'WagerTransactionProcessed', 0, ahead),
    ]);

    await outboxPublisher.publishDue();

    expect(metrics.observations).toEqual([
      { name: 'outbox_publish_lag_seconds', value: 0, labels: undefined },
    ]);
  });

  it('logs the pass at debug level with its counts and duration', async () => {
    const { logger, outboxPublisher } = setup([message('event-1'), message('event-2')], (ids) => ({
      published: new Set(ids.slice(0, 1)),
      failed: new Map([[ids[1] ?? '', 'InternalError']]),
    }));

    await outboxPublisher.publishDue();

    const [line] = linesOf(logger, 'outbox batch published');
    expect(line?.level).toBe('debug');
    expect(line?.fields).toMatchObject({ claimed: 2, published: 1, failed: 1 });
    expect(typeof line?.fields.durationMs).toBe('number');
  });

  it('schedules a retry with backoff for each refused message and keeps the others published', async () => {
    const { outbox, metrics, outboxPublisher } = setup(
      [message('event-1'), message('event-2', 'WalletBalanceChanged', 2), message('event-3')],
      () => ({
        published: new Set(['event-1']),
        failed: new Map([
          ['event-2', 'InvalidMessageContents'],
          ['event-3', 'InternalError'],
        ]),
      }),
    );

    const report = await outboxPublisher.publishDue();

    expect(report).toEqual({ claimed: 3, published: 1, failed: 2 });
    expect(outbox.updates).toEqual([
      {
        id: 'event-1',
        attempts: 0,
        nextAttemptAt: undefined,
        publishedAt: PUBLISHED_AT.toISOString(),
      },
      // attempts 2 to 3: the third backoff step is 4 s.
      {
        id: 'event-2',
        attempts: 3,
        nextAttemptAt: new Date(PUBLISHED_AT.getTime() + 4_000).toISOString(),
        publishedAt: undefined,
      },
      {
        id: 'event-3',
        attempts: 1,
        nextAttemptAt: new Date(PUBLISHED_AT.getTime() + 1_000).toISOString(),
        publishedAt: undefined,
      },
    ]);
    // One write for the whole pass, published and retried rows together.
    expect(outbox.batches).toHaveLength(1);
    expect(metrics.counters.filter((c) => c.name === 'outbox_publish_retries_total')).toEqual([
      { name: 'outbox_publish_retries_total', labels: { reason: 'InvalidMessageContents' } },
      { name: 'outbox_publish_retries_total', labels: { reason: 'InternalError' } },
    ]);
  });

  it('logs each refused message as a warning with its ids, without the rest of its payload', async () => {
    const { logger, outboxPublisher } = setup(
      [message('event-1', 'WalletBalanceChanged', 2)],
      () => ({
        published: new Set(),
        failed: new Map([['event-1', 'InvalidMessageContents']]),
      }),
    );

    await outboxPublisher.publishDue();

    const lines = linesOf(logger, 'outbox event publish failed');
    expect(lines).toEqual([
      {
        level: 'warn',
        message: 'outbox event publish failed',
        fields: {
          eventId: 'event-1',
          eventType: 'WalletBalanceChanged',
          aggregateId: 'aggregate-event-1',
          correlationId: 'correlation-event-1',
          walletId: 'wallet-1',
          providerId: 'provider-a',
          attempts: 3,
          nextAttemptAt: new Date(PUBLISHED_AT.getTime() + 4_000).toISOString(),
          reason: 'InvalidMessageContents',
        },
      },
    ]);
    // Every key: a field present with an undefined value would pass toEqual above.
    expect(Object.keys(lines[0]?.fields ?? {}).sort()).toEqual([
      'aggregateId',
      'attempts',
      'correlationId',
      'eventId',
      'eventType',
      'nextAttemptAt',
      'providerId',
      'reason',
      'walletId',
    ]);
    const logged = JSON.stringify(logger.lines);
    for (const forbidden of [SECRET, PLAYER, AMOUNT, '1234.56', 'playerId', 'money', 'balance']) {
      expect(logged).not.toContain(forbidden);
    }
  });

  it('leaves out an id the payload does not have as text', async () => {
    const odd = OutboxMessage.rehydrate({
      id: 'event-9',
      aggregateId: 'aggregate-event-9',
      eventType: 'WalletBalanceChanged',
      payload: { eventId: 'event-9', correlationId: 42, data: { walletId: { id: 'w' } } },
      occurredAt: OCCURRED_AT,
      attempts: 0,
    });
    const { logger, outboxPublisher } = setup([odd], () => ({
      published: new Set(),
      failed: new Map([['event-9', 'InternalError']]),
    }));

    await outboxPublisher.publishDue();

    const [line] = linesOf(logger, 'outbox event publish failed');
    expect(Object.keys(line?.fields ?? {}).sort()).toEqual([
      'aggregateId',
      'attempts',
      'eventId',
      'eventType',
      'nextAttemptAt',
      'reason',
    ]);
  });

  it('counts a message missing from the result as failed with MISSING_RESULT', async () => {
    const { outbox, metrics, outboxPublisher } = setup(
      [message('event-1'), message('event-2')],
      () => ({
        published: new Set(['event-1']),
        failed: new Map(),
      }),
    );

    expect(await outboxPublisher.publishDue()).toEqual({ claimed: 2, published: 1, failed: 1 });
    expect(outbox.updates[1]).toMatchObject({ id: 'event-2', attempts: 1, publishedAt: undefined });
    expect(metrics.counters).toContainEqual({
      name: 'outbox_publish_retries_total',
      labels: { reason: 'MISSING_RESULT' },
    });
  });

  it('retries a message reported both published and failed', async () => {
    const { outbox, outboxPublisher } = setup([message('event-1')], () => ({
      published: new Set(['event-1']),
      failed: new Map([['event-1', 'InternalError']]),
    }));

    expect(await outboxPublisher.publishDue()).toEqual({ claimed: 1, published: 0, failed: 1 });
    expect(outbox.updates[0]).toMatchObject({ attempts: 1, publishedAt: undefined });
  });

  it('labels a refusal whose code is not a short token UNKNOWN_ERROR', async () => {
    const { metrics, outboxPublisher } = setup([message('event-1')], () => ({
      published: new Set(),
      failed: new Map([['event-1', `bad code ${SECRET}`]]),
    }));

    await outboxPublisher.publishDue();

    expect(metrics.counters).toEqual([
      { name: 'outbox_publish_retries_total', labels: { reason: 'UNKNOWN_ERROR' } },
    ]);
  });

  describe('when the publish call fails as a whole', () => {
    class NetworkError extends Error {
      override readonly name = 'NetworkError';

      constructor(readonly code: unknown) {
        super(`connect failed for ${SECRET}`);
      }
    }

    it.each([
      ['its code when it is a token', new NetworkError('ECONNREFUSED'), 'ECONNREFUSED'],
      ['its name when the code is not text', new NetworkError(20), 'NetworkError'],
      ['its name when the code is not a token', new NetworkError(`x ${SECRET}`), 'NetworkError'],
      ['its name when there is no code', new TypeError(SECRET), 'TypeError'],
      ['UNKNOWN_ERROR for something that is not an Error', SECRET, 'UNKNOWN_ERROR'],
    ])(
      'fails the pass, leaving every claimed message due, and counts each with %s',
      async (_label, thrown, reason) => {
        const due = [message('event-1'), message('event-2', 'WalletBalanceChanged', 3)];
        const { runner, outbox, metrics, logger, outboxPublisher } = setup(due, () => {
          throw thrown;
        });

        await expect(outboxPublisher.publishDue()).rejects.toBe(thrown);
        // No attempt used and no backoff of its own: the worker loop backs the pass off instead.
        expect(runner.runs).toBe(1);
        expect(outbox.batches).toEqual([]);
        expect(due.map((m) => [m.attempts, m.nextAttemptAt, m.publishedAt])).toEqual([
          [0, undefined, undefined],
          [3, CLAIMED_AT, undefined],
        ]);
        expect(metrics.counters).toEqual([
          { name: 'outbox_publish_retries_total', labels: { reason } },
          { name: 'outbox_publish_retries_total', labels: { reason } },
        ]);
        expect(metrics.observations).toEqual([]);
        // The worker loop logs the failed pass; nothing per message, no ids of the payload.
        expect(logger.lines).toEqual([]);
      },
    );

    it('publishes the same messages on the next pass once the call works again', async () => {
      const due = [message('event-1'), message('event-2')];
      let down = true;
      const { outbox, outboxPublisher } = setup(due, (ids) => {
        if (down) {
          throw new NetworkError('ECONNREFUSED');
        }
        return allPublished(ids);
      });

      await expect(outboxPublisher.publishDue()).rejects.toBeInstanceOf(NetworkError);
      down = false;

      expect(await outboxPublisher.publishDue()).toEqual({ claimed: 2, published: 2, failed: 0 });
      expect(outbox.updates).toEqual([
        { id: 'event-1', attempts: 0, nextAttemptAt: undefined, publishedAt: expect.any(String) },
        { id: 'event-2', attempts: 0, nextAttemptAt: undefined, publishedAt: expect.any(String) },
      ]);
    });
  });

  it('records nothing when the commit fails, and rejects with that error', async () => {
    const { runner, metrics, logger, outboxPublisher } = setup(
      [message('event-1'), message('event-2')],
      () => ({
        published: new Set(['event-1']),
        failed: new Map([['event-2', 'InternalError']]),
      }),
    );
    const commitError = new CommitFailed('the database went away');
    runner.commitError = commitError;

    await expect(outboxPublisher.publishDue()).rejects.toBe(commitError);
    expect(metrics.counters).toEqual([]);
    expect(metrics.observations).toEqual([]);
    expect(logger.lines).toEqual([]);
  });

  it('records nothing when writing the rows fails, and rejects with that error', async () => {
    const { outbox, metrics, logger, outboxPublisher } = setup([message('event-1')]);
    const updateError = new Error('update failed');
    outbox.updateError = updateError;

    await expect(outboxPublisher.publishDue()).rejects.toBe(updateError);
    expect(metrics.counters).toEqual([]);
    expect(logger.lines).toEqual([]);
  });

  it('claims at most the batch size', async () => {
    const due = Array.from({ length: 12 }, (_, index) => message(`event-${index}`));
    const { publisher, outboxPublisher } = setup(due, allPublished, 10);

    expect(await outboxPublisher.publishDue()).toEqual({ claimed: 10, published: 10, failed: 0 });
    expect(publisher.calls[0]?.ids).toHaveLength(10);
  });

  it('writes the whole batch with one updateAll call, in claim order, after marking it', async () => {
    const due = Array.from({ length: 10 }, (_, index) => message(`event-${index}`));
    const { outbox, outboxPublisher } = setup(due, (ids) => ({
      published: new Set(ids.filter((_, index) => index % 2 === 0)),
      failed: new Map(ids.filter((_, index) => index % 2 === 1).map((id) => [id, 'InternalError'])),
    }));

    expect(await outboxPublisher.publishDue()).toEqual({ claimed: 10, published: 5, failed: 5 });
    expect(outbox.batches).toHaveLength(1);
    expect(outbox.batches[0]?.map((state) => state.id)).toEqual(due.map((m) => m.id));
    // Each message as it was marked: published, or retried with one more attempt.
    expect(
      outbox.batches[0]?.map((state) => [state.publishedAt !== undefined, state.attempts]),
    ).toEqual(due.map((_, index) => (index % 2 === 0 ? [true, 0] : [false, 1])));
  });
});
