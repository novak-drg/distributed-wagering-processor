import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createServer } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import { Money } from '../../../src/shared/money.ts';
import { computePayloadHash } from '../../../src/wagering/application/payload-hash.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import { insertTransaction, newId } from '../support/fixtures.ts';
import { markSensitiveAmount, markSensitiveText } from '../support/log-hygiene.ts';
import { expectWalletIntact } from '../wagering-application/support.ts';
import {
  type ApiContext,
  bet,
  counter,
  debitCount,
  expectEveryWalletConsistent,
  expectNoSensitiveLogs,
  IDEMPOTENCY_KEY,
  type JsonBody,
  money,
  openWalletViaApi,
  PROVIDER,
  rowCounts,
  type Submission,
  secretAmounts,
  startApi,
  storedTransactions,
  submit,
  type WalletView,
} from './support.ts';

// Balances and amounts these tests expect: no log line may hold them.
markSensitiveAmount('99999999999999999.99');

// POST /wagering/transactions and the two transaction lookups through the real application: every
// result status (200, 202, and 422 for a rejection or a recorded failure), replay with the same
// body and status, the idempotency conflicts, and each 400 and 404 the code can produce for them.

let ctx: ApiContext;

beforeAll(async () => {
  ctx = await startApi();
});

afterAll(async () => {
  await ctx?.close();
});

/**
 * Writes `request` as raw bytes on a TCP connection and returns the response: fetch merges a
 * repeated header into one, so a request with a header sent twice has to be written by hand.
 */
function sendRaw(port: number, request: string): Promise<{ status: number; body: JsonBody }> {
  return new Promise((resolve, reject) => {
    let received = '';
    const socket = connect(port, '127.0.0.1', () => socket.write(request));
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      received += chunk;
    });
    socket.on('error', reject);
    socket.on('close', () => {
      const [head = '', body = ''] = received.split('\r\n\r\n');
      const status = Number(head.split(' ')[1]);
      resolve({ status, body: body === '' ? {} : (JSON.parse(body) as JsonBody) });
    });
  });
}

/** A POST /wagering/transactions with `keys` as separate Idempotency-Key header lines. */
function rawSubmission(body: JsonBody, keys: readonly string[]): string {
  const json = JSON.stringify(body);
  return [
    'POST /wagering/transactions HTTP/1.1',
    'Host: 127.0.0.1',
    'Content-Type: application/json',
    `Content-Length: ${Buffer.byteLength(json)}`,
    ...keys.map((key) => `${IDEMPOTENCY_KEY}: ${key}`),
    'Connection: close',
    '',
    json,
  ].join('\r\n');
}

/** Sends the submission twice; the second answer is the first with idempotentReplay: true. */
async function expectReplay(submission: Submission, first: { status: number; body: JsonBody }) {
  const before = await rowCounts(ctx);
  const again = await submit(ctx, submission);
  expect(again.status).toBe(first.status);
  expect(again.body).toEqual({ ...first.body, idempotentReplay: true });
  expect(await rowCounts(ctx)).toEqual(before);
}

