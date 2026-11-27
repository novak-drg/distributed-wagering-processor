import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { isUuid } from '../../../src/database/uuid.ts';
import { isWalletIdPathParam } from '../../../src/wallet/http/wallet.schemas.ts';
import { newId } from '../support/fixtures.ts';
import {
  type ApiContext,
  bet,
  expectEveryWalletConsistent,
  expectNoSensitiveLogs,
  type JsonBody,
  money,
  newPlayerId,
  openWalletViaApi,
  rowCounts,
  secretAmounts,
  startApi,
  submit,
  type WalletView,
} from './support.ts';

// The wallet endpoints of section 9 through the real application: opening (with the OPENING of a
// positive balance in the same SQL transaction), lookup, the paginated ledger with its opaque
// cursor, and reconciliation, with every error status the code can produce for them.

let ctx: ApiContext;

beforeAll(async () => {
  ctx = await startApi();
});

afterAll(async () => {
  await ctx?.close();
});

interface LedgerItem {
  id: string;
  transactionId: string;
  direction: string;
  money: { amount: string; currency: string };
  balanceBefore: { amount: string; currency: string };
  balanceAfter: { amount: string; currency: string };
  walletVersion: number;
  createdAt: string;
}

interface LedgerPage {
  walletId: string;
  items: LedgerItem[];
  nextCursor: string | null;
}

async function ledgerPage(walletId: string, query = ''): Promise<LedgerPage> {
  const response = await ctx.api.get(`/wallets/${walletId}/ledger${query}`);
  expect(response.status).toBe(200);
  return response.body as unknown as LedgerPage;
}

/** Bets of 1.00, one after the other, so each one is a new ledger entry. */
async function betsOf(wallet: WalletView, count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    const response = await submit(ctx, bet(ctx, wallet, '1.00'));
    expect(response.status).toBe(200);
  }
}

describe('POST /wallets', () => {
  it('opens a wallet with a positive balance as 201, with its OPENING and CREDIT entry', async () => {
    const playerId = newPlayerId(ctx);
    secretAmounts(ctx, '1000.00');
    const response = await ctx.api.post('/wallets', {
      playerId,
      initialBalance: money('1000.00'),
    });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({
      id: expect.any(String),
      playerId,
      balance: money('1000.00'),
      version: 1,
    });
    const id = String(response.body.id);
    const [opening] = await ctx.db.sql<{ kind: string; status: string; amount: string }>(
      'SELECT kind, status, amount::text AS amount FROM wager_transactions WHERE wallet_id = ?',
      [id],
    );
    expect(opening).toEqual({ kind: 'OPENING', status: 'PROCESSED', amount: '1000.00' });
    const page = await ledgerPage(id);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      direction: 'CREDIT',
      money: money('1000.00'),
      balanceBefore: money('0.00'),
      balanceAfter: money('1000.00'),
      walletVersion: 1,
    });
  });

  it('opens a wallet with balance zero as 201, without OPENING or entry', async () => {
    const playerId = newPlayerId(ctx);
    const response = await ctx.api.post('/wallets', {
      playerId,
      initialBalance: money('0.00'),
    });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ playerId, balance: money('0.00'), version: 1 });
    const id = String(response.body.id);
    expect(await ledgerPage(id)).toEqual({ walletId: id, items: [], nextCursor: null });
    const rows = await ctx.db.sql('SELECT id FROM wager_transactions WHERE wallet_id = ?', [id]);
    expect(rows).toEqual([]);
  });

  it('answers a second wallet for the same player and currency with 409, writing nothing', async () => {
    const wallet = await openWalletViaApi(ctx, '50.00');
    const before = await rowCounts(ctx);

    const response = await ctx.api.post('/wallets', {
      playerId: wallet.playerId,
      initialBalance: money('70.00'),
    });

    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      code: 'WALLET_ALREADY_EXISTS',
      message: 'a wallet for this player and currency already exists',
      correlationId: expect.any(String),
    });
    expect(await rowCounts(ctx)).toEqual(before);
  });

  it('opens a wallet in another currency for the same player', async () => {
    const wallet = await openWalletViaApi(ctx, '10.00');

    const response = await ctx.api.post('/wallets', {
      playerId: wallet.playerId,
      initialBalance: money('10.00', 'USD'),
    });

    expect(response.status).toBe(201);
    expect(response.body.id).not.toBe(wallet.id);
  });

  const invalidBodies: [string, unknown, string][] = [
    ['a missing playerId', { initialBalance: money('1.00') }, 'playerId'],
    ['a blank playerId', { playerId: '   ', initialBalance: money('1.00') }, 'playerId'],
    [
      'a playerId of 101 characters',
      { playerId: 'p'.repeat(101), initialBalance: money('1.00') },
      'playerId',
    ],
    [
      'an amount without two decimals',
      { playerId: 'p', initialBalance: money('25') },
      'initialBalance',
    ],
    ['a negative amount', { playerId: 'p', initialBalance: money('-1.00') }, 'initialBalance'],
    [
      'a lowercase currency',
      { playerId: 'p', initialBalance: money('1.00', 'brl') },
      'initialBalance',
    ],
    ['an unknown field', { playerId: 'p', initialBalance: money('1.00'), extra: 1 }, 'extra'],
    [
      'an extra money field',
      { playerId: 'p', initialBalance: { ...money('1.00'), scale: 2 } },
      'initialBalance.scale',
    ],
    ['null in place of the balance', { playerId: 'p', initialBalance: null }, 'initialBalance'],
    ['an array', [], 'body'],
  ];

  it.each(invalidBodies)(
    'answers %s with 400 INVALID_REQUEST naming the field',
    async (_label, body, field) => {
      const before = await rowCounts(ctx);

      const response = await ctx.api.post('/wallets', body);

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('INVALID_REQUEST');
      const details = response.body.details as { field: string; message: string }[];
      expect(details.map((detail) => detail.field)).toContain(field);
      expect(await rowCounts(ctx)).toEqual(before);
    },
  );

  it('answers malformed JSON with 400 MALFORMED_JSON', async () => {
    const response = await ctx.api.request('POST', '/wallets', { raw: '{"playerId": "p",' });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      code: 'MALFORMED_JSON',
      message: 'the request body is not valid JSON',
      correlationId: expect.any(String),
    });
  });

  it('answers a body over 100 KB with 413 PAYLOAD_TOO_LARGE', async () => {
    const raw = JSON.stringify({ playerId: 'p'.repeat(110 * 1024), initialBalance: money('1.00') });

    const response = await ctx.api.request('POST', '/wallets', { raw });

    expect(response.status).toBe(413);
    expect(response.body).toEqual({
      code: 'PAYLOAD_TOO_LARGE',
      message: 'the request body is larger than allowed',
      correlationId: expect.any(String),
    });
  });
});

