import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  type ApiContext,
  expectEveryWalletConsistent,
  expectNoSensitiveLogs,
  openWalletViaApi,
  type WalletView,
} from '../api/support.ts';
import { waitUntilEmpty } from '../consumer/support.ts';
import { workersOptions } from '../support/app-factory.ts';
import { newId } from '../support/fixtures.ts';
import { markSensitiveAmount } from '../support/log-hygiene.ts';
import { eventsOf, expectWalletIntact, ledgerOf } from '../wagering-application/support.ts';
import {
  ALL_WORKERS,
  createWorld,
  linesWith,
  type SentMessage,
  sendWager,
  startWorkersApp,
  type World,
  waitForStatus,
} from './support.ts';

// Balances and amounts these tests expect: no log line may hold them.
markSensitiveAmount('25.00', '50.00', '75.00', '125.00');

// A REFUND undone by a PROCESSED ROLLBACK, delivered by the wager queue: the WIN of the BET that
// follows is processed, whether the consumer applies it or the reference worker settles it after
// it waited for the BET.

/** The consumer and the outbox publisher, without the reference worker: a waiting WIN stays put. */
const WITHOUT_REFERENCE_WORKER = workersOptions({
  consumer: ALL_WORKERS.consumer,
  outboxPublisher: ALL_WORKERS.outboxPublisher,
  maxFailureDelayMs: ALL_WORKERS.maxFailureDelayMs,
});

const TIMEOUT_MS = 60_000;

