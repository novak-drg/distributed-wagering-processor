import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  type ApiContext,
  expectEveryWalletConsistent,
  expectNoSensitiveLogs,
  openWalletViaApi,
} from '../api/support.ts';
import { waitUntilEmpty } from '../consumer/support.ts';
import { drainEvents, idsByGroup } from '../outbox/support.ts';
import { newId } from '../support/fixtures.ts';
import { markSensitiveAmount } from '../support/log-hygiene.ts';
import { ledgerOf, transactionsOf } from '../wagering-application/support.ts';
import {
  createWorld,
  linesWith,
  outboxIdsOfWallet,
  sendWager,
  startWorkersApp,
  type World,
  waitForStatus,
  waitUntilOutboxPublished,
} from './support.ts';

// Balances and amounts these tests expect: no log line may hold them.
markSensitiveAmount('10.00', '25.00');

// A REFUND and a ROLLBACK delivered by the queue before the BETs they reverse: both wait as
// PENDING_REFERENCE, and the reference worker of the application settles them once the BETs exist.

describe('a reversal delivered before its reference', () => {
  let world: World;
  let ctx: ApiContext;

  beforeAll(async () => {
    world = await createWorld();
    try {
      ctx = await startWorkersApp(world);
    } catch (error) {
      await world.close();
      throw error;
    }
  });

  afterAll(async () => {
    try {
      await ctx?.close();
    } finally {
      await world?.close();
    }
  });

  it('waits, then is settled by the worker, and its events go out in the wallet order', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    const firstBet = `bet-${newId()}`;
    const secondBet = `bet-${newId()}`;
    const amounts = { first: '25.00', second: '10.00' };

    // One group, in this order: both reversals arrive before the BETs they reference.
    const refund = await sendWager(world, wallet, {
      data: {
        kind: 'REFUND',
        referenceExternalTransactionId: firstBet,
        money: { amount: amounts.first, currency: 'BRL' },
      },
    });
    const rollback = await sendWager(world, wallet, {
      data: {
        kind: 'ROLLBACK',
        referenceExternalTransactionId: secondBet,
        money: { amount: amounts.second, currency: 'BRL' },
      },
    });
    await waitForStatus(ctx, refund.message, 'PENDING_REFERENCE');
    await waitForStatus(ctx, rollback.message, 'PENDING_REFERENCE');

    const bets = [
      await sendWager(world, wallet, {
        data: {
          externalTransactionId: firstBet,
          money: { amount: amounts.first, currency: 'BRL' },
        },
      }),
      await sendWager(world, wallet, {
        data: {
          externalTransactionId: secondBet,
          money: { amount: amounts.second, currency: 'BRL' },
        },
      }),
    ];
    for (const bet of bets) {
      await waitForStatus(ctx, bet.message, 'PROCESSED');
    }

    const settledRefund = await waitForStatus(ctx, refund.message, 'PROCESSED');
    const settledRollback = await waitForStatus(ctx, rollback.message, 'PROCESSED');
    await waitUntilEmpty(world.queues, 'queue');

    // Both BETs debited, both reversals credited back: the balance is where it started.
    const walletNow = await ctx.api.get(`/wallets/${wallet.id}`);
    expect(walletNow.body.balance).toEqual({ amount: '100.00', currency: 'BRL' });
    const stored = await transactionsOf(ctx.db, wallet.id);
    expect(stored.map((row) => [row.kind, row.status])).toEqual([
      ['REFUND', 'PROCESSED'],
      ['ROLLBACK', 'PROCESSED'],
      ['BET', 'PROCESSED'],
      ['BET', 'PROCESSED'],
    ]);
    // One entry each: the opening and both reversals credit, both BETs debit.
    const directions = Object.fromEntries(
      (await ledgerOf(ctx.db, wallet.id)).map((entry) => [entry.transactionId, entry.direction]),
    );
    const idOf = (kind: string): string[] =>
      stored.filter((row) => row.kind === kind).map((row) => row.id);
    expect(Object.keys(directions)).toHaveLength(5);
    for (const id of [...idOf('REFUND'), ...idOf('ROLLBACK')]) {
      expect(directions[id]).toBe('CREDIT');
    }
    for (const id of idOf('BET')) {
      expect(directions[id]).toBe('DEBIT');
    }

    // The worker settled them, once each; the queue carried no new message for them.
    for (const settled of [settledRefund, settledRollback]) {
      expect(
        linesWith(ctx, 'pending reference handled', {
          transactionId: settled.transactionId,
          outcome: 'PROCESSED',
        }),
      ).toEqual([expect.objectContaining({ level: 'info', status: 'PROCESSED' })]);
    }

    // The publisher sent the events of the wallet in the order they were recorded.
    await waitUntilOutboxPublished(ctx.db);
    const events = await drainEvents(world.queues);
    const recorded = await outboxIdsOfWallet(ctx.db, wallet.id);
    expect(idsByGroup(events).get(wallet.id)).toEqual(recorded);
    const reversalTypes = events
      .filter((event) => event.body.data.transactionId === settledRefund.transactionId)
      .map((event) => event.eventType);
    expect(reversalTypes).toEqual([
      'WagerTransactionPendingReference',
      'WagerTransactionProcessed',
      'WalletBalanceChanged',
    ]);
    expect(await world.queues.counts('dlq')).toEqual({ visible: 0, notVisible: 0 });
  });

  it('logs nothing sensitive and leaves every wallet consistent', async () => {
    expect(expectNoSensitiveLogs(ctx)).toBeGreaterThan(0);
    expect(await expectEveryWalletConsistent(ctx)).toBe(1);
  });
});
