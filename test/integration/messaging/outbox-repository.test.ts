import 'reflect-metadata';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import {
  isUniqueViolation,
  TransactionRequiredError,
} from '../../../src/database/persistence-errors.ts';
import { OutboxMessage } from '../../../src/messaging/domain/outbox-message.ts';
import { MikroOrmOutboxRepository } from '../../../src/messaging/infrastructure/persistence/mikro-orm-outbox.repository.ts';
import { outboxMessageFromRow } from '../../../src/messaging/infrastructure/persistence/outbox-message.mapper.ts';
import { OutboxMessageRecord } from '../../../src/messaging/infrastructure/persistence/outbox-message.record.ts';
import { ConcurrentModificationError } from '../../../src/shared/errors.ts';
import { IntegrationEvent } from '../../../src/shared/integration-event.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId } from '../support/fixtures.ts';

// The outbox is one queue for the whole database, so every test starts with nothing pending.

const NOW = new Date('2026-11-26T12:00:00.500Z');
const FAR_FUTURE = new Date('2100-01-01T00:00:00.000Z');

/** Nested objects, arrays, decimals as strings, quotes and non-ASCII text. */
const RICH_DATA = {
  walletId: '0196f1c2-7a3b-7c4d-8e5f-0a1b2c3d4e5f',
  money: { amount: '25.00', currency: 'BRL' },
  balances: [{ amount: '0.10' }, { amount: '99999999999999999.99' }],
  note: 'say "hi" — ação \u{1F412}',
  flags: { settled: true, reason: null, ratio: 0.5 },
};

let db: TestDatabase;
let outbox: MikroOrmOutboxRepository;

beforeAll(async () => {
  db = await createTestDatabase();
  outbox = new MikroOrmOutboxRepository(db.runner);
});

afterAll(async () => {
  await db?.drop();
});

beforeEach(async () => {
  await db.sql(
    'UPDATE outbox_messages SET published_at = now(), next_attempt_at = NULL WHERE published_at IS NULL',
  );
});

class SampleHappened extends IntegrationEvent<Record<string, unknown>> {
  readonly eventType = 'SampleHappened';
  readonly version = 1;

  constructor(occurredAt: Date, data: Record<string, unknown>) {
    super({
      eventId: newId(),
      aggregateId: newId(),
      correlationId: newId(),
      occurredAt,
      data,
    });
  }
}

interface Signal {
  promise: Promise<void>;
  resolve: () => void;
}

