import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test';
import type { SQSClient } from '@aws-sdk/client-sqs';
import type { OutboxMessage } from '../../../src/messaging/domain/outbox-message.ts';
import type { OutboxRepository } from '../../../src/messaging/domain/outbox-repository.ts';
import { MikroOrmOutboxRepository } from '../../../src/messaging/infrastructure/persistence/mikro-orm-outbox.repository.ts';
import { WagerTransactionStatus } from '../../../src/wagering/domain/wager-transaction-status.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId } from '../support/fixtures.ts';
import { createTestQueues, type TestQueues } from '../support/queues.ts';
import {
  backendPid,
  bound,
  command,
  createHarness,
  FixedClock,
  newWallet,
} from '../wagering-application/support.ts';
import {
  drainEvents,
  expectReconciled,
  outboxPublisher,
  outboxRows,
  settleOutbox,
  sqsPublisher,
} from './support.ts';

// Section 5, item 4: no event is published before the commit of its transaction. The apply use case
// runs a BET and is held right after its outbox INSERT, the last write of a request from the API:
// the SQL transaction is open, every row of the bet is written and only the COMMIT is left. A pass
// of the outbox publisher, the one the worker loop runs, then claims nothing, the events queue
// stays empty, and another connection does not see the rows. After the COMMIT, the next pass
// publishes them, once.

setDefaultTimeout(30_000);

let db: TestDatabase;
let queues: TestQueues;
const clients: SQSClient[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
  queues = await createTestQueues();
});

afterAll(async () => {
  for (const client of clients) {
    client.destroy();
  }
  await queues?.delete();
  await db?.drop();
});

beforeEach(async () => {
  await settleOutbox(db);
  expect(await drainEvents(queues)).toEqual([]);
});

interface Signal<T = void> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function signal<T = void>(): Signal<T> {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** What the held run saw inside its own transaction, right after its outbox INSERT. */
interface Held {
  /** Backend pid of the connection that holds the transaction open. */
  readonly pid: number;
  /** The events the run wrote to the outbox, in the order written. */
  readonly ids: readonly string[];
  readonly eventTypes: readonly string[];
  /** The ids of those rows that its own transaction reads back, sorted. */
  readonly visibleInside: readonly string[];
}

/**
 * The real outbox repository, except that insertAll, once its INSERT ran, reports what the
 * transaction holds and waits for `release` before it returns. A request from the API has no inbox
 * row to mark after it, so the run waits with every write done and only the COMMIT left.
 */
function heldAfterInsert(held: Signal<Held>, release: Promise<void>): OutboxRepository {
  const outbox = new MikroOrmOutboxRepository(db.runner);
  return {
    ...bound(outbox),
    insertAll: async (messages: readonly OutboxMessage[]) => {
      await outbox.insertAll(messages);
      const ids = messages.map((message) => message.id);
      const rows = await db.runner
        .transactionalEntityManager()
        .execute<{ id: string }[]>(
          `SELECT id FROM outbox_messages WHERE id IN (${ids.map(() => '?').join(', ')}) ORDER BY id`,
          ids,
        );
      held.resolve({
        pid: await backendPid(db),
        ids,
        eventTypes: messages.map((message) => message.eventType),
        visibleInside: rows.map((row) => row.id),
      });
      await release;
    },
  };
}

describe('an event of a transaction that has not committed yet', () => {
  it('publishes nothing while the transaction that wrote the event is still open, and publishes it after the commit', async () => {
    const wallet = await newWallet(db);
    const held = signal<Held>();
    const release = signal();
    const harness = createHarness(db, { outbox: heldAfterInsert(held, release.promise) });
    const sqs = sqsPublisher(queues);
    clients.push(sqs.client);
    // One minute ahead, so every committed row is due and its publishedAt is known.
    const clock = new FixedClock(new Date(Date.now() + 60_000));
    const { outboxPublisher: publisher } = outboxPublisher({
      runner: db.runner,
      outbox: harness.real.outbox,
      publisher: sqs.publisher,
      clock,
    });

    const applying = harness.useCase.execute(command(wallet), {
      correlationId: `corr-${newId()}`,
    });
    // Fails at once, instead of waiting for the timeout, if the run ends before reaching the hold:
    // with its own error, or with this one when it returns without writing to the outbox.
    const inside = await Promise.race([
      held.promise,
      applying.then((): never => {
        throw new Error('the run finished without reaching the outbox insert');
      }),
    ]);

    try {
      // (a) A pass of the publisher while the transaction is open claims and publishes nothing.
      expect(await publisher.publishDue()).toEqual({ claimed: 0, published: 0, failed: 0 });
      // (b) The pass sends before it returns, so anything it sent is in the queue by now: a long
      // poll of 1 s brings nothing back, and nothing is in flight either.
      expect(await queues.receive('events', { waitTimeSeconds: 1 })).toEqual([]);
      expect(await queues.counts('events')).toEqual({ visible: 0, notVisible: 0 });
      // (c) The transaction reads its rows back; another connection does not see them, while the
      // connection that holds the transaction is still inside it.
      expect(inside.eventTypes).toEqual(['WagerTransactionProcessed', 'WalletBalanceChanged']);
      expect(inside.visibleInside).toEqual([...inside.ids].sort());
      const [outside] = await db.sql<{ pid: number; visible: number; holder: string | null }>(
        `SELECT pg_backend_pid() AS pid,
                (SELECT count(*)::integer FROM outbox_messages
                  WHERE id IN (${inside.ids.map(() => '?').join(', ')})) AS visible,
                (SELECT state FROM pg_stat_activity WHERE pid = ?::integer) AS holder`,
        [...inside.ids, inside.pid],
      );
      expect(outside?.pid).not.toBe(inside.pid);
      expect({ visible: outside?.visible, holder: outside?.holder }).toEqual({
        visible: 0,
        holder: 'idle in transaction',
      });
    } finally {
      release.resolve();
      // The run commits before the test goes on or fails, so nothing is still writing at teardown.
      await applying.catch(() => {});
    }

    const outcome = await applying;
    expect(outcome.type === 'RESULT' ? outcome.transaction.status : outcome.type).toBe(
      WagerTransactionStatus.Processed,
    );

    // Committed: the next pass publishes the events of the bet, each once, and marks their rows.
    expect(await publisher.publishDue()).toEqual({ claimed: 2, published: 2, failed: 0 });
    const events = await drainEvents(queues);
    expect(events.map((event) => event.body.eventId).sort()).toEqual([...inside.ids].sort());
    const rows = new Map((await outboxRows(db)).map((row) => [row.id, row]));
    for (const id of inside.ids) {
      const row = rows.get(id);
      expect(row?.publishedAt).toBe(clock.now().toISOString());
      const event = events.find((candidate) => candidate.body.eventId === id);
      expect(event?.deduplicationId).toBe(id);
      expect(event?.body).toStrictEqual(row?.payload);
    }
    await expectReconciled(db, wallet.id);
  });
});