describe('POST /wagering/transactions: results', () => {
  it('applies the section 9 example: a 25.00 BET over 1000.00 answers 200 with 975.00', async () => {
    const wallet = await openWalletViaApi(ctx, '1000.00');
    const submission = bet(ctx, wallet, '25.00');
    secretAmounts(ctx, '975.00');

    const response = await submit(ctx, submission);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      transactionId: expect.any(String),
      status: 'PROCESSED',
      balance: money('975.00'),
      idempotentReplay: false,
    });
    expect(await debitCount(ctx, wallet.id)).toBe(1);
    await expectReplay(submission, response);
  });

  it('replays the balance observed then, not the current one', async () => {
    const wallet = await openWalletViaApi(ctx, '200.00');
    const first = bet(ctx, wallet, '50.00');
    const response = await submit(ctx, first);
    await submit(ctx, bet(ctx, wallet, '30.00'));
    secretAmounts(ctx, '150.00', '120.00');

    const again = await submit(ctx, first);

    expect(response.body.balance).toEqual(money('150.00'));
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ ...response.body, idempotentReplay: true });
  });

  it('answers a WIN, a LOSS and a ROLLBACK of a BET with 200', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    const placed = bet(ctx, wallet, '40.00');
    expect((await submit(ctx, placed)).body.balance).toEqual(money('60.00'));

    const win = await submit(
      ctx,
      bet(ctx, wallet, '15.00', {
        kind: 'WIN',
        referenceExternalTransactionId: placed.body.externalTransactionId,
      }),
    );
    const loss = await submit(ctx, bet(ctx, wallet, '5.00', { kind: 'LOSS' }));
    const otherBet = bet(ctx, wallet, '10.00');
    await submit(ctx, otherBet);
    const rollback = await submit(
      ctx,
      bet(ctx, wallet, '10.00', {
        kind: 'ROLLBACK',
        referenceExternalTransactionId: otherBet.body.externalTransactionId,
      }),
    );
    secretAmounts(ctx, '60.00', '75.00', '65.00');

    expect([win.status, win.body.status, win.body.balance]).toEqual([
      200,
      'PROCESSED',
      money('75.00'),
    ]);
    expect([loss.status, loss.body.status, loss.body.balance]).toEqual([
      200,
      'PROCESSED',
      money('75.00'),
    ]);
    expect([rollback.status, rollback.body.status, rollback.body.balance]).toEqual([
      200,
      'PROCESSED',
      money('75.00'),
    ]);
  });

  it('accepts a REFUND before its BET with 202 PENDING_REFERENCE and no balance', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    const refund = bet(ctx, wallet, '10.00', {
      kind: 'REFUND',
      referenceExternalTransactionId: `ext-${newId()}`,
    });

    const response = await submit(ctx, refund);

    expect(response.status).toBe(202);
    expect(response.body).toEqual({
      transactionId: expect.any(String),
      status: 'PENDING_REFERENCE',
      idempotentReplay: false,
    });
    await expectReplay(refund, response);
    const view = await ctx.api.get(`/wagering/transactions/${response.body.transactionId}`);
    expect(view.body).toMatchObject({
      status: 'PENDING_REFERENCE',
      referenceExternalTransactionId: refund.body.referenceExternalTransactionId,
      attempts: 0,
      nextAttemptAt: expect.any(String),
    });
    expect(view.body).not.toContainKey('balance');
    expect(view.body).not.toContainKey('processedAt');
  });

  it('rejects a BET over the balance with 422 INSUFFICIENT_FUNDS and the balance observed', async () => {
    const wallet = await openWalletViaApi(ctx, '30.00');
    const submission = bet(ctx, wallet, '30.01');

    const response = await submit(ctx, submission);

    expect(response.status).toBe(422);
    expect(response.body).toEqual({
      transactionId: expect.any(String),
      status: 'REJECTED',
      failureCode: 'INSUFFICIENT_FUNDS',
      balance: money('30.00'),
      idempotentReplay: false,
    });
    expect(await debitCount(ctx, wallet.id)).toBe(0);
    await expectReplay(submission, response);
  });

  it('rejects another player with 422 PLAYER_MISMATCH and no balance', async () => {
    const wallet = await openWalletViaApi(ctx, '30.00');
    const stranger = await openWalletViaApi(ctx, '1.00');

    const response = await submit(
      ctx,
      bet(ctx, { id: wallet.id, playerId: stranger.playerId }, '5.00'),
    );

    expect(response.status).toBe(422);
    expect(response.body).toEqual({
      transactionId: expect.any(String),
      status: 'REJECTED',
      failureCode: 'PLAYER_MISMATCH',
      idempotentReplay: false,
    });
  });

  it('rejects another currency with 422 CURRENCY_MISMATCH', async () => {
    const wallet = await openWalletViaApi(ctx, '30.00');

    const response = await submit(ctx, bet(ctx, wallet, '5.00', { money: money('5.00', 'USD') }));

    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({
      status: 'REJECTED',
      failureCode: 'CURRENCY_MISMATCH',
      balance: money('30.00'),
    });
  });

  it('rejects a second ROLLBACK of the same BET with 422 REFERENCE_ALREADY_REVERSED', async () => {
    const wallet = await openWalletViaApi(ctx, '30.00');
    const placed = bet(ctx, wallet, '10.00');
    await submit(ctx, placed);
    const reversal = (): Submission =>
      bet(ctx, wallet, '10.00', {
        kind: 'ROLLBACK',
        referenceExternalTransactionId: placed.body.externalTransactionId,
      });
    expect((await submit(ctx, reversal())).status).toBe(200);

    const response = await submit(ctx, reversal());

    expect(response.status).toBe(422);
    expect(response.body.failureCode).toBe('REFERENCE_ALREADY_REVERSED');
  });

  describe('a reversal of a BET a WIN or LOSS already settled', () => {
    /** A BET of 25.00 over 100.00 and `settlement` of it, both answered 200. */
    async function settledBet(
      wallet: WalletView,
      settlement: JsonBody,
    ): Promise<{ placed: Submission; settled: JsonBody }> {
      const placed = bet(ctx, wallet, '25.00');
      expect((await submit(ctx, placed)).status).toBe(200);
      const answer = await submit(
        ctx,
        bet(ctx, wallet, String((settlement.money as JsonBody).amount), {
          ...settlement,
          referenceExternalTransactionId: placed.body.externalTransactionId,
        }),
      );
      expect([answer.status, answer.body.status]).toEqual([200, 'PROCESSED']);
      return { placed, settled: answer.body };
    }

    function reversalOf(wallet: WalletView, kind: string, placed: Submission): Submission {
      return bet(ctx, wallet, '25.00', {
        kind,
        referenceExternalTransactionId: placed.body.externalTransactionId,
      });
    }

    async function ledgerOf(walletId: string): Promise<[string, string][]> {
      const rows = await ctx.db.sql<{ direction: string; amount: string }>(
        `SELECT direction, amount::text AS amount FROM wallet_ledger_entries
          WHERE wallet_id = ? ORDER BY wallet_version`,
        [walletId],
      );
      return rows.map((row) => [row.direction, row.amount]);
    }

    it.each([
      ['REFUND', 'WIN', '40.00', '115.00'],
      ['REFUND', 'LOSS', '25.00', '75.00'],
    ])(
      'rejects a %s after a %s with 422 REFERENCE_ALREADY_SETTLED, moving nothing',
      async (kind, settledBy, amount, balance) => {
        const wallet = await openWalletViaApi(ctx, '100.00');
        const { placed } = await settledBet(wallet, { kind: settledBy, money: money(amount) });
        secretAmounts(ctx, '75.00', balance);
        const reversal = reversalOf(wallet, kind, placed);
        const before = await rowCounts(ctx);

        const response = await submit(ctx, reversal);

        expect(response.status).toBe(422);
        expect(response.body).toEqual({
          transactionId: expect.any(String),
          status: 'REJECTED',
          failureCode: 'REFERENCE_ALREADY_SETTLED',
          balance: money(balance),
          idempotentReplay: false,
        });
        // One rejected transaction and its event; no balance, ledger or house movement.
        expect(await rowCounts(ctx)).toEqual({
          ...before,
          wager_transactions: (before.wager_transactions ?? 0) + 1,
          outbox_messages: (before.outbox_messages ?? 0) + 1,
        });
        const transactionId = String(response.body.transactionId);
        const view = await ctx.api.get(`/wagering/transactions/${transactionId}`);
        expect(view.body).toMatchObject({
          kind,
          status: 'REJECTED',
          failureCode: 'REFERENCE_ALREADY_SETTLED',
          referenceExternalTransactionId: placed.body.externalTransactionId,
        });
        expect(view.body).not.toContainKey('referenceTransactionId');
        const events = await ctx.db.sql<{ event_type: string; failure_code: string }>(
          `SELECT event_type, payload -> 'data' ->> 'failureCode' AS failure_code
           FROM outbox_messages WHERE payload -> 'data' ->> 'transactionId' = ?`,
          [transactionId],
        );
        expect(events).toEqual([
          { event_type: 'WagerTransactionRejected', failure_code: 'REFERENCE_ALREADY_SETTLED' },
        ]);
        expect((await ctx.api.get(`/wallets/${wallet.id}`)).body).toMatchObject({
          balance: money(balance),
          version: settledBy === 'WIN' ? 3 : 2,
        });
        await expectReplay(reversal, response);
      },
    );

    it.each(['REFUND', 'ROLLBACK'])(
      'processes a %s once the WIN was rolled back, and the round nets to zero',
      async (kind) => {
        const wallet = await openWalletViaApi(ctx, '100.00');
        const { placed, settled } = await settledBet(wallet, {
          kind: 'WIN',
          money: money('40.00'),
        });
        const win = await ctx.api.get(`/wagering/transactions/${String(settled.transactionId)}`);
        const undone = await submit(
          ctx,
          bet(ctx, wallet, '40.00', {
            kind: 'ROLLBACK',
            referenceExternalTransactionId: win.body.externalTransactionId,
          }),
        );
        expect([undone.status, undone.body.balance]).toEqual([200, money('75.00')]);

        const response = await submit(ctx, reversalOf(wallet, kind, placed));

        expect([response.status, response.body.status, response.body.balance]).toEqual([
          200,
          'PROCESSED',
          money('100.00'),
        ]);
        expect(await ledgerOf(wallet.id)).toEqual([
          ['CREDIT', '100.00'],
          ['DEBIT', '25.00'],
          ['CREDIT', '40.00'],
          ['DEBIT', '40.00'],
          ['CREDIT', '25.00'],
        ]);
        const reconciliation = await ctx.api.post(`/wallets/${wallet.id}/reconciliation`);
        expect(reconciliation.body).toMatchObject({
          consistent: true,
          storedBalance: money('100.00'),
        });
      },
    );

    // A provider cancels a paid round with one ROLLBACK per movement; each one reverts what it names.
    it.each([
      ['the WIN first', 'WIN', '75.00', ['DEBIT', '50.00'], ['CREDIT', '25.00']],
      ['the BET first', 'BET', '150.00', ['CREDIT', '25.00'], ['DEBIT', '50.00']],
    ] as const)(
      'cancels a paid round with the ROLLBACKs of its WIN and its BET, %s',
      async (_label, first, halfway, firstEntry, secondEntry) => {
        const wallet = await openWalletViaApi(ctx, '100.00');
        const { placed, settled } = await settledBet(wallet, {
          kind: 'WIN',
          money: money('50.00'),
        });
        secretAmounts(ctx, '75.00', '125.00', '150.00');
        const win = await ctx.api.get(`/wagering/transactions/${String(settled.transactionId)}`);
        const ofWin = bet(ctx, wallet, '50.00', {
          kind: 'ROLLBACK',
          referenceExternalTransactionId: win.body.externalTransactionId,
        });
        const ofBet = reversalOf(wallet, 'ROLLBACK', placed);
        const order = first === 'WIN' ? [ofWin, ofBet] : [ofBet, ofWin];

        const answers = [];
        for (const rollback of order) {
          answers.push(await submit(ctx, rollback));
        }

        expect(
          answers.map((answer) => [answer.status, answer.body.status, answer.body.balance]),
        ).toEqual([
          [200, 'PROCESSED', money(halfway)],
          [200, 'PROCESSED', money('100.00')],
        ]);
        // The opening, the BET, the WIN and the two reversals.
        expect(await ledgerOf(wallet.id)).toEqual([
          ['CREDIT', '100.00'],
          ['DEBIT', '25.00'],
          ['CREDIT', '50.00'],
          [...firstEntry],
          [...secondEntry],
        ]);
        expect((await ctx.api.get(`/wallets/${wallet.id}`)).body).toMatchObject({
          balance: money('100.00'),
          version: 5,
        });
        await expectWalletIntact(ctx.db, wallet.id);
      },
    );

    it('processes a ROLLBACK of the BET after a LOSS: the LOSS moved nothing', async () => {
      const wallet = await openWalletViaApi(ctx, '100.00');
      const { placed } = await settledBet(wallet, { kind: 'LOSS', money: money('25.00') });

      const response = await submit(ctx, reversalOf(wallet, 'ROLLBACK', placed));

      expect([response.status, response.body.status, response.body.balance]).toEqual([
        200,
        'PROCESSED',
        money('100.00'),
      ]);
      expect(await ledgerOf(wallet.id)).toEqual([
        ['CREDIT', '100.00'],
        ['DEBIT', '25.00'],
        ['CREDIT', '25.00'],
      ]);
    });

    it('still processes a second WIN of the same BET', async () => {
      const wallet = await openWalletViaApi(ctx, '100.00');
      const { placed } = await settledBet(wallet, { kind: 'WIN', money: money('40.00') });
      secretAmounts(ctx, '115.00', '125.00');

      const second = await submit(
        ctx,
        bet(ctx, wallet, '10.00', {
          kind: 'WIN',
          referenceExternalTransactionId: placed.body.externalTransactionId,
        }),
      );

      expect([second.status, second.body.status, second.body.balance]).toEqual([
        200,
        'PROCESSED',
        money('125.00'),
      ]);
    });
  });

  it('rejects a WIN past the largest balance with 422 BALANCE_LIMIT_EXCEEDED, moving nothing', async () => {
    const max = '99999999999999999.99';
    const wallet = await openWalletViaApi(ctx, max);
    const win = bet(ctx, wallet, '0.01', { kind: 'WIN' });

    const response = await submit(ctx, win);

    expect(response.status).toBe(422);
    expect(response.body).toEqual({
      transactionId: expect.any(String),
      status: 'REJECTED',
      failureCode: 'BALANCE_LIMIT_EXCEEDED',
      balance: money(max),
      idempotentReplay: false,
    });
    expect(await storedTransactions(ctx, wallet.id)).toEqual([
      {
        id: String(response.body.transactionId),
        status: 'REJECTED',
        failureCode: 'BALANCE_LIMIT_EXCEEDED',
      },
    ]);
    expect((await ctx.api.get(`/wallets/${wallet.id}`)).body).toMatchObject({
      balance: money(max),
      version: 1,
    });
    await expectReplay(win, response);
  });

  it('replays a transaction a worker recorded as FAILED with 422 and its failure code', async () => {
    const wallet = await openWalletViaApi(ctx, '30.00');
    const submission = bet(ctx, wallet, '7.00');
    const body = submission.body;
    // The row a worker leaves after giving up, with the hash the API computes for this body.
    await insertTransaction(ctx.db, {
      walletId: wallet.id,
      playerId: wallet.playerId,
      providerId: PROVIDER,
      externalTransactionId: String(body.externalTransactionId),
      idempotencyKey: submission.key,
      roundId: String(body.roundId),
      gameId: String(body.gameId),
      amount: '7.00',
      payloadHash: computePayloadHash({
        providerId: PROVIDER,
        externalTransactionId: String(body.externalTransactionId),
        playerId: wallet.playerId,
        walletId: wallet.id,
        roundId: String(body.roundId),
        gameId: String(body.gameId),
        kind: WagerTransactionKind.Bet,
        money: Money.from(money('7.00')),
      }),
      status: 'FAILED',
    });

    const response = await submit(ctx, submission);

    // Terminal and recorded: resending changes nothing, so it is a 4xx; `status` tells it apart.
    expect(response.status).toBe(422);
    expect(response.body).toEqual({
      transactionId: expect.any(String),
      status: 'FAILED',
      failureCode: 'INFRASTRUCTURE_FAILURE',
      idempotentReplay: true,
    });
    const again = await submit(ctx, submission);
    expect([again.status, again.body]).toEqual([422, response.body]);
  });
});