describe('GET /wallets/:walletId', () => {
  it('answers 200 with id, playerId, balance and version', async () => {
    const wallet = await openWalletViaApi(ctx, '321.09');
    await submit(ctx, bet(ctx, wallet, '21.09'));

    const response = await ctx.api.get(`/wallets/${wallet.id}`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      id: wallet.id,
      playerId: wallet.playerId,
      balance: money('300.00'),
      version: 2,
    });
  });

  it.each([
    ['an unknown UUID', () => newId()],
    ['a text that is not a UUID', () => 'not-a-uuid'],
    ['an uppercase UUID', () => newId().toUpperCase()],
  ])('answers %s with 404 WALLET_NOT_FOUND', async (_label, id) => {
    const response = await ctx.api.get(`/wallets/${id()}`);

    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      code: 'WALLET_NOT_FOUND',
      message: 'the wallet does not exist',
      correlationId: expect.any(String),
    });
  });

  it('shows the balance of a wallet in another currency than BRL in that currency', async () => {
    const wallet = await openWalletViaApi(ctx, '250.75', 'USD');
    await submit(ctx, bet(ctx, wallet, '0.75', { money: money('0.75', 'USD') }));
    secretAmounts(ctx, '250.00');

    const response = await ctx.api.get(`/wallets/${wallet.id}`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      id: wallet.id,
      playerId: wallet.playerId,
      balance: money('250.00', 'USD'),
      version: 2,
    });
  });

  it('answers the uppercase form of an existing wallet id with 404', async () => {
    const wallet = await openWalletViaApi(ctx, '5.00');

    const response = await ctx.api.get(`/wallets/${wallet.id.toUpperCase()}`);

    expect(response.status).toBe(404);
  });
});

