import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { TransactionRequiredError } from '../../../src/database/persistence-errors.ts';
import { InboxMessage } from '../../../src/messaging/domain/inbox-message.ts';
import { MikroOrmInboxRepository } from '../../../src/messaging/infrastructure/persistence/mikro-orm-inbox.repository.ts';
import { ConcurrentModificationError } from '../../../src/shared/errors.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId, payloadHash } from '../support/fixtures.ts';
import { pollUntil } from '../support/poll.ts';

const CONSUMER = 'wager-consumer';

let db: TestDatabase;
let inbox: MikroOrmInboxRepository;

beforeAll(async () => {
  db = await createTestDatabase();
  inbox = new MikroOrmInboxRepository(db.runner);
});

afterAll(async () => {
  await db?.drop();
});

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

function received(overrides: Partial<Parameters<typeof InboxMessage.receive>[0]> = {}) {
  return InboxMessage.receive({
    consumerName: CONSUMER,
    messageId: `msg-${newId()}`,
    payloadHash: payloadHash(),
    receivedAt: new Date('2026-11-26T10:11:12.345Z'),
    ...overrides,
  });
}

function stateOf(message: InboxMessage | undefined) {
  return message === undefined
    ? undefined
    : {
        consumerName: message.consumerName,
        messageId: message.messageId,
        payloadHash: message.payloadHash,
        receivedAt: message.receivedAt.toISOString(),
        processedAt: message.processedAt?.toISOString(),
      };
}

async function rowCount(consumerName: string, messageId: string): Promise<number> {
  const [row] = await db.sql<{ count: number }>(
    'SELECT count(*)::integer AS count FROM inbox_messages WHERE consumer_name = ? AND message_id = ?',
    [consumerName, messageId],
  );
  return row?.count ?? 0;
}

async function storedHash(message: InboxMessage): Promise<string | undefined> {
  return (await inbox.find(message.consumerName, message.messageId))?.payloadHash;
}

async function backendPid(): Promise<number> {
  const [row] = await db.runner
    .transactionalEntityManager()
    .execute<{ pid: number }[]>('SELECT pg_backend_pid() AS pid');
  if (row === undefined) {
    throw new Error('no backend pid');
  }
  return row.pid;
}

/** Resolves once backend `pid` is blocked on a lock; fails if `settled` turns true first. */
async function waitUntilBlocked(pid: number, settled: () => boolean): Promise<void> {
  await pollUntil(`backend ${pid} waiting on a lock`, async () => {
    if (settled()) {
      throw new Error('the second delivery finished without waiting for the first one');
    }
    const [row] = await db.sql<{ wait_event_type: string | null }>(
      'SELECT wait_event_type FROM pg_stat_activity WHERE pid = ?',
      [pid],
    );
    return row?.wait_event_type === 'Lock' ? true : undefined;
  });
}