describe('POST /wagering/transactions: conflicts and unknown wallets', () => {
  it('answers the same key with another payload with 409 IDEMPOTENCY_KEY_CONFLICT', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    const original = bet(ctx, wallet, '10.00');
    await submit(ctx, original);
    const before = await rowCounts(ctx);

    const response = await submit(ctx, {
      key: original.key,
      body: { ...original.body, money: money('11.00') },
    });

    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      code: 'IDEMPOTENCY_KEY_CONFLICT',
      message: 'this Idempotency-Key was already used with a different payload',
      correlationId: expect.any(String),
    });
    expect(await rowCounts(ctx)).toEqual(before);
    expect(counter(ctx, 'idempotency_conflicts_total', { conflict: 'IDEMPOTENCY_KEY' })).toBe(1);
  });

  it('answers the same provider transaction under another key with 409', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    const original = bet(ctx, wallet, '10.00');
    await submit(ctx, original);
    const before = await rowCounts(ctx);
    const otherKey = `other-${newId()}`;
    ctx.secretTexts.add(otherKey);
    markSensitiveText(otherKey);

    const response = await submit(ctx, { key: otherKey, body: original.body });

    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      code: 'EXTERNAL_TRANSACTION_ID_CONFLICT',
      message: 'this provider transaction was already submitted with another Idempotency-Key',
      correlationId: expect.any(String),
    });
    expect(await rowCounts(ctx)).toEqual(before);
  });

  it('answers a wallet that does not exist with 404 WALLET_NOT_FOUND and stores nothing', async () => {
    const before = await rowCounts(ctx);
    for (const walletId of [newId(), 'not-a-uuid']) {
      const response = await submit(
        ctx,
        bet(ctx, { id: walletId, playerId: `player-${newId()}` }, '1.00'),
      );
      expect(response.status).toBe(404);
      expect(response.body).toEqual({
        code: 'WALLET_NOT_FOUND',
        message: 'the wallet does not exist',
        correlationId: expect.any(String),
      });
    }
    expect(await rowCounts(ctx)).toEqual(before);
  });
});

