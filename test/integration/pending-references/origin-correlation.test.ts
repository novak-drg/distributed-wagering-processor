import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  type ApiContext,
  bet,
  CORRELATION_ID,
  expectEveryWalletConsistent,
  expectNoSensitiveLogs,
  openWalletViaApi,
  submit,
} from '../api/support.ts';
import { newId } from '../support/fixtures.ts';
import { pollUntil } from '../support/poll.ts';
import { eventsOf } from '../wagering-application/support.ts';
import {
  createWorld,
  linesWith,
  sendWager,
  startWorkersApp,
  type World,
  waitForStatus,
} from '../workers/support.ts';

// The whole application, its reference worker included. A transaction that waits for its reference
// keeps the correlation id of the request that stored it, so the resolution the worker writes later
// (its log line and its events) can be found by that id: from an HTTP request and from a message.

describe('the resolution of a waiting transaction', () => {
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

  /** Waits for the worker to settle `transactionId`, then checks its line and its events. */
  async function expectResolvedUnder(transactionId: string, correlationId: string): Promise<void> {
    await pollUntil(
      `transaction ${transactionId} settled by the worker`,
      async () => {
        const [row] = await ctx.db.sql<{ status: string }>(
          'SELECT status FROM wager_transactions WHERE id = ?',
          [transactionId],
        );
        return row?.status === 'PROCESSED' ? true : undefined;
      },
      { timeoutMs: 20_000, intervalMs: 50 },
    );
    expect(
      linesWith(ctx, 'pending reference handled', { transactionId, outcome: 'PROCESSED' }),
    ).toEqual([expect.objectContaining({ correlationId })]);
    expect(
      (await eventsOf(ctx.db, transactionId)).map((event) => [
        event.eventType,
        event.payload.correlationId,
      ]),
    ).toEqual([
      ['WagerTransactionPendingReference', correlationId],
      ['WagerTransactionProcessed', correlationId],
      ['WalletBalanceChanged', correlationId],
    ]);
  }

  it('carries the x-correlation-id of the HTTP request that stored it', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    const correlationId = `origin-http-${newId()}`;
    const betId = `ext-${newId()}`;

    const waiting = await submit(
      ctx,
      bet(ctx, wallet, '25.00', { kind: 'REFUND', referenceExternalTransactionId: betId }),
      { [CORRELATION_ID]: correlationId },
    );
    expect(waiting.status).toBe(202);
    expect(waiting.body.status).toBe('PENDING_REFERENCE');
    // The reference arrives in a request of its own, under another correlation id.
    const placed = await submit(ctx, bet(ctx, wallet, '25.00', { externalTransactionId: betId }), {
      [CORRELATION_ID]: `other-${newId()}`,
    });
    expect(placed.body.status).toBe('PROCESSED');

    await expectResolvedUnder(String(waiting.body.transactionId), correlationId);
  });

  it('carries the correlationId attribute of the message that stored it', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    const correlationId = `origin-queue-${newId()}`;
    const betId = `ext-${newId()}`;
    const money = { amount: '25.00', currency: 'BRL' };

    const refund = await sendWager(
      world,
      wallet,
      { data: { kind: 'REFUND', referenceExternalTransactionId: betId, money } },
      { correlationId },
    );
    const waiting = await waitForStatus(ctx, refund.message, 'PENDING_REFERENCE');
    const placed = await sendWager(
      world,
      wallet,
      { data: { externalTransactionId: betId, money } },
      { correlationId: `other-${newId()}` },
    );
    await waitForStatus(ctx, placed.message, 'PROCESSED');

    await expectResolvedUnder(String(waiting.transactionId), correlationId);
  });

  it('logs nothing sensitive and leaves every wallet consistent', async () => {
    expect(expectNoSensitiveLogs(ctx)).toBeGreaterThan(0);
    expect(await expectEveryWalletConsistent(ctx)).toBe(2);
  });
});