function signal(): Signal {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

class WorkFailed extends Error {
  override readonly name = 'WorkFailed';
}

function pending(occurredAt = new Date('2026-11-26T11:00:00.123Z'), data = RICH_DATA) {
  return OutboxMessage.enqueue(new SampleHappened(occurredAt, data));
}

function rehydrated(overrides: Partial<Parameters<typeof OutboxMessage.rehydrate>[0]>) {
  return OutboxMessage.rehydrate({
    id: newId(),
    aggregateId: newId(),
    eventType: 'SampleHappened',
    payload: { eventId: 'rehydrated' },
    occurredAt: new Date('2026-11-26T11:00:00.123Z'),
    attempts: 0,
    ...overrides,
  });
}

function stateOf(message: OutboxMessage | undefined) {
  return message === undefined
    ? undefined
    : {
        id: message.id,
        aggregateId: message.aggregateId,
        eventType: message.eventType,
        payload: message.payload,
        occurredAt: message.occurredAt.toISOString(),
        attempts: message.attempts,
        nextAttemptAt: message.nextAttemptAt?.toISOString(),
        publishedAt: message.publishedAt?.toISOString(),
      };
}

/** The stored row read through the record, independent of the repository. */
async function stored(id: string): Promise<OutboxMessage | undefined> {
  const row = await db.orm.em.fork().findOne(OutboxMessageRecord, { id });
  return row === null ? undefined : outboxMessageFromRow(row);
}

async function storedCount(ids: readonly string[]): Promise<number> {
  const rows = await db.orm.em.fork().find(OutboxMessageRecord, { id: { $in: [...ids] } });
  return rows.length;
}

async function insertCommitted(...messages: OutboxMessage[]): Promise<void> {
  await db.runner.run(() => outbox.insertAll(messages));
}

function claim(now = NOW, limit = 100): Promise<OutboxMessage[]> {
  return db.runner.run(() => outbox.claimDue(now, limit));
}

const idsOf = (messages: readonly OutboxMessage[]) => messages.map((m) => m.id);

describe('insertAll', () => {
  it('round-trips every field of an enqueued event, with the JSON payload intact', async () => {
    const message = pending(new Date('2026-11-26T11:00:00.123Z'));
    const payloadBefore = structuredClone(message.payload);

    await insertCommitted(message);
    const [claimed] = await claim();

    expect(message.payload).toStrictEqual(payloadBefore);
    expect(claimed).toBeInstanceOf(OutboxMessage);
    expect(stateOf(claimed)).toEqual(stateOf(message));
    expect(claimed?.occurredAt.toISOString()).toBe('2026-11-26T11:00:00.123Z');
    expect(claimed?.payload).toStrictEqual(payloadBefore);
    expect(claimed?.payload.data).toStrictEqual(RICH_DATA);
  });

  it('round-trips a retrying and a published message', async () => {
    const retrying = rehydrated({
      attempts: 3,
      nextAttemptAt: new Date('2026-11-26T12:00:01.001Z'),
    });
    const published = rehydrated({
      attempts: 1,
      publishedAt: new Date('2026-11-26T11:59:59.999Z'),
    });

    await insertCommitted(retrying, published);

    expect(stateOf(await stored(retrying.id))).toEqual(stateOf(retrying));
    expect(stateOf(await stored(published.id))).toEqual(stateOf(published));
  });

  it('stores several messages in one call', async () => {
    const messages = [pending(), pending(), pending(), pending()];

    await insertCommitted(...messages);

    expect(await storedCount(idsOf(messages))).toBe(4);
  });

  it('sends no SQL for an empty list', async () => {
    const error = await db.runner
      .run(async () => {
        const tx = db.runner.transactionalEntityManager();
        // An aborted transaction refuses every statement, so resolving below proves no SQL was sent.
        await tx.execute('SELECT 1/0').catch(() => undefined);
        await outbox.insertAll([]);
        const refused = await tx.execute('SELECT 1').catch((e: unknown) => e);
        expect((refused as { code?: unknown }).code).toBe('25P02');
        throw new WorkFailed('roll back the aborted transaction');
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WorkFailed);
  });

  it('fails on a duplicate id and keeps nothing from that transaction', async () => {
    const existing = pending();
    await insertCommitted(existing);
    const before = [pending(), pending()];
    const clash = [pending(), rehydrated({ id: existing.id })];

    const error = await db.runner
      .run(async () => {
        await outbox.insertAll(before);
        await outbox.insertAll(clash);
      })
      .catch((e: unknown) => e);

    expect(isUniqueViolation(error, 'outbox_messages_pkey')).toBe(true);
    expect(await storedCount([...idsOf(before), ...idsOf(clash)])).toBe(1);
    expect(stateOf(await stored(existing.id))).toEqual(stateOf(existing));
  });

  it('fails on a duplicate id inside the same list and keeps none of it', async () => {
    const first = pending();
    const list = [first, pending(), rehydrated({ id: first.id })];

    const error = await db.runner.run(() => outbox.insertAll(list)).catch((e: unknown) => e);

    expect(isUniqueViolation(error, 'outbox_messages_pkey')).toBe(true);
    expect(await storedCount(idsOf(list))).toBe(0);
  });
});

describe('claimDue', () => {
  it('returns pending messages that are due, ordered by occurredAt then id, skipping the rest', async () => {
    const at = (ms: number) => new Date(Date.parse('2026-11-26T11:00:00.000Z') + ms);
    const [lowId, highId] = [newId(), newId()].sort();
    const neverTried = rehydrated({ occurredAt: at(2) });
    const dueBefore = rehydrated({
      occurredAt: at(1),
      attempts: 1,
      nextAttemptAt: new Date(NOW.getTime() - 1),
    });
    const dueExactlyNow = rehydrated({ occurredAt: at(3), attempts: 2, nextAttemptAt: NOW });
    const notDueYet = rehydrated({
      occurredAt: at(0),
      attempts: 1,
      nextAttemptAt: new Date(NOW.getTime() + 1),
    });
    const published = rehydrated({ occurredAt: at(0), attempts: 1, publishedAt: at(5) });
    // Same occurredAt: the id breaks the tie. The higher id is inserted first on purpose.
    const tieHigh = rehydrated({ id: highId, occurredAt: at(4) });
    const tieLow = rehydrated({ id: lowId, occurredAt: at(4) });
    await insertCommitted(tieHigh, published, notDueYet, dueExactlyNow, neverTried, tieLow);
    await insertCommitted(dueBefore);

    const claimed = await claim(NOW, 100);

    expect(idsOf(claimed)).toEqual(idsOf([dueBefore, neverTried, dueExactlyNow, tieLow, tieHigh]));
    expect(claimed.map(stateOf)).toEqual(
      [dueBefore, neverTried, dueExactlyNow, tieLow, tieHigh].map(stateOf),
    );
  });

  it('orders by occurredAt then id in the statement itself, whatever the plan reads first', async () => {
    // The pending index already hands rows out in (occurred_at, id) order; with index scans off,
    // the heap order below (the order of insertion) is what a claim without ORDER BY would return.
    const at = (ms: number) => new Date(Date.parse('2026-11-26T11:00:00.000Z') + ms);
    const [lowId, highId] = [newId(), newId()].sort();
    const latest = rehydrated({ occurredAt: at(30) });
    const tieHigh = rehydrated({ id: highId, occurredAt: at(20) });
    const earliest = rehydrated({ occurredAt: at(10) });
    const tieLow = rehydrated({ id: lowId, occurredAt: at(20) });
    for (const message of [latest, tieHigh, earliest, tieLow]) {
      await insertCommitted(message);
    }

    const claimed = await db.runner.run(async () => {
      const em = db.runner.transactionalEntityManager();
      await em.execute('SET LOCAL enable_indexscan = off');
      await em.execute('SET LOCAL enable_bitmapscan = off');
      await em.execute('SET LOCAL enable_indexonlyscan = off');
      return outbox.claimDue(NOW, 100);
    });

    expect(idsOf(claimed)).toEqual(idsOf([earliest, tieLow, tieHigh, latest]));
  });

  it('returns at most `limit` messages, the oldest first', async () => {
    const messages = [0, 1, 2, 3, 4].map((n) =>
      pending(new Date(Date.parse('2026-11-26T11:00:00.000Z') + n)),
    );
    await insertCommitted(...[...messages].reverse());

    expect(idsOf(await claim(NOW, 2))).toEqual(idsOf(messages.slice(0, 2)));
    expect(idsOf(await claim(NOW, 1))).toEqual(idsOf(messages.slice(0, 1)));
    expect(idsOf(await claim(NOW, 5))).toEqual(idsOf(messages));
  });

  it('returns an empty list when nothing is due', async () => {
    await insertCommitted(rehydrated({ attempts: 1, nextAttemptAt: FAR_FUTURE }));

    expect(await claim(NOW, 10)).toEqual([]);
  });

  // 2^53 is an integer, but not a safe one: the next integers round to it.
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    'refuses limit %p with RangeError',
    async (limit) => {
      await expect(claim(NOW, limit)).rejects.toBeInstanceOf(RangeError);
    },
  );

  it('throws TransactionRequiredError outside a transaction', async () => {
    await insertCommitted(pending());

    await expect(outbox.claimDue(NOW, 10)).rejects.toBeInstanceOf(TransactionRequiredError);
  });
});

describe('concurrent publishers', () => {
  it('gives a second publisher only the rows the first one did not claim, without waiting', async () => {
    const messages = [0, 1, 2, 3, 4, 5].map((n) =>
      pending(new Date(Date.parse('2026-11-26T11:00:00.000Z') + n)),
    );
    await insertCommitted(...messages);
    const claimedByA = signal();
    const releaseA = signal();
    let aFinished = false;

    const publisherA = db.runner
      .run(async () => {
        const claimed = await outbox.claimDue(NOW, 3);
        claimedByA.resolve();
        await releaseA.promise;
        return claimed;
      })
      .finally(() => {
        aFinished = true;
      });
    await claimedByA.promise;

    let fromB: OutboxMessage[];
    try {
      fromB = await db.runner.run(async () => {
        // SKIP LOCKED never waits for a row lock; if it did, this turns a hang into an error.
        await db.runner.transactionalEntityManager().execute("SET LOCAL lock_timeout = '2s'");
        return outbox.claimDue(NOW, 10);
      });
      // B finished while A still holds its rows.
      expect(aFinished).toBe(false);
    } finally {
      releaseA.resolve();
    }
    const fromA = await publisherA;

    expect(idsOf(fromA)).toEqual(idsOf(messages.slice(0, 3)));
    expect(idsOf(fromB)).toEqual(idsOf(messages.slice(3)));
    const a = new Set(idsOf(fromA));
    expect(idsOf(fromB).filter((id) => a.has(id))).toEqual([]);
    expect(new Set([...idsOf(fromA), ...idsOf(fromB)])).toEqual(new Set(idsOf(messages)));
  });

  it('splits the queue between publishers claiming at the same time, every time', async () => {
    for (let round = 0; round < 10; round += 1) {
      await db.sql(
        'UPDATE outbox_messages SET published_at = now(), next_attempt_at = NULL WHERE published_at IS NULL',
      );
      const messages = Array.from({ length: 9 }, () => pending());
      await insertCommitted(...messages);
      const ready = [signal(), signal(), signal()];
      const claimed = [signal(), signal(), signal()];
      const allReady = Promise.all(ready.map((s) => s.promise));
      const allClaimed = Promise.all(claimed.map((s) => s.promise));

      const results = await Promise.all(
        ready.map((mine, i) =>
          db.runner.run(async () => {
            await db.runner.transactionalEntityManager().execute("SET LOCAL lock_timeout = '2s'");
            mine.resolve();
            await allReady;
            const rows = await outbox.claimDue(NOW, 3);
            claimed[i]?.resolve();
            // Nobody commits before everyone has claimed: the locks are all held at once.
            await allClaimed;
            return idsOf(rows);
          }),
        ),
      );

      const all = results.flat();
      expect(new Set(all).size).toBe(all.length);
      expect(new Set(all)).toEqual(new Set(idsOf(messages)));
      expect(results.map((r) => r.length)).toEqual([3, 3, 3]);
    }
  });

  it('makes claimed rows available again, still unpublished, when the claiming transaction rolls back', async () => {
    const messages = [pending(), pending(), pending()];
    await insertCommitted(...messages);
    const claimedByA = signal();
    const releaseA = signal();

    const publisherA = db.runner
      .run(async () => {
        const rows = await outbox.claimDue(NOW, 10);
        for (const row of rows) {
          row.markPublished(NOW);
        }
        await outbox.updateAll(rows);
        claimedByA.resolve();
        await releaseA.promise;
        throw new WorkFailed('publisher died before committing');
      })
      .catch((e: unknown) => e);
    await claimedByA.promise;

    let whileHeld: OutboxMessage[];
    try {
      whileHeld = await claim(NOW, 10);
    } finally {
      releaseA.resolve();
    }

    expect(await publisherA).toBeInstanceOf(WorkFailed);
    expect(whileHeld).toEqual([]);
    const afterRollback = await claim(NOW, 10);
    expect(new Set(idsOf(afterRollback))).toEqual(new Set(idsOf(messages)));
    for (const message of messages) {
      const row = await stored(message.id);
      expect(row?.isPending()).toBe(true);
      expect(row?.attempts).toBe(0);
    }
  });
});

describe('updateAll', () => {
  /** A copy of the message as a reader saw it before any of the writes below. */
  function copyOf(message: OutboxMessage): OutboxMessage {
    return outboxMessageFromRow({
      id: message.id,
      aggregateId: message.aggregateId,
      eventType: message.eventType,
      payload: { ...message.payload },
      occurredAt: message.occurredAt,
      attempts: message.attempts,
      nextAttemptAt: message.nextAttemptAt ?? null,
      publishedAt: message.publishedAt ?? null,
    });
  }

  it('stores publishedAt after markPublished, and the message leaves claimDue', async () => {
    const message = pending();
    await insertCommitted(message);
    const publishedAt = new Date('2026-11-26T12:00:00.789Z');

    await db.runner.run(async () => {
      const [claimed] = await outbox.claimDue(NOW, 10);
      if (claimed === undefined) {
        throw new Error('nothing was claimed');
      }
      claimed.markPublished(publishedAt);
      await outbox.updateAll([claimed]);
    });

    const row = await stored(message.id);
    expect(row?.publishedAt?.toISOString()).toBe(publishedAt.toISOString());
    expect(row?.nextAttemptAt).toBeUndefined();
    expect(row?.attempts).toBe(0);
    expect(await claim(FAR_FUTURE, 10)).toEqual([]);
  });

  it('stores attempts and nextAttemptAt after scheduleRetry', async () => {
    const message = pending();
    await insertCommitted(message);

    await db.runner.run(async () => {
      message.scheduleRetry(NOW);
      await outbox.updateAll([message]);
    });

    const row = await stored(message.id);
    expect(row?.attempts).toBe(1);
    expect(row?.nextAttemptAt?.toISOString()).toBe(message.nextAttemptAt?.toISOString());
    expect(row?.isPending()).toBe(true);
    const nextAttemptAt = message.nextAttemptAt ?? FAR_FUTURE;
    expect(await claim(new Date(nextAttemptAt.getTime() - 1), 10)).toEqual([]);
    expect(idsOf(await claim(nextAttemptAt, 10))).toEqual([message.id]);
  });

  it('stores published and retried messages of one claimed batch, and leaves the other rows alone', async () => {
    const at = (ms: number) => new Date(Date.parse('2026-11-26T11:00:00.000Z') + ms);
    const firstPublished = rehydrated({ occurredAt: at(1) });
    const firstRetried = rehydrated({ occurredAt: at(2) });
    const retriedAgain = rehydrated({
      occurredAt: at(3),
      attempts: 2,
      nextAttemptAt: new Date(NOW.getTime() - 1),
    });
    const secondPublished = rehydrated({ occurredAt: at(4), attempts: 1, nextAttemptAt: NOW });
    const untouched = rehydrated({ occurredAt: at(5) });
    await insertCommitted(firstPublished, firstRetried, retriedAgain, secondPublished, untouched);
    const publishedAt = new Date('2026-11-26T12:00:00.789Z');

    const written = await db.runner.run(async () => {
      const claimed = await outbox.claimDue(NOW, 4);
      const [a, b, c, d] = claimed;
      if (a === undefined || b === undefined || c === undefined || d === undefined) {
        throw new Error('four messages were expected');
      }
      a.markPublished(publishedAt);
      b.scheduleRetry(publishedAt);
      c.scheduleRetry(publishedAt);
      d.markPublished(publishedAt);
      await outbox.updateAll(claimed);
      return claimed;
    });

    expect(idsOf(written)).toEqual(
      idsOf([firstPublished, firstRetried, retriedAgain, secondPublished]),
    );
    expect(written.map((m) => [m.attempts, m.publishedAt !== undefined])).toEqual([
      [0, true],
      [1, false],
      [3, false],
      [1, true],
    ]);
    for (const message of written) {
      expect(stateOf(await stored(message.id))).toEqual(stateOf(message));
    }
    expect(stateOf(await stored(untouched.id))).toEqual(stateOf(untouched));
  });

  it('throws ConcurrentModificationError for a message already published in the database', async () => {
    const message = pending();
    await insertCommitted(message);
    // A copy read before the publish committed.
    const stale = copyOf(message);
    const publishedAt = new Date('2026-11-26T12:00:00.789Z');
    message.markPublished(publishedAt);
    await db.runner.run(() => outbox.updateAll([message]));
    stale.scheduleRetry(NOW);

    const error = await db.runner.run(() => outbox.updateAll([stale])).catch((e: unknown) => e);
    const again = await db.runner.run(() => outbox.updateAll([message])).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConcurrentModificationError);
    expect(again).toBeInstanceOf(ConcurrentModificationError);
    const row = await stored(message.id);
    expect(row?.publishedAt?.toISOString()).toBe(publishedAt.toISOString());
    expect(row?.attempts).toBe(0);
    expect(row?.nextAttemptAt).toBeUndefined();
  });

  it('keeps nothing of the batch when another transaction already published one of its rows', async () => {
    const [first, middle, last] = [pending(), pending(), pending()];
    await insertCommitted(first, middle, last);
    // Copies read before another transaction publishes the middle row and commits.
    const stale = [first, middle, last].map(copyOf);
    const publishedAt = new Date('2026-11-26T12:00:00.789Z');
    middle.markPublished(publishedAt);
    await db.runner.run(() => outbox.updateAll([middle]));
    const [staleFirst, staleMiddle, staleLast] = stale;
    staleFirst?.markPublished(NOW);
    staleMiddle?.scheduleRetry(NOW);
    staleLast?.markPublished(NOW);

    const error = await db.runner.run(() => outbox.updateAll(stale)).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConcurrentModificationError);
    const rows = [await stored(first.id), await stored(middle.id), await stored(last.id)];
    expect(
      rows.map((row) => [row?.attempts, row?.nextAttemptAt, row?.publishedAt?.toISOString()]),
    ).toEqual([
      [0, undefined, undefined],
      [0, undefined, publishedAt.toISOString()],
      [0, undefined, undefined],
    ]);
  });

  it('keeps nothing of the batch when one of its rows is not stored', async () => {
    const [first, missing, last] = [pending(), pending(), pending()];
    await insertCommitted(first, last);
    for (const message of [first, missing, last]) {
      message.markPublished(NOW);
    }

    const error = await db.runner
      .run(() => outbox.updateAll([first, missing, last]))
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConcurrentModificationError);
    expect((await stored(first.id))?.isPending()).toBe(true);
    expect((await stored(last.id))?.isPending()).toBe(true);
    expect(await stored(missing.id)).toBeUndefined();
  });

  it('throws ConcurrentModificationError for a batch that names a row twice', async () => {
    const message = pending();
    await insertCommitted(message);
    message.scheduleRetry(NOW);

    const error = await db.runner
      .run(() => outbox.updateAll([message, message]))
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConcurrentModificationError);
    const row = await stored(message.id);
    expect(row?.attempts).toBe(0);
    expect(row?.nextAttemptAt).toBeUndefined();
  });

  it('sends no SQL for an empty list', async () => {
    const error = await db.runner
      .run(async () => {
        const tx = db.runner.transactionalEntityManager();
        // An aborted transaction refuses every statement, so resolving below proves no SQL was sent.
        await tx.execute('SELECT 1/0').catch(() => undefined);
        await outbox.updateAll([]);
        const refused = await tx.execute('SELECT 1').catch((e: unknown) => e);
        expect((refused as { code?: unknown }).code).toBe('25P02');
        throw new WorkFailed('roll back the aborted transaction');
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WorkFailed);
  });

  it('reads its own writes inside the same transaction', async () => {
    const message = pending();
    const initial = stateOf(message);

    const seen = await db.runner.run(async () => {
      await outbox.insertAll([message]);
      const afterInsert = await outbox.claimDue(NOW, 10);
      message.scheduleRetry(NOW);
      await outbox.updateAll([message]);
      const afterRetry = await outbox.claimDue(FAR_FUTURE, 10);
      message.markPublished(NOW);
      await outbox.updateAll([message]);
      const afterPublish = await outbox.claimDue(FAR_FUTURE, 10);
      return { afterInsert, afterRetry, afterPublish };
    });

    expect(seen.afterInsert.map(stateOf)).toEqual([initial]);
    expect(seen.afterRetry.map((m) => m.attempts)).toEqual([1]);
    expect(seen.afterRetry[0]?.nextAttemptAt).toBeDefined();
    expect(seen.afterPublish).toEqual([]);
    expect((await stored(message.id))?.publishedAt?.toISOString()).toBe(NOW.toISOString());
  });
});

describe('outside a transaction', () => {
  it('insertAll throws TransactionRequiredError and writes nothing', async () => {
    const message = pending();

    await expect(outbox.insertAll([message])).rejects.toBeInstanceOf(TransactionRequiredError);
    expect(await stored(message.id)).toBeUndefined();
  });

  it('insertAll throws TransactionRequiredError even for an empty list', async () => {
    await expect(outbox.insertAll([])).rejects.toBeInstanceOf(TransactionRequiredError);
  });

  it('updateAll throws TransactionRequiredError and writes nothing', async () => {
    const message = pending();
    await insertCommitted(message);
    message.markPublished(NOW);

    await expect(outbox.updateAll([message])).rejects.toBeInstanceOf(TransactionRequiredError);
    expect((await stored(message.id))?.isPending()).toBe(true);
  });

  it('updateAll throws TransactionRequiredError even for an empty list', async () => {
    await expect(outbox.updateAll([])).rejects.toBeInstanceOf(TransactionRequiredError);
  });
});