describe('POST /wagering/transactions: invalid requests', () => {
  let wallet: WalletView;

  beforeAll(async () => {
    wallet = await openWalletViaApi(ctx, '100.00');
  });

  it('answers a missing, empty or space-only Idempotency-Key with 400 IDEMPOTENCY_KEY_REQUIRED', async () => {
    const { body } = bet(ctx, wallet, '1.00');
    // Spaces around a header value are not part of it, so spaces alone arrive as an empty key.
    const variants: Record<string, string>[] = [
      {},
      { [IDEMPOTENCY_KEY]: '' },
      { [IDEMPOTENCY_KEY]: '   ' },
    ];
    for (const headers of variants) {
      const response = await ctx.api.post('/wagering/transactions', body, headers);
      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        code: 'IDEMPOTENCY_KEY_REQUIRED',
        message: 'the Idempotency-Key header is required',
        correlationId: expect.any(String),
      });
    }
  });

  it.each([
    ['blank (a no-break space)', ' '],
    ['longer than 255 characters', 'k'.repeat(256)],
    ['in the reserved internal namespace', 'internal:opening:x'],
  ])('answers a key that is %s with 400 INVALID_REQUEST on the header', async (_label, key) => {
    const { body } = bet(ctx, wallet, '1.00');

    const response = await ctx.api.post('/wagering/transactions', body, {
      [IDEMPOTENCY_KEY]: key,
    });

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('INVALID_REQUEST');
    expect(response.body.details).toEqual([
      { field: IDEMPOTENCY_KEY, message: expect.any(String) },
    ]);
    if (key.trim() !== '') {
      expect(response.text).not.toContain(key);
    }
  });

  it('answers an Idempotency-Key sent twice with 400 INVALID_REQUEST on the header', async () => {
    const submission = bet(ctx, wallet, '1.00');
    const first = `${submission.key}-a`;
    const second = `${submission.key}-b`;
    ctx.secretTexts.add(first).add(second);
    markSensitiveText(first, second);
    const twice = rawSubmission(submission.body, [first, second]);

    // The same bytes, sent to a bare HTTP server, arrive as two separate header lines.
    const seen = await new Promise<{ raw: string[]; distinct: string[] | undefined }>((resolve) => {
      const probe = createServer((request, response) => {
        response.end('{}');
        probe.close();
        resolve({
          // rawHeaders is [name, value, name, value, ...], as received.
          raw: request.rawHeaders.filter(
            (_, index, all) => index % 2 === 1 && all[index - 1] === IDEMPOTENCY_KEY,
          ),
          distinct: request.headersDistinct['idempotency-key'],
        });
      });
      probe.listen(0, '127.0.0.1', () => {
        void sendRaw((probe.address() as AddressInfo).port, twice);
      });
    });
    expect(seen).toEqual({ raw: [first, second], distinct: [first, second] });

    const port = Number(new URL(ctx.app.baseUrl).port);
    const before = await rowCounts(ctx);
    const response = await sendRaw(port, twice);

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      code: 'INVALID_REQUEST',
      message: 'the request is invalid',
      details: [{ field: IDEMPOTENCY_KEY, message: 'must be sent once' }],
      correlationId: expect.any(String),
    });
    expect(JSON.stringify(response.body)).not.toContain(submission.key);
    expect(await rowCounts(ctx)).toEqual(before);

    // The same request with the key once is applied, so only the repetition was refused.
    const once = await sendRaw(port, rawSubmission(submission.body, [first]));
    expect([once.status, once.body.status]).toEqual([200, 'PROCESSED']);
  });

  it('reads an Idempotency-Key sent with spaces around it as the key without them', async () => {
    const submission = bet(ctx, wallet, '1.00');
    const port = Number(new URL(ctx.app.baseUrl).port);

    // Written by hand: the spaces are on the wire, whatever a client library would do with them.
    const padded = await sendRaw(port, rawSubmission(submission.body, [`  ${submission.key}  `]));
    const plain = await submit(ctx, submission);

    expect([padded.status, padded.body.status, padded.body.idempotentReplay]).toEqual([
      200,
      'PROCESSED',
      false,
    ]);
    expect(plain.status).toBe(200);
    expect(plain.body).toEqual({ ...padded.body, idempotentReplay: true });
  });

  it('accepts an Idempotency-Key with a space inside, and answers it again as a replay', async () => {
    const submission = bet(ctx, wallet, '1.00');
    const port = Number(new URL(ctx.app.baseUrl).port);
    const request = rawSubmission(submission.body, [`${submission.key} x`]);

    const first = await sendRaw(port, request);
    const again = await sendRaw(port, request);

    expect([first.status, first.body.status, first.body.idempotentReplay]).toEqual([
      200,
      'PROCESSED',
      false,
    ]);
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ ...first.body, idempotentReplay: true });
  });

  it.each([
    ['ends in "à" (UTF-8 bytes, read as latin1)', '-à'],
    ['has a tab inside', '\tx'],
  ])(
    'answers an Idempotency-Key that %s with 400 INVALID_REQUEST, naming the rule and storing nothing',
    async (_label, suffix) => {
      const submission = bet(ctx, wallet, '1.00');
      const port = Number(new URL(ctx.app.baseUrl).port);
      const before = await rowCounts(ctx);

      const response = await sendRaw(
        port,
        rawSubmission(submission.body, [`${submission.key}${suffix}`]),
      );

      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        code: 'INVALID_REQUEST',
        message: 'the request is invalid',
        details: [
          {
            field: IDEMPOTENCY_KEY,
            message:
              'must contain only printable ASCII characters (0x20 to 0x7E), with no space at either end',
          },
        ],
        correlationId: expect.any(String),
      });
      expect(await rowCounts(ctx)).toEqual(before);
    },
  );

  const invalid: [string, JsonBody, string][] = [
    ['OPENING', { kind: 'OPENING' }, 'kind'],
    ['an unknown kind', { kind: 'BONUS' }, 'kind'],
    [
      'a misspelled reference field',
      { referenceExternalTransactionID: 'ext-1' },
      'referenceExternalTransactionID',
    ],
    [
      'null in place of an optional field',
      { referenceExternalTransactionId: null },
      'referenceExternalTransactionId',
    ],
    ['an amount without two decimals', { money: money('25') }, 'money'],
    ['an amount in exponent form', { money: money('1e2') }, 'money'],
    ['a blank roundId', { roundId: ' ' }, 'roundId'],
    ['a providerId with a NUL character', { providerId: 'provider\u0000a' }, 'providerId'],
    ['a gameId of 101 characters', { gameId: 'g'.repeat(101) }, 'gameId'],
    ['a missing walletId', { walletId: undefined }, 'walletId'],
    ['a space-only walletId', { walletId: '   ' }, 'walletId'],
    ['a walletId with a NUL character', { walletId: 'wallet\u0000a' }, 'walletId'],
    ['a walletId with a lone surrogate', { walletId: 'wallet\uD800' }, 'walletId'],
  ];

  it.each(invalid)(
    'answers %s with 400 INVALID_REQUEST naming the field',
    async (_label, overrides, field) => {
      // A neutral key: the key is checked before the body, and some bodies would make a bad one.
      const submission = { ...bet(ctx, wallet, '1.00', overrides), key: `key-${newId()}` };
      const before = await rowCounts(ctx);

      const response = await submit(ctx, submission);

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('INVALID_REQUEST');
      const details = response.body.details as { field: string }[];
      expect(details.map((detail) => detail.field)).toContain(field);
      expect(await rowCounts(ctx)).toEqual(before);
    },
  );

  it.each([
    [
      'a BET with a reference',
      { referenceExternalTransactionId: 'ext-other' },
      'BET does not take a reference',
    ],
    ['a REFUND without a reference', { kind: 'REFUND' }, 'REFUND and ROLLBACK require a reference'],
    [
      'the internal provider',
      { providerId: 'internal' },
      'providerId is reserved for internal transactions',
    ],
    ['an amount of zero', { money: money('0.00') }, 'money must be greater than zero'],
  ])(
    'answers %s with 400 INVALID_REQUEST and the domain rule',
    async (_label, overrides, message) => {
      const before = await rowCounts(ctx);

      const submission = { ...bet(ctx, wallet, '1.00', overrides), key: `key-${newId()}` };

      const response = await submit(ctx, submission);

      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        code: 'INVALID_REQUEST',
        message,
        correlationId: expect.any(String),
      });
      expect(await rowCounts(ctx)).toEqual(before);
    },
  );

  it('answers a transaction that references itself with 400 INVALID_REQUEST', async () => {
    const externalTransactionId = `ext-${newId()}`;
    const response = await submit(
      ctx,
      bet(ctx, wallet, '1.00', {
        kind: 'REFUND',
        externalTransactionId,
        referenceExternalTransactionId: externalTransactionId,
      }),
    );

    expect(response.status).toBe(400);
    expect(response.body.message).toBe('a transaction cannot reference itself');
  });

  it('answers malformed JSON with 400 MALFORMED_JSON, before the key is read', async () => {
    const response = await ctx.api.request('POST', '/wagering/transactions', {
      raw: '{"providerId": "provider-a", "money": {',
    });

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('MALFORMED_JSON');
  });

  it('answers a body over 100 KB with 413 PAYLOAD_TOO_LARGE', async () => {
    const submission = bet(ctx, wallet, '1.00', { gameId: 'g'.repeat(110 * 1024) });

    const response = await submit(ctx, submission);

    expect(response.status).toBe(413);
    expect(response.body.code).toBe('PAYLOAD_TOO_LARGE');
  });
});

