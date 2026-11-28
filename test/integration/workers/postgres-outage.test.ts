import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import {
  type ApiContext,
  counter,
  expectEveryWalletConsistent,
  expectNoSensitiveLogs,
  money,
  openWalletViaApi,
} from '../api/support.ts';
import { waitUntilEmpty } from '../consumer/support.ts';
import { drainEvents, outboxRows } from '../outbox/support.ts';
import { integrationConfig } from '../support/env.ts';
import { newId } from '../support/fixtures.ts';
import { markSensitiveAmount } from '../support/log-hygiene.ts';
import { pollUntil } from '../support/poll.ts';
import { PgProxy } from '../support/proxies.ts';
import {
  createWorld,
  linesWith,
  type SentMessage,
  sendWager,
  startWorkersApp,
  type World,
  waitForStatus,
  waitUntilOutboxPublished,
} from './support.ts';

// Balances these tests expect: no log line may hold them.
markSensitiveAmount('90.00', '85.00', '65.00');

// PostgreSQL goes down and comes back while the consumer, the outbox publisher and the reference
// worker of the application run. The application reaches the database through a proxy that, while
// the server is down, closes every connection, open or new. Every worker fails for real meanwhile;
// once the server is back, every message is applied once, the waiting REFUND is settled, every
// event is published once and nothing reaches the dead-letter queue.

/** A step that takes milliseconds while the database is up: a message applied, a queue emptied. */
const STEP_TIMEOUT_MS = 10_000;
/**
 * The longest the outage may last. A message retried in it comes back after 1, 2, 4 and 8 s and is
 * dead-lettered on its fifth receive, 15 s after the first: the outage ends well before that, as
 * soon as every worker has failed.
 */
const OUTAGE_TIMEOUT_MS = 10_000;
const OUTAGE_INTERVAL_MS = 25;
/**
 * After the outage. Each message of the outage comes back within its last visibility, 8 s at most,
 * and the REFUND, retried 2, 4, 8 and 16 s apart while its BET is missing (a retry in the outage
 * counts for nothing), is settled by the first retry after the BET is applied.
 */
const RECOVERY_TIMEOUT_MS = 40_000;
const RECOVERY_INTERVAL_MS = 50;
/** What drainEvents gives the events queue. */
const DRAIN_TIMEOUT_MS = 20_000;
/** Room for the requests and queries between the waits. */
const WORK_MS = 10_000;

// Every wait of the test, one after another: five steps before the outage, the outage, the
// recovery, two steps and the drain after it.
setDefaultTimeout(
  5 * STEP_TIMEOUT_MS +
    OUTAGE_TIMEOUT_MS +
    RECOVERY_TIMEOUT_MS +
    2 * STEP_TIMEOUT_MS +
    DRAIN_TIMEOUT_MS +
    WORK_MS,
);

let world: World;
let proxy: PgProxy;
let ctx: ApiContext;

beforeAll(async () => {
  world = await createWorld();
  proxy = new PgProxy();
  try {
    await proxy.start();
    ctx = await startWorkersApp({
      ...world,
      config: integrationConfig({
        DATABASE_NAME: world.db.name,
        DATABASE_PORT: String(proxy.port),
        ...world.queues.env,
      }),
    });
  } catch (error) {
    await proxy.stop();
    await world.close();
    throw error;
  }
});

afterAll(async () => {
  proxy?.comeBack();
  try {
    await ctx?.close();
  } finally {
    try {
      await proxy?.stop();
    } finally {
      await world?.close();
    }
  }
});

/** The `queue message handled` lines of one message, as disposition and reason. */
function handlingOf(sent: SentMessage): string[] {
  return linesWith(ctx, 'queue message handled', { messageId: sent.message.messageId }).map(
    (line) => `${String(line.disposition)} ${String(line.reason)}`,
  );
}

function failedPassesOf(worker: string): number {
  return linesWith(ctx, 'worker pass failed', { worker }).length;
}

const byMessageId = (left: { messageId: string }, right: { messageId: string }): number =>
  left.messageId < right.messageId ? -1 : left.messageId > right.messageId ? 1 : 0;

