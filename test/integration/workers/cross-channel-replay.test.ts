import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  type ApiContext,
  counter,
  debitCount,
  expectEveryWalletConsistent,
  expectNoSensitiveLogs,
  openWalletViaApi,
  storedTransactions,
  submit,
} from '../api/support.ts';
import { attributesOf, receiveAll, waitUntilEmpty } from '../consumer/support.ts';
import { newId } from '../support/fixtures.ts';
import { markSensitiveAmount, markSensitiveText } from '../support/log-hygiene.ts';
import { pollUntil } from '../support/poll.ts';
import { wagerMessage } from '../support/wager-messages.ts';
import { createWorld, linesWith, startWorkersApp, type World } from './support.ts';

markSensitiveAmount('75.00');

// Sections 9 and 10: the queue reuses the use case of the API, so one operation sent over HTTP and
// then on the queue with the same Idempotency-Key is one transaction, and the queue copy is a
// replay, a space inside the key included. A key outside printable ASCII is refused by both
// channels instead of becoming two keys.

const KEY_RULE =
  'must contain only printable ASCII characters (0x20 to 0x7E), with no space at either end';

describe('the same operation over HTTP and then on the queue', () => {
  let world: World;
  let ctx: ApiContext;
  let walletsOpened = 0;

  function openWallet() {
    walletsOpened += 1;
    return openWalletViaApi(ctx, '100.00');
  }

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

  it.each([
    ['its key', 'ext'],
    // The key {providerId}:{externalTransactionId} of an external id with a space.
    ['its key with a space inside', 'ext id'],
  ])(
    'is answered on the queue as a replay of the HTTP transaction under %s, debiting once',
    async (_label, prefix) => {
      const wallet = await openWallet();
      const message = wagerMessage(wallet, {
        data: { externalTransactionId: `${prefix}-${newId()}` },
      });
      const { idempotencyKey, ...body } = message.data;
      world.secretTexts.add(idempotencyKey).add(wallet.playerId);

      const answered = await submit(ctx, { key: idempotencyKey, body });
      expect([answered.status, answered.body.status, answered.body.idempotentReplay]).toEqual([
        200,
        'PROCESSED',
        false,
      ]);
      const replaysBefore = counter(ctx, 'wager_transactions_total', {
        status: 'PROCESSED',
        replay: 'true',
      });

      const brokerMessageId = await world.queues.send(JSON.stringify(message), {
        groupId: wallet.id,
      });
      await waitUntilEmpty(world.queues, 'queue');
      const [handled] = await pollUntil('the queue copy handled', async () => {
        const lines = linesWith(ctx, 'wager transaction handled', { messageId: message.messageId });
        return lines.length > 0 ? lines : undefined;
      });

      expect(handled).toMatchObject({
        transactionId: answered.body.transactionId,
        outcome: 'RESULT',
        status: 'PROCESSED',
        idempotentReplay: true,
      });
      expect(linesWith(ctx, 'queue message handled', { brokerMessageId })).toEqual([
        expect.objectContaining({ disposition: 'ACK', reason: 'PROCESSED' }),
      ]);
      expect(
        counter(ctx, 'wager_transactions_total', { status: 'PROCESSED', replay: 'true' }) -
          replaysBefore,
      ).toBe(1);
      expect(await debitCount(ctx, wallet.id)).toBe(1);
      expect((await storedTransactions(ctx, wallet.id)).map((row) => row.id)).toEqual([
        String(answered.body.transactionId),
      ]);
      expect((await ctx.api.get(`/wallets/${wallet.id}`)).body.balance).toEqual({
        amount: '75.00',
        currency: 'BRL',
      });
      expect(await world.queues.counts('dlq')).toEqual({ visible: 0, notVisible: 0 });
    },
  );

  it('is refused by both channels when the key is outside printable ASCII, recording nothing', async () => {
    const wallet = await openWallet();
    const message = wagerMessage(wallet);
    message.data.idempotencyKey = `${message.data.idempotencyKey}-ç`;
    const { idempotencyKey, ...body } = message.data;
    world.secretTexts.add(idempotencyKey).add(wallet.playerId);
    markSensitiveText(idempotencyKey);

    // fetch refuses a header value outside latin1 but sends this one, as the latin1 byte E7.
    const answered = await submit(ctx, { key: idempotencyKey, body });
    expect(answered.status).toBe(400);
    expect(answered.body.code).toBe('INVALID_REQUEST');
    expect(answered.body.details).toEqual([{ field: 'Idempotency-Key', message: KEY_RULE }]);

    const brokerMessageId = await world.queues.send(JSON.stringify(message), {
      groupId: wallet.id,
    });
    const [copy] = await receiveAll(world.queues, 'dlq', 1);

    expect(attributesOf(copy ?? {})).toMatchObject({
      deadLetterReason: 'INVALID_MESSAGE',
      deadLetterDetail: `data.idempotencyKey: ${KEY_RULE}`,
      sourceMessageId: brokerMessageId,
    });
    expect(await storedTransactions(ctx, wallet.id)).toEqual([]);
    expect(await debitCount(ctx, wallet.id)).toBe(0);
  });

  it('logs nothing sensitive and leaves every wallet consistent', async () => {
    expect(expectNoSensitiveLogs(ctx)).toBeGreaterThan(0);
    expect(await expectEveryWalletConsistent(ctx)).toBe(walletsOpened);
  });
});