describe('GET /wallets/:walletId/ledger', () => {
  it('pages by walletVersion with an opaque cursor until nextCursor is null', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    await betsOf(wallet, 4);

    const first = await ledgerPage(wallet.id, '?limit=2');
    expect(first.items.map((item) => item.walletVersion)).toEqual([1, 2]);
    expect(typeof first.nextCursor).toBe('string');
    const second = await ledgerPage(wallet.id, `?limit=2&cursor=${first.nextCursor}`);
    expect(second.items.map((item) => item.walletVersion)).toEqual([3, 4]);
    const third = await ledgerPage(wallet.id, `?cursor=${second.nextCursor}&limit=2`);
    expect(third.items.map((item) => item.walletVersion)).toEqual([5]);
    expect(third.nextCursor).toBeNull();
    expect(third.items[0]).toEqual({
      id: expect.any(String),
      transactionId: expect.any(String),
      direction: 'DEBIT',
      money: money('1.00'),
      balanceBefore: money('97.00'),
      balanceAfter: money('96.00'),
      walletVersion: 5,
      createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
    });
  });

  it('keeps page 1 and its cursor identical after new entries arrive', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    await betsOf(wallet, 3);
    const before = await ctx.api.get(`/wallets/${wallet.id}/ledger?limit=3`);
    const secondBefore = await ledgerPage(
      wallet.id,
      `?limit=3&cursor=${(before.body as unknown as LedgerPage).nextCursor}`,
    );

    await betsOf(wallet, 3);

    const after = await ctx.api.get(`/wallets/${wallet.id}/ledger?limit=3`);
    expect(after.status).toBe(200);
    expect(after.text).toBe(before.text);
    const secondAfter = await ledgerPage(
      wallet.id,
      `?limit=3&cursor=${(after.body as unknown as LedgerPage).nextCursor}`,
    );
    expect(secondAfter.items[0]).toEqual(secondBefore.items[0] as LedgerItem);
    expect(secondAfter.items.map((item) => item.walletVersion)).toEqual([4, 5, 6]);
  });

  it('shows every amount of a ledger in another currency than BRL in that currency', async () => {
    const wallet = await openWalletViaApi(ctx, '40.00', 'USD');
    await submit(ctx, bet(ctx, wallet, '15.00', { money: money('15.00', 'USD') }));
    secretAmounts(ctx, '25.00');

    const page = await ledgerPage(wallet.id);

    expect(
      page.items.map(({ money: amount, balanceBefore, balanceAfter }) => ({
        amount,
        balanceBefore,
        balanceAfter,
      })),
    ).toEqual([
      {
        amount: money('40.00', 'USD'),
        balanceBefore: money('0.00', 'USD'),
        balanceAfter: money('40.00', 'USD'),
      },
      {
        amount: money('15.00', 'USD'),
        balanceBefore: money('40.00', 'USD'),
        balanceAfter: money('25.00', 'USD'),
      },
    ]);
  });

  it('refuses the cursor of one wallet on the ledger of another with 400 INVALID_CURSOR', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    const other = await openWalletViaApi(ctx, '100.00');
    await betsOf(wallet, 2);
    await betsOf(other, 2);
    const cursor = (await ledgerPage(wallet.id, '?limit=1')).nextCursor;
    expect(typeof cursor).toBe('string');

    const own = await ctx.api.get(`/wallets/${wallet.id}/ledger?limit=1&cursor=${cursor}`);
    const foreign = await ctx.api.get(`/wallets/${other.id}/ledger?limit=1&cursor=${cursor}`);

    expect(own.status).toBe(200);
    expect(foreign.status).toBe(400);
    expect(foreign.body).toEqual({
      code: 'INVALID_CURSOR',
      message: 'the cursor is not valid',
      correlationId: expect.any(String),
    });
  });

  it('returns 50 entries by default', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    // 50 distinct bets at once: the wallet lock orders them, each one a new entry.
    const responses = await Promise.all(
      Array.from({ length: 50 }, () => submit(ctx, bet(ctx, wallet, '1.00'))),
    );
    expect(responses.map((response) => response.status)).toEqual(Array(50).fill(200));

    const first = await ledgerPage(wallet.id);
    expect(first.items).toHaveLength(50);
    const rest = await ledgerPage(wallet.id, `?cursor=${first.nextCursor}`);
    expect(rest.items.map((item) => item.walletVersion)).toEqual([51]);
    expect(rest.nextCursor).toBeNull();
  });

  it.each([
    ['limit=0'],
    ['limit=201'],
    ['limit=abc'],
    ['limit=01'],
    ['limit=1&limit=2'],
    ['size=10'],
  ])('answers ?%s with 400 INVALID_REQUEST', async (query) => {
    const wallet = await openWalletViaApi(ctx, '1.00');

    const response = await ctx.api.get(`/wallets/${wallet.id}/ledger?${query}`);

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('INVALID_REQUEST');
    expect(Array.isArray(response.body.details)).toBe(true);
  });

  it.each([
    ['not base64url', () => 'not*base64'],
    ['base64url of something else', () => Buffer.from('{"v":"1"}').toString('base64url')],
    ['the cursor form without a wallet', () => Buffer.from('{"v":1}').toString('base64url')],
    [
      'a negative version',
      (id: string) => Buffer.from(`{"w":"${id}","v":-1}`).toString('base64url'),
    ],
    [
      'another spelling of a valid cursor',
      (id: string) => Buffer.from(`{"w": "${id}", "v": 1}`).toString('base64url'),
    ],
    ['longer than 128 characters', () => 'a'.repeat(129)],
  ])('answers a cursor that is %s with 400 INVALID_CURSOR', async (_label, cursorFor) => {
    const wallet = await openWalletViaApi(ctx, '1.00');

    const response = await ctx.api.get(
      `/wallets/${wallet.id}/ledger?cursor=${cursorFor(wallet.id)}`,
    );

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      code: 'INVALID_CURSOR',
      message: 'the cursor is not valid',
      correlationId: expect.any(String),
    });
  });

  it('answers an unknown wallet with 404 WALLET_NOT_FOUND', async () => {
    for (const id of [newId(), 'not-a-uuid']) {
      const response = await ctx.api.get(`/wallets/${id}/ledger`);
      expect(response.status).toBe(404);
      expect(response.body.code).toBe('WALLET_NOT_FOUND');
    }
  });

  it('checks the path before the query: the uppercase id with its own valid cursor is 404', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    await betsOf(wallet, 2);
    const cursor = (await ledgerPage(wallet.id, '?limit=1')).nextCursor;
    expect(typeof cursor).toBe('string');
    const upper = wallet.id.toUpperCase();

    const withCursor = await ctx.api.get(`/wallets/${upper}/ledger?limit=1&cursor=${cursor}`);
    const withBadLimit = await ctx.api.get(`/wallets/${upper}/ledger?limit=0`);

    for (const response of [withCursor, withBadLimit]) {
      expect(response.status).toBe(404);
      expect(response.body).toEqual({
        code: 'WALLET_NOT_FOUND',
        message: 'the wallet does not exist',
        correlationId: expect.any(String),
      });
    }
    // The same cursor on the lowercase path still pages.
    expect((await ledgerPage(wallet.id, `?limit=1&cursor=${cursor}`)).items).toHaveLength(1);
  });

  it('uses the same id form for the path as the repositories', () => {
    const id = newId();
    for (const value of [id, id.toUpperCase(), id.replaceAll('-', ''), ` ${id}`, `${id}0`, '']) {
      expect(isWalletIdPathParam(value)).toBe(isUuid(value));
    }
  });
});