describe('GET /wagering/transactions/:transactionId', () => {
  it('answers 200 with the view of the transaction, without key or hash', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    const submission = bet(ctx, wallet, '12.34');
    const result = await submit(ctx, submission);
    secretAmounts(ctx, '87.66');

    const response = await ctx.api.get(`/wagering/transactions/${result.body.transactionId}`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      transactionId: result.body.transactionId,
      providerId: PROVIDER,
      externalTransactionId: submission.body.externalTransactionId,
      playerId: wallet.playerId,
      walletId: wallet.id,
      roundId: submission.body.roundId,
      gameId: submission.body.gameId,
      kind: 'BET',
      money: money('12.34'),
      status: 'PROCESSED',
      balance: money('87.66'),
      attempts: 0,
      createdAt: expect.any(String),
      processedAt: expect.any(String),
    });
    expect(response.text).not.toContain('null');
  });

  it('shows the reference of a WIN and the transaction it resolved to', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    const placed = bet(ctx, wallet, '10.00');
    const placedResult = await submit(ctx, placed);
    const win = await submit(
      ctx,
      bet(ctx, wallet, '20.00', {
        kind: 'WIN',
        referenceExternalTransactionId: placed.body.externalTransactionId,
      }),
    );

    const response = await ctx.api.get(`/wagering/transactions/${win.body.transactionId}`);

    expect(response.body).toMatchObject({
      kind: 'WIN',
      referenceExternalTransactionId: placed.body.externalTransactionId,
      referenceTransactionId: placedResult.body.transactionId,
    });
  });

  it('shows failureCode and attempts as stored, in both lookups', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    // The rows a reference worker leaves: still waiting after 3 attempts, and given up after 5.
    const waiting = await insertTransaction(ctx.db, {
      walletId: wallet.id,
      playerId: wallet.playerId,
      providerId: PROVIDER,
      kind: 'REFUND',
      status: 'PENDING_REFERENCE',
      attempts: 3,
    });
    const givenUp = await insertTransaction(ctx.db, {
      walletId: wallet.id,
      playerId: wallet.playerId,
      providerId: PROVIDER,
      kind: 'ROLLBACK',
      status: 'REJECTED',
      failureCode: 'REFERENCE_NOT_FOUND',
      attempts: 5,
    });

    for (const [row, expected] of [
      [waiting, { status: 'PENDING_REFERENCE', attempts: 3 }],
      [givenUp, { status: 'REJECTED', failureCode: 'REFERENCE_NOT_FOUND', attempts: 5 }],
    ] as const) {
      const byId = await ctx.api.get(`/wagering/transactions/${row.id}`);
      const byExternal = await ctx.api.get(
        `/providers/${PROVIDER}/wagering/transactions/${row.externalTransactionId}`,
      );
      expect(byId.status).toBe(200);
      expect(byId.body).toMatchObject(expected);
      expect(byExternal.body).toEqual(byId.body);
    }
    const waitingView = await ctx.api.get(`/wagering/transactions/${waiting.id}`);
    expect(waitingView.body).not.toContainKey('failureCode');
  });

  it('answers an unknown or malformed id with 404 TRANSACTION_NOT_FOUND', async () => {
    for (const id of [newId(), 'not-a-uuid']) {
      const response = await ctx.api.get(`/wagering/transactions/${id}`);
      expect(response.status).toBe(404);
      expect(response.body).toEqual({
        code: 'TRANSACTION_NOT_FOUND',
        message: 'the transaction does not exist',
        correlationId: expect.any(String),
      });
    }
  });
});