describe('PostgreSQL down and back with every worker running', () => {
  it('applies every message once, settles the waiting REFUND, publishes every event once and dead-letters nothing', async () => {
    // Before the outage: a bet on each wallet applied, the events published, a REFUND waiting for
    // a BET that has not arrived.
    const first = await openWalletViaApi(ctx, '100.00');
    const second = await openWalletViaApi(ctx, '100.00');
    const referencedBet = `bet-${newId()}`;
    const before = [
      await sendWager(world, first, { data: { money: money('10.00') } }),
      await sendWager(world, second, { data: { money: money('10.00') } }),
    ];
    for (const sent of before) {
      await waitForStatus(ctx, sent.message, 'PROCESSED', STEP_TIMEOUT_MS);
    }
    const refund = await sendWager(world, first, {
      data: {
        kind: 'REFUND',
        referenceExternalTransactionId: referencedBet,
        money: money('25.00'),
      },
    });
    const waiting = await waitForStatus(ctx, refund.message, 'PENDING_REFERENCE', STEP_TIMEOUT_MS);
    await waitUntilEmpty(world.queues, 'queue', STEP_TIMEOUT_MS);
    await waitUntilOutboxPublished(ctx.db, STEP_TIMEOUT_MS);
    expect(linesWith(ctx, 'worker pass failed')).toEqual([]);
    expect(counter(ctx, 'transient_failures_total', { reason: 'CONNECTION' })).toBe(0);

    // PostgreSQL goes down. Meanwhile the BET the REFUND waits for and another bet arrive.
    proxy.goDown();
    let meanwhile: SentMessage[];
    try {
      meanwhile = [
        await sendWager(world, first, {
          data: { externalTransactionId: referencedBet, money: money('25.00') },
        }),
        await sendWager(world, second, { data: { money: money('5.00') } }),
      ];
      // Each worker fails for real: the consumer retries each message, the publisher and the
      // reference worker each fail a pass.
      await pollUntil(
        'every worker failed while PostgreSQL is down',
        async () =>
          meanwhile.every((sent) => handlingOf(sent).includes('RETRY CONNECTION')) &&
          failedPassesOf('outbox-publisher') > 0 &&
          failedPassesOf('pending-references') > 0
            ? true
            : undefined,
        { timeoutMs: OUTAGE_TIMEOUT_MS, intervalMs: OUTAGE_INTERVAL_MS },
      );
    } finally {
      proxy.comeBack();
    }
    for (const worker of ['outbox-publisher', 'pending-references']) {
      expect(linesWith(ctx, 'worker pass failed', { worker })[0]).toMatchObject({
        level: 'warn',
        errorName: 'TransientFailureError',
        reason: 'CONNECTION',
      });
    }
    expect(counter(ctx, 'queue_message_retries_total', { reason: 'CONNECTION' })).toBeGreaterThan(
      0,
    );
    expect(counter(ctx, 'transient_failures_total', { reason: 'CONNECTION' })).toBeGreaterThan(0);

    // PostgreSQL is back: the messages of the outage are applied, then the REFUND is settled.
    const recovered = [...meanwhile, refund].map((each) => each.message.data.externalTransactionId);
    await pollUntil(
      'the messages of the outage applied and the REFUND settled',
      async () => {
        const rows = await ctx.db.sql<{ status: string }>(
          `SELECT status FROM wager_transactions
            WHERE external_transaction_id IN (${recovered.map(() => '?').join(', ')})`,
          recovered,
        );
        return rows.length === recovered.length && rows.every((row) => row.status === 'PROCESSED')
          ? true
          : undefined;
      },
      { timeoutMs: RECOVERY_TIMEOUT_MS, intervalMs: RECOVERY_INTERVAL_MS },
    );
    await waitUntilEmpty(world.queues, 'queue', STEP_TIMEOUT_MS);
    await waitUntilOutboxPublished(ctx.db, STEP_TIMEOUT_MS);

    // Every message applied once: one inbox row each, one transaction each, one ledger entry each.
    const sent = [...before, refund, ...meanwhile];
    const inbox = await ctx.db.sql<{ messageId: string; processed: boolean }>(
      `SELECT message_id AS "messageId", processed_at IS NOT NULL AS processed FROM inbox_messages`,
    );
    expect(inbox.sort(byMessageId)).toEqual(
      sent
        .map((each) => ({ messageId: each.message.messageId, processed: true }))
        .sort(byMessageId),
    );
    const transactions = await ctx.db.sql<{ externalId: string; status: string; entries: number }>(
      `SELECT t.external_transaction_id AS "externalId", t.status,
              (SELECT count(*)::integer FROM wallet_ledger_entries e
                WHERE e.transaction_id = t.id) AS entries
         FROM wager_transactions t WHERE t.kind <> 'OPENING'`,
    );
    const byExternalId = Object.fromEntries(
      transactions.map((row) => [row.externalId, `${row.status} ${row.entries}`]),
    );
    expect(transactions).toHaveLength(sent.length);
    expect(byExternalId).toEqual(
      Object.fromEntries(
        sent.map((each) => [each.message.data.externalTransactionId, 'PROCESSED 1']),
      ),
    );

    // Each message of the outage was retried and then acked once; the others acked at once.
    for (const each of meanwhile) {
      const handling = handlingOf(each);
      const retries = handling.length - 1;
      expect(retries).toBeGreaterThan(0);
      expect(handling).toEqual([...Array(retries).fill('RETRY CONNECTION'), 'ACK PROCESSED']);
    }
    for (const each of [...before, refund]) {
      expect(handlingOf(each)).toEqual([
        each === refund ? 'ACK PENDING_REFERENCE' : 'ACK PROCESSED',
      ]);
    }
    // The reference worker settled the REFUND, once.
    expect(
      linesWith(ctx, 'pending reference handled', {
        transactionId: waiting.transactionId,
        outcome: 'PROCESSED',
      }),
    ).toHaveLength(1);

    // Every event committed went out once, with its outbox payload, and no publish ever failed.
    const rows = await outboxRows(ctx.db);
    expect(rows.filter((row) => row.publishedAt === null || row.attempts !== 0)).toEqual([]);
    const events = await drainEvents(world.queues);
    expect(events.map((event) => event.body.eventId).sort()).toEqual(
      rows.map((row) => row.id).sort(),
    );
    const payloads = new Map(rows.map((row) => [row.id, row.payload]));
    for (const event of events) {
      expect(payloads.get(event.body.eventId)).toEqual(event.body);
    }
    expect(await world.queues.counts('dlq')).toEqual({ visible: 0, notVisible: 0 });

    // 100.00 - 10.00 - 25.00 + 25.00, and 100.00 - 10.00 - 5.00; each equal to its ledger.
    for (const [wallet, balance] of [
      [first, '90.00'],
      [second, '85.00'],
    ] as const) {
      const view = await ctx.api.get(`/wallets/${wallet.id}`);
      expect(view.body.balance).toEqual(money(balance));
    }
    expect(await expectEveryWalletConsistent(ctx)).toBe(2);
    expect(expectNoSensitiveLogs(ctx)).toBeGreaterThan(0);
  });
});