describe('POST /wallets/:walletId/reconciliation', () => {
  it('answers 200 with matching balances, a zero difference, the entries checked and none unbalanced', async () => {
    const wallet = await openWalletViaApi(ctx, '975.31');
    await submit(ctx, bet(ctx, wallet, '75.31'));
    await submit(ctx, bet(ctx, wallet, '0.31', { kind: 'WIN' }));

    const response = await ctx.api.post(`/wallets/${wallet.id}/reconciliation`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      walletId: wallet.id,
      storedBalance: money('900.31'),
      calculatedBalance: money('900.31'),
      difference: money('0.00'),
      consistent: true,
      checkedEntries: 3,
      unbalancedEntries: 0,
    } satisfies JsonBody);
    secretAmounts(ctx, '900.31');
  });

  it('answers 200 and consistent for a wallet at the maximum whose credits pass the maximum', async () => {
    const max = '99999999999999999.99';
    const wallet = await openWalletViaApi(ctx, max);
    secretAmounts(ctx, '99999999999999974.99', '100000000000000024.99');
    for (const kind of ['BET', 'WIN']) {
      const response = await submit(ctx, bet(ctx, wallet, '25.00', { kind }));
      expect(response.status).toBe(200);
      expect(response.body.status).toBe('PROCESSED');
    }

    const response = await ctx.api.post(`/wallets/${wallet.id}/reconciliation`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      walletId: wallet.id,
      storedBalance: money(max),
      calculatedBalance: money(max),
      difference: money('0.00'),
      consistent: true,
      checkedEntries: 3,
      unbalancedEntries: 0,
    } satisfies JsonBody);
  });

  it('answers an unknown wallet with 404 WALLET_NOT_FOUND', async () => {
    for (const id of [newId(), 'not-a-uuid']) {
      const response = await ctx.api.post(`/wallets/${id}/reconciliation`);
      expect(response.status).toBe(404);
      expect(response.body.code).toBe('WALLET_NOT_FOUND');
    }
  });
});

describe('routes', () => {
  it('answers an unknown route and a wrong method with 404 ROUTE_NOT_FOUND', async () => {
    for (const [method, path] of [
      ['GET', '/nothing/here'],
      ['DELETE', `/wallets/${newId()}`],
      ['PUT', '/wallets'],
    ] as const) {
      const response = await ctx.api.request(method, path);
      expect(response.status).toBe(404);
      expect(response.body).toEqual({
        code: 'ROUTE_NOT_FOUND',
        message: 'no route matches this method and path',
        correlationId: expect.any(String),
      });
    }
  });
});

describe('every wallet this file touched', () => {
  it('reconciles as consistent through the API and by SQL', async () => {
    expect(await expectEveryWalletConsistent(ctx)).toBeGreaterThan(5);
  });

  it('never logged a player id, amount, balance or key', () => {
    expect(expectNoSensitiveLogs(ctx)).toBeGreaterThan(0);
  });
});