describe('GET /providers/:providerId/wagering/transactions/:externalTransactionId', () => {
  it('answers 200 with the same view as the lookup by id', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    const submission = bet(ctx, wallet, '3.00');
    const result = await submit(ctx, submission);

    const byExternal = await ctx.api.get(
      `/providers/${PROVIDER}/wagering/transactions/${submission.body.externalTransactionId}`,
    );
    const byId = await ctx.api.get(`/wagering/transactions/${result.body.transactionId}`);

    expect(byExternal.status).toBe(200);
    expect(byExternal.body).toEqual(byId.body);
  });

  it('answers an unknown pair or an impossible path value with 404 TRANSACTION_NOT_FOUND', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    const submission = bet(ctx, wallet, '3.00');
    await submit(ctx, submission);
    const external = String(submission.body.externalTransactionId);

    for (const path of [
      `/providers/provider-b/wagering/transactions/${external}`,
      `/providers/${PROVIDER}/wagering/transactions/ext-${newId()}`,
      `/providers/${'p'.repeat(101)}/wagering/transactions/${external}`,
      `/providers/${PROVIDER}/wagering/transactions/ext%00${external}`,
    ]) {
      const response = await ctx.api.get(path);
      expect(response.status).toBe(404);
      expect(response.body.code).toBe('TRANSACTION_NOT_FOUND');
    }
  });
});

describe('metrics', () => {
  it('counts transactions by status and replay', () => {
    expect(
      counter(ctx, 'wager_transactions_total', { status: 'PROCESSED', replay: 'true' }),
    ).toBeGreaterThanOrEqual(1);
    expect(
      counter(ctx, 'wager_transactions_total', { status: 'PENDING_REFERENCE', replay: 'false' }),
    ).toBe(1);
  });
});

describe('every wallet this file touched', () => {
  it('reconciles as consistent through the API and by SQL', async () => {
    expect(await expectEveryWalletConsistent(ctx)).toBeGreaterThan(10);
  });

  it('never logged a player id, amount, balance or key', () => {
    expect(expectNoSensitiveLogs(ctx)).toBeGreaterThan(0);
  });
});
