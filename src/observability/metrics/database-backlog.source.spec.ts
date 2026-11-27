import { describe, expect, it } from 'bun:test';
import type { Clock } from '../../shared/clock.ts';
import {
  type BacklogConnection,
  type BacklogPool,
  DatabaseBacklogSource,
} from './database-backlog.source.ts';

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** A connection that records its queries and how it was released. */
class FakeConnection implements BacklogConnection {
  readonly queries: string[] = [];
  readonly releases: (boolean | undefined)[] = [];

  constructor(private readonly answer: () => Promise<{ rows: unknown[] }>) {}

  query<R>(text: string): Promise<{ readonly rows: R[] }> {
    this.queries.push(text);
    return this.answer() as Promise<{ rows: R[] }>;
  }

  release(destroy?: boolean): void {
    this.releases.push(destroy);
  }
}

/** A pool that hands out `connection`, once `connected` lets it. */
function fakePool(connection: FakeConnection, connected = Promise.resolve()): BacklogPool {
  return { connect: async () => connected.then(() => connection) };
}

const answering = (rows: unknown[]) => new FakeConnection(async () => ({ rows }));

const NOW = new Date('2026-11-27T12:00:10.000Z');
const clock: Clock = { now: () => new Date(NOW) };
const open = (): AbortSignal => new AbortController().signal;

/** Lets every pending promise job run, then one more turn of the event loop. */
const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('DatabaseBacklogSource', () => {
  it('sends one statement that counts only unpublished events, and gives the connection back', async () => {
    const connection = answering([
      { outboxPending: 0, oldestPendingEpochMs: null, pendingReferences: 0 },
    ]);

    await new DatabaseBacklogSource(fakePool(connection), clock).read(open());

    expect(connection.queries).toHaveLength(1);
    const [sql] = connection.queries;
    expect(sql?.match(/FROM outbox_messages WHERE published_at IS NULL/g)).toHaveLength(2);
    expect(sql).toContain("status = 'PENDING_REFERENCE'");
    expect(connection.releases).toEqual([false]);
  });

  it('reads the pending outbox events, the age of the oldest by the clock, and pending references', async () => {
    const connection = answering([
      { outboxPending: 4, oldestPendingEpochMs: NOW.getTime() - 2_500, pendingReferences: 2 },
    ]);
    const source = new DatabaseBacklogSource(fakePool(connection), clock);

    expect(source.source).toBe('postgres');
    expect(await source.read(open())).toEqual([
      { name: 'outbox_pending_messages', value: 4 },
      { name: 'outbox_oldest_pending_age_seconds', value: 2.5 },
      { name: 'wager_transactions_pending_reference', value: 2 },
    ]);
  });

  it('reads an age of 0 without pending events, and never a negative one', async () => {
    for (const oldestPendingEpochMs of [null, NOW.getTime() + 1_000]) {
      const connection = answering([
        { outboxPending: 1, oldestPendingEpochMs, pendingReferences: 0 },
      ]);

      const readings = await new DatabaseBacklogSource(fakePool(connection), clock).read(open());

      expect(readings[1]).toEqual({ name: 'outbox_oldest_pending_age_seconds', value: 0 });
    }
  });

  it('rejects the read when the query returns no row', async () => {
    const connection = answering([]);

    await expect(
      new DatabaseBacklogSource(fakePool(connection), clock).read(open()),
    ).rejects.toThrow('the backlog query returned no row');
    expect(connection.releases).toEqual([false]);
  });

  it('closes the connection of a query that failed', async () => {
    const failure = new Error('canceling statement due to statement timeout');
    const connection = new FakeConnection(async () => {
      throw failure;
    });

    await expect(new DatabaseBacklogSource(fakePool(connection), clock).read(open())).rejects.toBe(
      failure,
    );
    expect(connection.releases).toEqual([true]);
  });

  it('rejects at the abort and closes the connection of a query still waiting', async () => {
    const answer = deferred<{ rows: unknown[] }>();
    const connection = new FakeConnection(() => answer.promise);
    const controller = new AbortController();
    const reason = new Error('time limit');

    const reading = new DatabaseBacklogSource(fakePool(connection), clock).read(controller.signal);
    await nextTurn();
    expect(connection.queries).toHaveLength(1);
    controller.abort(reason);

    await expect(reading).rejects.toBe(reason);
    expect(connection.releases).toEqual([true]);
    // Closing the connection fails the query afterwards; nothing is left unhandled.
    answer.reject(new Error('Connection terminated'));
    await nextTurn();
    expect(connection.releases).toEqual([true]);
  });

  it('rejects at the abort while connecting, and closes the connection that arrives later', async () => {
    const connected = deferred<void>();
    const connection = answering([]);
    const controller = new AbortController();
    const reason = new Error('time limit');

    const reading = new DatabaseBacklogSource(fakePool(connection, connected.promise), clock).read(
      controller.signal,
    );
    controller.abort(reason);

    await expect(reading).rejects.toBe(reason);
    expect(connection.releases).toEqual([]);
    connected.resolve();
    await nextTurn();
    expect(connection.queries).toEqual([]);
    expect(connection.releases).toEqual([true]);
  });

  it('sends nothing when the signal has already aborted', async () => {
    const connection = answering([]);
    const controller = new AbortController();
    controller.abort(new Error('time limit'));

    await expect(
      new DatabaseBacklogSource(fakePool(connection), clock).read(controller.signal),
    ).rejects.toThrow('time limit');
    await nextTurn();
    expect(connection.queries).toEqual([]);
    expect(connection.releases).toEqual([true]);
  });
});
