import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  type ApiContext,
  counter,
  debitCount,
  expectEveryWalletConsistent,
  expectNoSensitiveLogs,
  openWalletViaApi,
  storedTransactions,
} from '../api/support.ts';
import { waitUntilEmpty } from '../consumer/support.ts';
import { drainEvents, outboxRows } from '../outbox/support.ts';
import { newId } from '../support/fixtures.ts';
import { markSensitiveAmount } from '../support/log-hygiene.ts';
import {
  createWorld,
  linesWith,
  sendWager,
  startWorkersApp,
  type World,
  waitForStatus,
  waitUntilOutboxPublished,
} from './support.ts';

// Balances and amounts these tests expect: no log line may hold them.
markSensitiveAmount('75.00', '115.00');

// The application as it runs in the Compose file, workers included: a wallet opened over HTTP, a
// message on the wager queue, the transaction read back over HTTP and its events on the events queue.

describe('the application with its workers', () => {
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

  it('starts every worker with the application', () => {
    expect(linesWith(ctx, 'workers started')).toEqual([
      expect.objectContaining({
        level: 'info',
        consumer: true,
        outboxPublisher: true,
        pendingReferences: true,
      }),
    ]);
  });

  it('applies a message from the queue and publishes its events on the events queue', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    const correlationId = `e2e-${newId()}`;
    const { message, brokerMessageId } = await sendWager(world, wallet, {}, { correlationId });

    const transaction = await waitForStatus(ctx, message, 'PROCESSED');
    expect(transaction).toMatchObject({ walletId: wallet.id, kind: 'BET', status: 'PROCESSED' });
    const walletNow = await ctx.api.get(`/wallets/${wallet.id}`);
    expect(walletNow.body.balance).toEqual({ amount: '75.00', currency: 'BRL' });
    await waitUntilEmpty(world.queues, 'queue');
    expect(await world.queues.counts('dlq')).toEqual({ visible: 0, notVisible: 0 });

    // Every committed event reaches the events queue once, with the outbox payload as its body.
    await waitUntilOutboxPublished(ctx.db);
    const rows = await outboxRows(ctx.db);
    const events = await drainEvents(world.queues);
    expect(events.map((event) => event.body.eventId).sort()).toEqual(
      rows.map((row) => row.id).sort(),
    );
    const payloads = new Map(rows.map((row) => [row.id, row.payload]));
    for (const event of events) {
      expect(payloads.get(event.body.eventId)).toEqual(event.body);
    }
    const ofTransaction = events.filter(
      (event) => event.body.data.transactionId === transaction.transactionId,
    );
    expect(ofTransaction.map((event) => event.eventType)).toEqual([
      'WagerTransactionProcessed',
      'WalletBalanceChanged',
    ]);
    for (const event of ofTransaction) {
      expect(event).toMatchObject({ groupId: wallet.id, correlationId });
      expect(event.body).toMatchObject({ correlationId, causationId: message.messageId });
    }

    // The two lines of the message carry the five fields between them, under one correlationId.
    expect(linesWith(ctx, 'queue message handled', { brokerMessageId })).toEqual([
      expect.objectContaining({
        level: 'info',
        correlationId,
        messageId: message.messageId,
        receiveCount: 1,
        disposition: 'ACK',
        reason: 'PROCESSED',
      }),
    ]);
    expect(linesWith(ctx, 'wager transaction handled', { messageId: message.messageId })).toEqual([
      expect.objectContaining({
        correlationId,
        transactionId: transaction.transactionId,
        walletId: wallet.id,
        providerId: message.data.providerId,
        outcome: 'RESULT',
        status: 'PROCESSED',
      }),
    ]);
  });

  it('applies a message the broker delivered twice once: the inbox deduplicates', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    const duplicatesBefore = counter(ctx, 'duplicate_deliveries_total');

    // The same body twice, each with a deduplication id of its own, so the broker delivers both.
    const { message } = await sendWager(world, wallet);
    await world.queues.send(JSON.stringify(message), { groupId: wallet.id });
    await waitUntilEmpty(world.queues, 'queue');

    expect(counter(ctx, 'duplicate_deliveries_total') - duplicatesBefore).toBe(1);
    expect(await debitCount(ctx, wallet.id)).toBe(1);
    expect((await storedTransactions(ctx, wallet.id)).map((row) => row.status)).toEqual([
      'PROCESSED',
    ]);
    expect(
      linesWith(ctx, 'queue message handled', { messageId: message.messageId }).map(
        (line) => line.reason,
      ),
    ).toEqual(['PROCESSED', 'DUPLICATE_DELIVERY']);
    expect(await world.queues.counts('dlq')).toEqual({ visible: 0, notVisible: 0 });
  });

  it('acks a REFUND of a settled BET as a business rejection, moving nothing', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    const placed = await sendWager(world, wallet);
    await waitForStatus(ctx, placed.message, 'PROCESSED');
    const win = await sendWager(world, wallet, {
      data: {
        kind: 'WIN',
        money: { amount: '40.00', currency: 'BRL' },
        referenceExternalTransactionId: placed.message.data.externalTransactionId,
      },
    });
    await waitForStatus(ctx, win.message, 'PROCESSED');
    world.secretAmounts.add('115.00');
    const before = await ctx.api.get(`/wallets/${wallet.id}`);

    const refund = await sendWager(world, wallet, {
      data: {
        kind: 'REFUND',
        referenceExternalTransactionId: placed.message.data.externalTransactionId,
      },
    });

    const transaction = await waitForStatus(ctx, refund.message, 'REJECTED');
    expect(transaction).toMatchObject({
      kind: 'REFUND',
      failureCode: 'REFERENCE_ALREADY_SETTLED',
      balance: { amount: '115.00', currency: 'BRL' },
    });
    await waitUntilEmpty(world.queues, 'queue');
    expect(await world.queues.counts('dlq')).toEqual({ visible: 0, notVisible: 0 });
    expect(
      linesWith(ctx, 'queue message handled', { brokerMessageId: refund.brokerMessageId }),
    ).toEqual([expect.objectContaining({ level: 'info', disposition: 'ACK', reason: 'REJECTED' })]);
    expect((await ctx.api.get(`/wallets/${wallet.id}`)).body).toEqual(before.body);
    const rejected = await ctx.db.sql<{ event_type: string }>(
      `SELECT event_type FROM outbox_messages WHERE payload -> 'data' ->> 'transactionId' = ?`,
      [String(transaction.transactionId)],
    );
    expect(rejected).toEqual([{ event_type: 'WagerTransactionRejected' }]);
  });

  it('logs nothing sensitive and leaves every wallet consistent', async () => {
    expect(expectNoSensitiveLogs(ctx)).toBeGreaterThan(0);
    expect(await expectEveryWalletConsistent(ctx)).toBe(3);
  });
});
