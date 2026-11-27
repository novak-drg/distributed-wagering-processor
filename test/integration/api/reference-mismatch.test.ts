import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { expectEveryWalletIntact } from '../wagering-application/support.ts';
import {
  type ApiContext,
  bet,
  expectEveryWalletConsistent,
  expectNoSensitiveLogs,
  type JsonBody,
  money,
  openWalletViaApi,
  rowCounts,
  type Submission,
  secretAmounts,
  startApi,
  storedTransactions,
  submit,
  type WalletView,
} from './support.ts';

// A REFUND or a ROLLBACK whose reference does not match, end to end through POST
// /wagering/transactions: the status and body the code decides today, with every balance and
// ledger left as they were and the reference still free to be reversed by a correct request.

let ctx: ApiContext;

beforeAll(async () => {
  ctx = await startApi();
});

afterAll(async () => {
  await ctx?.close();
});

const KINDS = ['REFUND', 'ROLLBACK'] as const;
type ReversalKind = (typeof KINDS)[number];

/** A reversal of `reference`, from `wallet`, with whatever the case changes in the body. */
function reversal(
  wallet: Pick<WalletView, 'id' | 'playerId'>,
  kind: ReversalKind,
  reference: Submission,
  amount: string,
  overrides: JsonBody = {},
): Submission {
  return bet(ctx, wallet, amount, {
    kind,
    referenceExternalTransactionId: reference.body.externalTransactionId,
    ...overrides,
  });
}

/** What a rejection must not touch: balances and versions, and the ledgers' row counts. */
async function stateOf(...wallets: readonly Pick<WalletView, 'id'>[]) {
  const views = [];
  for (const wallet of wallets) {
    views.push((await ctx.api.get(`/wallets/${wallet.id}`)).body);
  }
  const counts = await rowCounts(ctx);
  return {
    views,
    walletEntries: counts.wallet_ledger_entries,
    systemEntries: counts.system_ledger_entries,
  };
}

/** The rejection the code answers: 422, the code, and the balance of the submitting wallet. */
async function expectRejection(
  submission: Submission,
  failureCode: string,
  observed: string,
  wallet: Pick<WalletView, 'id'>,
  untouched: readonly Pick<WalletView, 'id'>[] = [],
  currency = 'BRL',
) {
  secretAmounts(ctx, observed);
  const before = await stateOf(wallet, ...untouched);

  const response = await submit(ctx, submission);

  expect(response.status).toBe(422);
  expect(response.body).toEqual({
    transactionId: expect.any(String),
    status: 'REJECTED',
    failureCode,
    balance: money(observed, currency),
    idempotentReplay: false,
  });
  expect(await stateOf(wallet, ...untouched)).toEqual(before);
  const stored = await storedTransactions(ctx, wallet.id);
  expect(stored.at(-1)).toEqual({
    id: String(response.body.transactionId),
    status: 'REJECTED',
    failureCode,
  });
  await expectEveryWalletIntact(ctx.db);
  return response;
}

/** A second wallet of the same player, in USD. */
async function openUsdWalletOf(wallet: WalletView, balance: string): Promise<WalletView> {
  secretAmounts(ctx, balance);
  const response = await ctx.api.post('/wallets', {
    playerId: wallet.playerId,
    initialBalance: money(balance, 'USD'),
  });
  expect(response.status).toBe(201);
  return response.body as unknown as WalletView;
}

