import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  type ApiContext,
  expectEveryWalletConsistent,
  expectNoSensitiveLogs,
  money,
  openWalletViaApi,
  type WalletView,
} from '../api/support.ts';
import { waitUntilEmpty } from '../consumer/support.ts';
import { markSensitiveAmount } from '../support/log-hygiene.ts';
import { pollUntil } from '../support/poll.ts';
import { expectWalletIntact, ledgerOf } from '../wagering-application/support.ts';
import {
  createWorld,
  linesWith,
  type SentMessage,
  sendWager,
  startWorkersApp,
  type World,
} from './support.ts';

// Balances and amounts these tests expect: no log line may hold them.
markSensitiveAmount('25.00', '50.00', '75.00', '125.00', '150.00');

// A paid round cancelled by the provider over the wager queue: a BET of 25.00 over 100.00, a WIN
// of 50.00 and then one ROLLBACK for each, all in the wallet's message group. Each ROLLBACK reverts
// the transaction it names, so the wallet ends at the balance before the BET in either order.

const TIMEOUT_MS = 60_000;

describe('a paid round cancelled over the wager queue', () => {
  let world: World;
  let ctx: ApiContext;

  beforeAll(async () => {
    world = await createWorld();
    world.secretAmounts.add('75.00');
    world.secretAmounts.add('125.00');
    world.secretAmounts.add('150.00');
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

  /** A message of `kind` on `wallet` that references the transaction `reference` sent. */
  function referencing(
    wallet: WalletView,
    reference: SentMessage,
    kind: string,
    amount: string,
  ): Promise<SentMessage> {
    return sendWager(world, wallet, {
      data: {
        kind,
        money: { amount, currency: 'BRL' },
        referenceExternalTransactionId: reference.message.data.externalTransactionId,
      },
    });
  }

  /** The transaction of `sent` as the lookup by provider and external id answers it. */
  async function lookup(sent: SentMessage): Promise<Record<string, unknown>> {
    const { providerId, externalTransactionId } = sent.message.data;
    const response = await ctx.api.get(
      `/providers/${providerId}/wagering/transactions/${externalTransactionId}`,
    );
    expect(response.status).toBe(200);
    return response.body;
  }

  it.each([
    ['the ROLLBACK of the BET first', 'BET', '150.00', ['CREDIT', '25.00'], ['DEBIT', '50.00']],
    ['the ROLLBACK of the WIN first', 'WIN', '75.00', ['DEBIT', '50.00'], ['CREDIT', '25.00']],
  ] as const)(
    'ends at the balance before the BET with %s in the same group',
    async (_label, first, halfway, firstEntry, secondEntry) => {
      const wallet = await openWalletViaApi(ctx, '100.00');

      const bet = await sendWager(world, wallet);
      const win = await referencing(wallet, bet, 'WIN', '50.00');
      const rollbacks: SentMessage[] = [];
      for (const target of first === 'BET' ? [bet, win] : [win, bet]) {
        rollbacks.push(
          await referencing(wallet, target, 'ROLLBACK', target === bet ? '25.00' : '50.00'),
        );
      }

      // The consumer deletes a message only after its decision commits: an empty queue means
      // every one of the four was decided.
      await waitUntilEmpty(world.queues, 'queue');
      expect(await world.queues.counts('dlq')).toEqual({ visible: 0, notVisible: 0 });
      const views = await Promise.all([bet, win, ...rollbacks].map((sent) => lookup(sent)));
      expect(views.map((view) => [view.kind, view.status, view.failureCode, view.balance])).toEqual(
        [
          ['BET', 'PROCESSED', undefined, money('75.00')],
          ['WIN', 'PROCESSED', undefined, money('125.00')],
          ['ROLLBACK', 'PROCESSED', undefined, money(halfway)],
          ['ROLLBACK', 'PROCESSED', undefined, money('100.00')],
        ],
      );
      // The opening, the BET, the WIN and the two reversals.
      const entries = await ledgerOf(ctx.db, wallet.id);
      expect(entries.map((entry) => [entry.direction, entry.amount])).toEqual([
        ['CREDIT', '100.00'],
        ['DEBIT', '25.00'],
        ['CREDIT', '50.00'],
        [...firstEntry],
        [...secondEntry],
      ]);
      expect((await ctx.api.get(`/wallets/${wallet.id}`)).body).toMatchObject({
        balance: { amount: '100.00', currency: 'BRL' },
        version: 5,
      });
      await expectWalletIntact(ctx.db, wallet.id);
      // Logged right after the delete that emptied the queue, so read last.
      const handled = await pollUntil(
        'both ROLLBACKs logged as handled',
        async () => {
          const lines = rollbacks.flatMap((sent) =>
            linesWith(ctx, 'queue message handled', { brokerMessageId: sent.brokerMessageId }),
          );
          return lines.length === rollbacks.length ? lines : undefined;
        },
        { timeoutMs: 5_000, intervalMs: 20 },
      );
      expect(handled).toEqual(
        rollbacks.map(() =>
          expect.objectContaining({ level: 'info', disposition: 'ACK', reason: 'PROCESSED' }),
        ),
      );
    },
    TIMEOUT_MS,
  );

  it('logs nothing sensitive and leaves every wallet consistent', async () => {
    expect(expectNoSensitiveLogs(ctx)).toBeGreaterThan(0);
    expect(await expectEveryWalletConsistent(ctx)).toBe(2);
  });
});