describe('a BET whose REFUND a ROLLBACK undid, over the wager queue', () => {
  let world: World;
  /** The first instance, without the reference worker; the second one starts in the last test. */
  let first: ApiContext;
  const started: ApiContext[] = [];
  const open = new Set<ApiContext>();

  async function start(workers = ALL_WORKERS): Promise<ApiContext> {
    const ctx = await startWorkersApp(world, workers);
    started.push(ctx);
    open.add(ctx);
    return ctx;
  }

  async function close(ctx: ApiContext): Promise<void> {
    open.delete(ctx);
    await ctx.close();
  }

  beforeAll(async () => {
    world = await createWorld();
    world.secretAmounts.add('75.00');
    world.secretAmounts.add('125.00');
    first = await start(WITHOUT_REFERENCE_WORKER);
  });

  afterAll(async () => {
    try {
      for (const ctx of open) {
        await ctx.close();
      }
    } finally {
      await world?.close();
    }
  });

  /** A message of `kind` on `wallet` that references the transaction `reference` sent. */
  function referencing(
    wallet: WalletView,
    reference: SentMessage,
    kind: string,
    amount: string,
    externalTransactionId = `ext-${newId()}`,
  ): Promise<SentMessage> {
    return sendWager(world, wallet, {
      data: {
        externalTransactionId,
        kind,
        money: { amount, currency: 'BRL' },
        referenceExternalTransactionId: reference.message.data.externalTransactionId,
      },
    });
  }

  /** The WIN is processed against the BET: credited once, linked, with both events. */
  async function expectWinCredited(
    ctx: ApiContext,
    wallet: WalletView,
    win: SentMessage,
    bet: SentMessage,
    eventTypes: string[],
  ): Promise<void> {
    const settled = await waitForStatus(ctx, win.message, 'PROCESSED');
    const betView = await waitForStatus(ctx, bet.message, 'PROCESSED');
    expect(settled).toMatchObject({
      kind: 'WIN',
      balance: { amount: '125.00', currency: 'BRL' },
      referenceTransactionId: betView.transactionId,
    });
    const winId = String(settled.transactionId);
    const entries = await ledgerOf(ctx.db, wallet.id);
    expect(entries.map((entry) => [entry.direction, entry.amount])).toEqual([
      ['CREDIT', '100.00'],
      ['DEBIT', '25.00'],
      ['CREDIT', '25.00'],
      ['DEBIT', '25.00'],
      ['CREDIT', '50.00'],
    ]);
    expect(entries.at(-1)?.transactionId).toBe(winId);
    expect((await eventsOf(ctx.db, winId)).map((event) => event.eventType)).toEqual(eventTypes);
    expect((await ctx.api.get(`/wallets/${wallet.id}`)).body).toMatchObject({
      balance: { amount: '125.00', currency: 'BRL' },
      version: 5,
    });
    await expectWalletIntact(ctx.db, wallet.id);
  }

  it(
    'applies BET, REFUND, ROLLBACK of the REFUND and then a WIN of the BET, in the group order',
    async () => {
      const ctx = first;
      const wallet = await openWalletViaApi(ctx, '100.00');

      const bet = await sendWager(world, wallet);
      const refund = await referencing(wallet, bet, 'REFUND', '25.00');
      const undo = await referencing(wallet, refund, 'ROLLBACK', '25.00');
      const win = await referencing(wallet, bet, 'WIN', '50.00');

      for (const sent of [bet, refund, undo]) {
        await waitForStatus(ctx, sent.message, 'PROCESSED');
      }
      await expectWinCredited(ctx, wallet, win, bet, [
        'WagerTransactionProcessed',
        'WalletBalanceChanged',
      ]);
      await waitUntilEmpty(world.queues, 'queue');
      expect(await world.queues.counts('dlq')).toEqual({ visible: 0, notVisible: 0 });
      expect(
        linesWith(ctx, 'queue message handled', { brokerMessageId: win.brokerMessageId }),
      ).toEqual([
        expect.objectContaining({ level: 'info', disposition: 'ACK', reason: 'PROCESSED' }),
      ]);
    },
    TIMEOUT_MS,
  );

  it(
    'settles a WIN that arrived before its BET once the BET, its REFUND and the ROLLBACK of it are in',
    async () => {
      const wallet = await openWalletViaApi(first, '100.00');
      const betId = `bet-${newId()}`;

      // The WIN first: its BET does not exist yet, and no reference worker runs to settle it.
      const win = await sendWager(world, wallet, {
        data: {
          kind: 'WIN',
          money: { amount: '50.00', currency: 'BRL' },
          referenceExternalTransactionId: betId,
        },
      });
      await waitForStatus(first, win.message, 'PENDING_REFERENCE');
      const bet = await sendWager(world, wallet, { data: { externalTransactionId: betId } });
      const refund = await referencing(wallet, bet, 'REFUND', '25.00');
      const undo = await referencing(wallet, refund, 'ROLLBACK', '25.00');
      for (const sent of [bet, refund, undo]) {
        await waitForStatus(first, sent.message, 'PROCESSED');
      }
      await waitUntilEmpty(world.queues, 'queue');
      expect((await waitForStatus(first, win.message, 'PENDING_REFERENCE')).attempts).toBe(0);
      await close(first);

      // The same service started with its reference worker, over the same database and queues.
      const second = await start(ALL_WORKERS);

      await expectWinCredited(second, wallet, win, bet, [
        'WagerTransactionPendingReference',
        'WagerTransactionProcessed',
        'WalletBalanceChanged',
      ]);
      const settled = await waitForStatus(second, win.message, 'PROCESSED');
      expect(
        linesWith(second, 'pending reference handled', {
          transactionId: settled.transactionId,
          outcome: 'PROCESSED',
        }),
      ).toEqual([expect.objectContaining({ level: 'info', status: 'PROCESSED' })]);
      expect(await world.queues.counts('dlq')).toEqual({ visible: 0, notVisible: 0 });
    },
    TIMEOUT_MS,
  );

  it('logs nothing sensitive and leaves every wallet consistent', async () => {
    for (const ctx of started) {
      expect(expectNoSensitiveLogs(ctx)).toBeGreaterThan(0);
    }
    const last = started.at(-1);
    if (last === undefined) {
      throw new Error('no application was started');
    }
    expect(await expectEveryWalletConsistent(last)).toBe(2);
  });
});
