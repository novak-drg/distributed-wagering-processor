import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  type ApiContext,
  counter,
  expectEveryWalletConsistent,
  expectNoSensitiveLogs,
} from '../api/support.ts';
import {
  type HeldLock,
  holdWalletLock,
  waitForBlockedBy,
  waitUntilEmpty,
} from '../consumer/support.ts';
import { drainEvents, outboxRows } from '../outbox/support.ts';
import { openWallet } from '../support/fixtures.ts';
import { markSensitiveAmount } from '../support/log-hygiene.ts';
import { pollUntil } from '../support/poll.ts';
import {
  ALL_WORKERS,
  createWorld,
  linesWith,
  rowsByExternalId,
  type SentMessage,
  sendWager,
  startWorkersApp,
  type World,
  waitUntilOutboxPublished,
} from './support.ts';

// Balances and amounts these tests expect: no log line may hold them.
markSensitiveAmount('10.00', '100.00');

// A restart in the same process: the first instance stops while a message is held up on a locked
// wallet, its drain gives the message back, and a second instance over the same database and queues
// finishes the work. Every message ends applied once, the queues empty and the outbox published.

/** The first instance's drain: short, so the message held up on the lock is given back. */
const FIRST_INSTANCE = {
  ...ALL_WORKERS,
  consumer: { ...ALL_WORKERS.consumer, drainTimeoutMs: 300 },
};

const SHUTDOWN_LINES = new Set([
  'workers stopping',
  'worker stopped',
  'workers stopped',
  'shutdown hook executed',
]);

/** External ids of the wallet's transactions in ledger order. */
async function ledgerOrder(world: World, walletId: string): Promise<string[]> {
  const rows = await world.db.sql<{ external_transaction_id: string }>(
    `SELECT t.external_transaction_id
       FROM wallet_ledger_entries e JOIN wager_transactions t ON t.id = e.transaction_id
      WHERE e.wallet_id = ?
      ORDER BY e.wallet_version`,
    [walletId],
  );
  return rows.map((row) => row.external_transaction_id);
}

describe('a restart of the service', () => {
  let world: World;
  let lock: HeldLock | undefined;
  const open = new Set<ApiContext>();

  async function start(workers = ALL_WORKERS): Promise<ApiContext> {
    const ctx = await startWorkersApp(world, workers);
    open.add(ctx);
    return ctx;
  }

  async function close(ctx: ApiContext): Promise<void> {
    open.delete(ctx);
    await ctx.close();
  }

  beforeAll(async () => {
    world = await createWorld();
  });

  afterAll(async () => {
    try {
      await lock?.release();
      for (const ctx of open) {
        await ctx.close();
      }
    } finally {
      await world?.close();
    }
  });

  it('finishes what the first instance left in flight, each message once', async () => {
    const { db, queues } = world;
    const [held, free] = [(await openWallet(db)).wallet, (await openWallet(db)).wallet];
    world.secretAmounts.add('100.00');
    const money = { amount: '10.00', currency: 'BRL' };

    lock = await holdWalletLock(db.orm, held.id);
    const blocked: SentMessage[] = [];
    const others: SentMessage[] = [];
    for (let index = 0; index < 3; index += 1) {
      blocked.push(await sendWager(world, held, { data: { money } }));
    }
    for (let index = 0; index < 2; index += 1) {
      others.push(await sendWager(world, free, { data: { money } }));
    }
    const externalIds = [...blocked, ...others].map(
      ({ message }) => message.data.externalTransactionId,
    );

    const first = await start(FIRST_INSTANCE);
    await waitForBlockedBy(db.orm, lock.pid);
    await pollUntil('the free wallet applied by the first instance', async () => {
      const rows = await rowsByExternalId(db, externalIds.slice(3));
      return Object.values(rows).every((statuses) => statuses.join() === 'PROCESSED')
        ? true
        : undefined;
    });

    // Stop the first instance with the held-up message in flight: the drain gives it back.
    const closing = close(first);
    const stopped = await pollUntil('the consumer of the first instance stopped', async () =>
      linesWith(first, 'worker stopped', { worker: 'queue-consumer' }).at(0),
    );
    expect(stopped).toMatchObject({ finishedInTime: false, unfinished: 1 });
    // The given-up transaction goes on once the lock is free and commits after its message was
    // released: from here on it is a message whose effect is stored but that was never acked.
    await lock.release();
    lock = undefined;
    await closing;

    // The workers stopped before the application closed its resources.
    expect(
      first.logs.records
        .map((record) => String(record.msg))
        .filter((message) => SHUTDOWN_LINES.has(message)),
    ).toEqual([
      'workers stopping',
      'worker stopped',
      'worker stopped',
      'worker stopped',
      'workers stopped',
      'shutdown hook executed',
    ]);
    expect(
      linesWith(first, 'worker stopped')
        .map((line) => line.worker)
        .sort(),
    ).toEqual(['outbox-publisher', 'pending-references', 'queue-consumer']);

    const second = await start();
    await waitUntilEmpty(queues, 'queue');
    await pollUntil('every message applied', async () => {
      const rows = await rowsByExternalId(db, externalIds);
      return Object.values(rows).every((statuses) => statuses.length === 1) ? true : undefined;
    });

    expect(await rowsByExternalId(db, externalIds)).toEqual(
      Object.fromEntries(externalIds.map((id) => [id, ['PROCESSED']])),
    );
    // The first instance had committed the given-up message: the second acks it as a duplicate.
    const [givenUp] = blocked;
    expect(counter(second, 'duplicate_deliveries_total')).toBe(1);
    expect(
      linesWith(second, 'queue message handled', { messageId: givenUp?.message.messageId }).map(
        (line) => [line.receiveCount, line.reason],
      ),
    ).toEqual([[2, 'DUPLICATE_DELIVERY']]);
    // The wallet's group kept its order across the restart.
    expect(await ledgerOrder(world, held.id)).toEqual([
      `opening:${held.id}`,
      ...blocked.map(({ message }) => message.data.externalTransactionId),
    ]);

    // Nothing dead-lettered, and every committed event published once.
    expect(await queues.counts('dlq')).toEqual({ visible: 0, notVisible: 0 });
    await waitUntilOutboxPublished(db);
    const rows = await outboxRows(db);
    const events = await drainEvents(queues);
    expect(events.map((event) => event.body.eventId).sort()).toEqual(
      rows.map((row) => row.id).sort(),
    );

    expect(await expectEveryWalletConsistent(second)).toBe(2);
    expect(expectNoSensitiveLogs(first)).toBeGreaterThan(0);
    expect(expectNoSensitiveLogs(second)).toBeGreaterThan(0);
    await close(second);
  });
});