describe('insertIfAbsent and find', () => {
  it('round-trips every field of a received message, with milliseconds', async () => {
    const message = received({ receivedAt: new Date('2026-11-26T10:11:12.345Z') });

    const inserted = await db.runner.run(() => inbox.insertIfAbsent(message));
    const found = await inbox.find(message.consumerName, message.messageId);

    expect(inserted).toBe(true);
    expect(found).toBeInstanceOf(InboxMessage);
    expect(stateOf(found)).toEqual({
      consumerName: CONSUMER,
      messageId: message.messageId,
      payloadHash: message.payloadHash,
      receivedAt: '2026-11-26T10:11:12.345Z',
      processedAt: undefined,
    });
    expect(found?.isProcessed()).toBe(false);
  });

  it('round-trips a message stored already processed', async () => {
    const message = InboxMessage.rehydrate({
      consumerName: CONSUMER,
      messageId: `msg-${newId()}`,
      payloadHash: payloadHash(),
      receivedAt: new Date('2026-11-26T10:11:12.345Z'),
      processedAt: new Date('2026-11-26T10:11:12.999Z'),
    });

    await db.runner.run(() => inbox.insertIfAbsent(message));
    const found = await inbox.find(message.consumerName, message.messageId);

    expect(stateOf(found)).toEqual(stateOf(message));
    expect(found?.processedAt?.toISOString()).toBe('2026-11-26T10:11:12.999Z');
  });

  it('finds nothing for an unknown message or for another consumer', async () => {
    const message = received();
    await db.runner.run(() => inbox.insertIfAbsent(message));

    expect(await inbox.find(CONSUMER, `msg-${newId()}`)).toBeUndefined();
    expect(await inbox.find('audit-consumer', message.messageId)).toBeUndefined();
  });

  it('returns true the first time and false after, leaving the stored row untouched', async () => {
    const first = received();
    const redelivery = received({
      messageId: first.messageId,
      payloadHash: payloadHash('a different payload'),
      receivedAt: new Date('2026-11-26T11:00:00.001Z'),
    });

    const firstResult = await db.runner.run(() => inbox.insertIfAbsent(first));
    const secondResult = await db.runner.run(() => inbox.insertIfAbsent(redelivery));

    expect(firstResult).toBe(true);
    expect(secondResult).toBe(false);
    expect(stateOf(await inbox.find(CONSUMER, first.messageId))).toEqual(stateOf(first));
    expect(await rowCount(CONSUMER, first.messageId)).toBe(1);
  });

  it('returns false for a second insert of the same message in the same transaction', async () => {
    const message = received();

    const results = await db.runner.run(async () => [
      await inbox.insertIfAbsent(message),
      await inbox.insertIfAbsent(message),
    ]);

    expect(results).toEqual([true, false]);
    expect(await rowCount(CONSUMER, message.messageId)).toBe(1);
  });

  it('keeps one row per consumer for the same messageId', async () => {
    const messageId = `msg-${newId()}`;
    const forWagers = received({ messageId, consumerName: CONSUMER });
    const forAudit = received({ messageId, consumerName: 'audit-consumer' });

    const results = await db.runner.run(async () => [
      await inbox.insertIfAbsent(forWagers),
      await inbox.insertIfAbsent(forAudit),
    ]);

    expect(results).toEqual([true, true]);
    expect(stateOf(await inbox.find(CONSUMER, messageId))).toEqual(stateOf(forWagers));
    expect(stateOf(await inbox.find('audit-consumer', messageId))).toEqual(stateOf(forAudit));
  });

  it('reads its own writes inside the same transaction', async () => {
    const message = received();
    const at = new Date('2026-11-26T10:11:13.456Z');

    const seen = await db.runner.run(async () => {
      const beforeInsert = await inbox.find(message.consumerName, message.messageId);
      await inbox.insertIfAbsent(message);
      const afterInsert = await inbox.find(message.consumerName, message.messageId);
      message.markProcessed(at);
      await inbox.markProcessed(message);
      const afterProcessing = await inbox.find(message.consumerName, message.messageId);
      return { beforeInsert, afterInsert, afterProcessing };
    });

    expect(seen.beforeInsert).toBeUndefined();
    expect(seen.afterInsert?.processedAt).toBeUndefined();
    expect(seen.afterProcessing?.processedAt?.toISOString()).toBe(at.toISOString());
  });
});

describe('markProcessed', () => {
  it('stores processedAt', async () => {
    const message = received();
    await db.runner.run(() => inbox.insertIfAbsent(message));
    message.markProcessed(new Date('2026-11-26T10:11:14.567Z'));

    await db.runner.run(() => inbox.markProcessed(message));

    const found = await inbox.find(message.consumerName, message.messageId);
    expect(found?.processedAt?.toISOString()).toBe('2026-11-26T10:11:14.567Z');
    expect(found?.isProcessed()).toBe(true);
  });

  it('throws ConcurrentModificationError when the message is already processed', async () => {
    const message = received();
    await db.runner.run(() => inbox.insertIfAbsent(message));
    message.markProcessed(new Date('2026-11-26T10:11:14.567Z'));
    await db.runner.run(() => inbox.markProcessed(message));
    // A copy read before the first markProcessed committed, processed again by someone else.
    const stale = InboxMessage.rehydrate({
      consumerName: message.consumerName,
      messageId: message.messageId,
      payloadHash: message.payloadHash,
      receivedAt: message.receivedAt,
    });
    stale.markProcessed(new Date('2026-11-26T10:11:15.000Z'));

    const again = await db.runner.run(() => inbox.markProcessed(message)).catch((e: unknown) => e);
    const fromStale = await db.runner
      .run(() => inbox.markProcessed(stale))
      .catch((e: unknown) => e);

    expect(again).toBeInstanceOf(ConcurrentModificationError);
    expect(fromStale).toBeInstanceOf(ConcurrentModificationError);
    const found = await inbox.find(message.consumerName, message.messageId);
    expect(found?.processedAt?.toISOString()).toBe('2026-11-26T10:11:14.567Z');
  });

  it('throws ConcurrentModificationError for a message that is not stored', async () => {
    const message = received();
    message.markProcessed(new Date());

    const error = await db.runner.run(() => inbox.markProcessed(message)).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConcurrentModificationError);
    expect(await rowCount(message.consumerName, message.messageId)).toBe(0);
  });

  it('refuses a message the domain has not marked as processed, before any SQL', async () => {
    const message = received();
    await db.runner.run(() => inbox.insertIfAbsent(message));

    const error = await db.runner.run(() => inbox.markProcessed(message)).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ConcurrentModificationError);
    expect((await inbox.find(message.consumerName, message.messageId))?.isProcessed()).toBe(false);
  });
});