describe.each(KINDS)('a %s whose reference does not match', (kind) => {
  it('is rejected with 422 REFERENCE_MISMATCH when the BET is another player', async () => {
    const owner = await openWalletViaApi(ctx, '100.00');
    const stranger = await openWalletViaApi(ctx, '50.00');
    const placed = bet(ctx, owner, '10.00');
    await submit(ctx, placed);

    await expectRejection(
      reversal(stranger, kind, placed, '10.00'),
      'REFERENCE_MISMATCH',
      '50.00',
      stranger,
      [owner],
    );
  });

  it('is rejected with 422 REFERENCE_MISMATCH when the BET is in another wallet of the same player', async () => {
    const brl = await openWalletViaApi(ctx, '100.00');
    const usd = await openUsdWalletOf(brl, '100.00');
    const placed = bet(ctx, brl, '10.00');
    await submit(ctx, placed);

    // A USD reversal in the USD wallet: player and currency are the wallet's own, the BET is not.
    await expectRejection(
      reversal(usd, kind, placed, '10.00', { money: money('10.00', 'USD') }),
      'REFERENCE_MISMATCH',
      '100.00',
      usd,
      [brl],
      'USD',
    );
  });

  it('is rejected with 422 REFERENCE_MISMATCH when the BET is of another round', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    const placed = bet(ctx, wallet, '10.00', { roundId: 'round-other' });
    await submit(ctx, placed);

    await expectRejection(
      reversal(wallet, kind, placed, '10.00'),
      'REFERENCE_MISMATCH',
      '90.00',
      wallet,
    );
  });

  it('is accepted as 202 PENDING_REFERENCE when only another provider has that id', async () => {
    // The reference is looked up by (providerId, referenceExternalTransactionId): provider-b has
    // no such transaction, so this is a reference that has not arrived, not a mismatch.
    const wallet = await openWalletViaApi(ctx, '100.00');
    const placed = bet(ctx, wallet, '10.00');
    await submit(ctx, placed);
    const before = await stateOf(wallet);

    const other = reversal(wallet, kind, placed, '10.00', { providerId: 'provider-b' });
    const response = await submit(ctx, other);

    expect(response.status).toBe(202);
    expect(response.body).toEqual({
      transactionId: expect.any(String),
      status: 'PENDING_REFERENCE',
      idempotentReplay: false,
    });
    expect(await stateOf(wallet)).toEqual(before);
    expect((await storedTransactions(ctx, wallet.id)).at(-1)).toEqual({
      id: String(response.body.transactionId),
      status: 'PENDING_REFERENCE',
      failureCode: null,
    });
    // It claimed nothing of provider-a's BET: its own reversal still applies.
    const own = await submit(ctx, reversal(wallet, kind, placed, '10.00'));
    expect([own.status, own.body.status]).toEqual([200, 'PROCESSED']);
    await expectEveryWalletIntact(ctx.db);
  });

  it('is rejected with 422 CURRENCY_MISMATCH when the BET it references is in another currency', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    // Refused for the wallet's currency, and recorded: it is a transaction a reversal can name.
    const foreign = bet(ctx, wallet, '10.00', { money: money('10.00', 'USD') });
    const refused = await submit(ctx, foreign);
    expect(refused.body).toMatchObject({ status: 'REJECTED', failureCode: 'CURRENCY_MISMATCH' });

    await expectRejection(
      reversal(wallet, kind, foreign, '10.00'),
      'CURRENCY_MISMATCH',
      '100.00',
      wallet,
    );
  });

  it('is rejected with 422 CURRENCY_MISMATCH when it is in another currency than the wallet', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    const placed = bet(ctx, wallet, '10.00');
    await submit(ctx, placed);

    await expectRejection(
      reversal(wallet, kind, placed, '10.00', { money: money('10.00', 'USD') }),
      'CURRENCY_MISMATCH',
      '90.00',
      wallet,
    );
  });

  it.each([
    ['smaller', '9.99'],
    ['larger', '10.01'],
  ])(
    'is rejected with 422 REFERENCE_AMOUNT_MISMATCH when the amount is %s',
    async (_label, amount) => {
      const wallet = await openWalletViaApi(ctx, '100.00');
      const placed = bet(ctx, wallet, '10.00');
      await submit(ctx, placed);

      await expectRejection(
        reversal(wallet, kind, placed, amount),
        'REFERENCE_AMOUNT_MISMATCH',
        '90.00',
        wallet,
      );
    },
  );

  it('leaves the BET free: a rejected mismatch does not use up its reversal', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    const placed = bet(ctx, wallet, '10.00');
    await submit(ctx, placed);
    await expectRejection(
      reversal(wallet, kind, placed, '9.00'),
      'REFERENCE_AMOUNT_MISMATCH',
      '90.00',
      wallet,
    );
    await expectRejection(
      reversal(wallet, kind, placed, '10.00', { roundId: 'round-other' }),
      'REFERENCE_MISMATCH',
      '90.00',
      wallet,
    );
    secretAmounts(ctx, '100.00');

    const right = await submit(ctx, reversal(wallet, kind, placed, '10.00'));

    expect(right.status).toBe(200);
    expect(right.body).toMatchObject({ status: 'PROCESSED', balance: money('100.00') });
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
