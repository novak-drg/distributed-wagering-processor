import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test';
import type { SQSClient } from '@aws-sdk/client-sqs';
import type { OutboxPublishReport } from '../../../src/messaging/application/outbox-publisher.ts';
import type { OutboxMessage } from '../../../src/messaging/domain/outbox-message.ts';
import type { OutboxRepository } from '../../../src/messaging/domain/outbox-repository.ts';
import { WagerTransactionStatus } from '../../../src/wagering/domain/wager-transaction-status.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId } from '../support/fixtures.ts';
import { createTestQueues, type TestQueues } from '../support/queues.ts';
import {
  bound,
  command,
  createHarness,
  FixedClock,
  type Harness,
  newWallet,
  type WalletRef,
} from '../wagering-application/support.ts';
import {
  connectInstance,
  drainEvents,
  expectReconciled,
  type Instance,
  type OutboxRow,
  outboxPublisher,
  outboxRows,
  publishAll,
  settleOutbox,
  sqsPublisher,
} from './support.ts';

// The scenario of the transactional outbox: PostgreSQL commits, the process dies before the event
// is published, another instance takes over, the event is published, and a duplicate publish stays
// harmless. The death is simulated in the process: (a) no publisher ever ran; (b) a publisher sends
// the batch for real and throws before its commit, with the claimed rows still locked.

setDefaultTimeout(30_000);

let db: TestDatabase;
let queues: TestQueues;
let harness: Harness;
/** The other instance: its own database pool and its own SQS client. */
let other: Instance;
const clients: SQSClient[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
  queues = await createTestQueues();
  harness = createHarness(db);
  other = await connectInstance(db, 'other-instance');
});

afterAll(async () => {
  for (const client of clients) {
    client.destroy();
  }
  await other?.close();
  await queues?.delete();
  await db?.drop();
});

beforeEach(async () => {
  await settleOutbox(db);
  expect(await drainEvents(queues)).toEqual([]);
});

class ProcessDied extends Error {
  override readonly name = 'ProcessDied';
}

interface Signal {
  readonly promise: Promise<void>;
  resolve(): void;
}

function signal(): Signal {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function realSqs() {
  const sqs = sqsPublisher(queues);
  clients.push(sqs.client);
  return sqs;
}

/** Step 1: transactions committed by the apply use case, with no publisher running. */
async function commitTransactions(): Promise<{ wallets: WalletRef[]; rows: OutboxRow[] }> {
  const wallets = [await newWallet(db), await newWallet(db)];
  for (const wallet of wallets) {
    const outcome = await harness.useCase.execute(command(wallet), {
      correlationId: `corr-${newId()}`,
    });
    expect(outcome.type === 'RESULT' ? outcome.transaction.status : outcome.type).toBe(
      WagerTransactionStatus.Processed,
    );
  }
  const rows = (await outboxRows(db)).filter((row) => row.publishedAt === null);
  expect(rows).toHaveLength(4);
  return { wallets, rows };
}

function takeOver() {
  return outboxPublisher({
    runner: other.runner,
    outbox: other.outbox,
    publisher: realSqs().publisher,
    clock: new FixedClock(new Date(Date.now() + 60_000)),
  });
}

async function expectPublishedOnce(rows: readonly OutboxRow[]): Promise<void> {
  const ids = rows.map((row) => row.id);
  const stored = (await outboxRows(db)).filter((row) => ids.includes(row.id));
  expect(stored.filter((row) => row.publishedAt === null)).toEqual([]);
  const events = await drainEvents(queues);
  // Exactly one message per event id, whatever was sent before.
  expect(events.map((event) => event.body.eventId).sort()).toEqual([...ids].sort());
  for (const row of rows) {
    const event = events.find((candidate) => candidate.body.eventId === row.id);
    expect(event?.deduplicationId).toBe(row.id);
    expect(event?.body).toStrictEqual(row.payload);
  }
}

describe('commit, death before publishing, another instance takes over', () => {
  it('(a) nothing was published: another instance publishes every pending event once', async () => {
    const { wallets, rows } = await commitTransactions();
    // Step 2: the process died before publishing, so nothing left the database.
    expect(await queues.counts('events')).toEqual({ visible: 0, notVisible: 0 });

    // Step 3 and 4.
    const instance = takeOver();
    expect(await publishAll(instance.outboxPublisher)).toEqual([
      { claimed: 4, published: 4, failed: 0 },
    ]);

    await expectPublishedOnce(rows);
    for (const wallet of wallets) {
      await expectReconciled(db, wallet.id);
    }
  });

  it('(b) published for real but not committed: the rows stay pending, another instance takes over, the queue keeps one copy', async () => {
    const { wallets, rows } = await commitTransactions();
    const published = signal();
    const release = signal();
    let dyingSettled = false;
    // The dying instance sends the batch, then dies at its write: nothing it did commits.
    const dyingOutbox: OutboxRepository = {
      ...bound(harness.real.outbox),
      updateAll: async (_messages: readonly OutboxMessage[]) => {
        published.resolve();
        await release.promise;
        throw new ProcessDied('the process died before its commit');
      },
    };
    const dying = outboxPublisher({
      runner: db.runner,
      outbox: dyingOutbox,
      publisher: realSqs().publisher,
      clock: new FixedClock(new Date(Date.now() + 60_000)),
    });
    const dyingPass = dying.outboxPublisher.publishDue().finally(() => {
      dyingSettled = true;
    });
    const failure = dyingPass.catch((error: unknown) => error);
    await published.promise;

    const instance = takeOver();
    let whileHeld: OutboxPublishReport | undefined;
    try {
      // The claim is still open: the rows are locked and skipped, without waiting for them.
      whileHeld = await instance.outboxPublisher.publishDue();
      expect(dyingSettled).toBe(false);
      expect(await queues.counts('events')).toEqual({ visible: 4, notVisible: 0 });
    } finally {
      release.resolve();
    }
    expect(whileHeld).toEqual({ claimed: 0, published: 0, failed: 0 });
    expect(await failure).toBeInstanceOf(ProcessDied);

    // The death rolled everything back: pending, no attempt counted, nothing recorded.
    const afterDeath = (await outboxRows(db)).filter((row) => rows.some((r) => r.id === row.id));
    expect(afterDeath.map((row) => [row.attempts, row.nextAttemptAt, row.publishedAt])).toEqual(
      rows.map(() => [0, null, null]),
    );
    expect(dying.metrics.snapshot()).toEqual({ counters: {}, histograms: {} });
    expect(dying.logger.lines).toEqual([]);

    // Steps 3 to 5: the other instance publishes the same events again with the same
    // deduplication ids; the queue drops the copies.
    expect(await publishAll(instance.outboxPublisher)).toEqual([
      { claimed: 4, published: 4, failed: 0 },
    ]);
    expect(await queues.counts('events')).toEqual({ visible: 4, notVisible: 0 });
    await expectPublishedOnce(rows);
    for (const wallet of wallets) {
      await expectReconciled(db, wallet.id);
    }
  });
});