describe('markProcessed with a messageId the database cannot store', () => {
  it('throws the mapper error without reaching the database', async () => {
    const message = InboxMessage.rehydrate({
      consumerName: CONSUMER,
      messageId: 'before\u{0000}after',
      payloadHash: payloadHash(),
      receivedAt: new Date('2026-11-26T10:11:12.345Z'),
      processedAt: new Date('2026-11-26T10:11:14.567Z'),
    });

    const error = await db.runner.run(() => inbox.markProcessed(message)).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ConcurrentModificationError);
    expect((error as Error).message).toContain('inbox_messages.message_id');
    expect((error as Error).message).toContain('cannot be stored');
  });
});

describe('outside a transaction', () => {
  it('insertIfAbsent throws TransactionRequiredError and writes nothing', async () => {
    const message = received();

    await expect(inbox.insertIfAbsent(message)).rejects.toBeInstanceOf(TransactionRequiredError);
    expect(await rowCount(message.consumerName, message.messageId)).toBe(0);
  });

  it('markProcessed throws TransactionRequiredError and writes nothing', async () => {
    const message = received();
    await db.runner.run(() => inbox.insertIfAbsent(message));
    message.markProcessed(new Date());

    await expect(inbox.markProcessed(message)).rejects.toBeInstanceOf(TransactionRequiredError);
    expect((await inbox.find(message.consumerName, message.messageId))?.isProcessed()).toBe(false);
  });

  it('find reads in auto-commit', async () => {
    const message = received();
    await db.runner.run(() => inbox.insertIfAbsent(message));

    expect(stateOf(await inbox.find(message.consumerName, message.messageId))).toEqual(
      stateOf(message),
    );
  });
});

describe('concurrent deliveries of the same message', () => {
  async function race(copies: number): Promise<{ inserted: boolean[]; pids: number[] }> {
    const message = received();
    const ready = Array.from({ length: copies }, signal);
    const allReady = Promise.all(ready.map((s) => s.promise));
    const results = await Promise.all(
      ready.map((mine) =>
        db.runner.run(async () => {
          const pid = await backendPid();
          // Every transaction is open on its own connection before anyone inserts.
          mine.resolve();
          await allReady;
          return { inserted: await inbox.insertIfAbsent(message), pid };
        }),
      ),
    );
    expect(await rowCount(message.consumerName, message.messageId)).toBe(1);
    return { inserted: results.map((r) => r.inserted), pids: results.map((r) => r.pid) };
  }

  it('lets exactly one of two parallel transactions insert, every time', async () => {
    for (let round = 0; round < 10; round += 1) {
      const { inserted, pids } = await race(2);

      expect(inserted.filter(Boolean)).toHaveLength(1);
      expect(new Set(pids).size).toBe(2);
    }
  });

  it('lets exactly one of five parallel transactions insert, every time', async () => {
    for (let round = 0; round < 5; round += 1) {
      const { inserted, pids } = await race(5);

      expect(inserted.filter(Boolean)).toHaveLength(1);
      expect(new Set(pids).size).toBe(5);
    }
  });

  /**
   * The first delivery inserts and holds its transaction open; the second one is started and
   * observed blocked on the first one's row before the first ends with `finish`.
   */
  async function secondDeliveryAfter(finish: 'commit' | 'rollback') {
    const first = received();
    const second = received({ messageId: first.messageId, payloadHash: payloadHash('second') });
    const firstInserted = signal();
    const release = signal();

    const firstRun = db.runner
      .run(async () => {
        const inserted = await inbox.insertIfAbsent(first);
        firstInserted.resolve();
        await release.promise;
        if (finish === 'rollback') {
          throw new WorkFailed('first delivery failed after inserting');
        }
        return inserted;
      })
      .catch((error: unknown) => error);
    await firstInserted.promise;

    const secondPid = signal();
    let pid = 0;
    let secondSettled = false;
    const secondRun = db.runner
      .run(async () => {
        pid = await backendPid();
        secondPid.resolve();
        return inbox.insertIfAbsent(second);
      })
      .finally(() => {
        secondSettled = true;
      });
    await secondPid.promise;
    try {
      await waitUntilBlocked(pid, () => secondSettled);
    } finally {
      release.resolve();
    }
    const [firstOutcome, secondInserted] = await Promise.all([firstRun, secondRun]);
    return { first, second, firstOutcome, secondInserted };
  }

  it('makes a waiting delivery return false once the first transaction commits', async () => {
    const { first, firstOutcome, secondInserted } = await secondDeliveryAfter('commit');

    expect(firstOutcome).toBe(true);
    expect(secondInserted).toBe(false);
    expect(await storedHash(first)).toBe(first.payloadHash);
    expect(await rowCount(first.consumerName, first.messageId)).toBe(1);
  });

  it('makes a waiting delivery insert and return true once the first transaction rolls back', async () => {
    const { first, second, firstOutcome, secondInserted } = await secondDeliveryAfter('rollback');

    expect(firstOutcome).toBeInstanceOf(WorkFailed);
    expect(secondInserted).toBe(true);
    expect(await storedHash(first)).toBe(second.payloadHash);
    expect(await rowCount(first.consumerName, first.messageId)).toBe(1);
  });
});
