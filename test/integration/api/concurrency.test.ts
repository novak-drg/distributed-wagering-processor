import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import { createObserver, expectWalletIntact } from '../wagering-application/support.ts';
import {
  type ApiContext,
  type ApiResponse,
  bet,
  counter,
  debitCount,
  expectEveryWalletConsistent,
  expectNoSensitiveLogs,
  holdWalletLocks,
  interleave,
  money,
  openWalletViaApi,
  type Submission,
  secretAmounts,
  startApi,
  storedTransactions,
  submit,
  type WalletView,
  waitForLockWaiters,
} from './support.ts';

// Section 13, concurrency items 1, 2 and 3, through HTTP against the real application. The test
// holds the wallet rows locked from a connection of its own, fires the requests, and waits until
// PostgreSQL reports them queued on those locks (pg_blocking_pids) before letting go: the requests
// provably overlap, and nothing sleeps to force an order.

/** Section 8 one wallet at a time, each with both bets proven in flight together. */
const SECTION_8_ROUNDS = 5;
/** Section 8 on this many wallets in one burst. */
const SECTION_8_BURST = 8;
/** Section 13, concurrency item 1. */
const PARALLEL = 50;
/**
 * Requests of the 50 seen waiting on the lock before it is released. The pool holds 20
 * connections, so the rest wait for one; all of them are in flight at once.
 */
const SAME_BET_WAITERS = 10;
const DISTINCT_WALLETS = 10;
const TIMEOUT_MS = 120_000;

let ctx: ApiContext;
let observer: MikroORM;

beforeAll(async () => {
  // The same bet is proven with SAME_BET_WAITERS sessions of one wallet on its row lock at once.
  ctx = await startApi({ walletSlots: SAME_BET_WAITERS });
  observer = await createObserver(ctx.db);
});

afterAll(async () => {
  await observer?.close(true);
  await ctx?.close();
});

interface ResultSummary {
  httpStatus: number;
  transactionId: unknown;
  status: unknown;
  failureCode: unknown;
  balance: unknown;
  idempotentReplay: unknown;
}

function summary(response: ApiResponse): ResultSummary {
  return {
    httpStatus: response.status,
    transactionId: response.body.transactionId,
    status: response.body.status,
    failureCode: response.body.failureCode,
    balance: response.body.balance,
    idempotentReplay: response.body.idempotentReplay,
  };
}

/** Fires every submission at once; resolves when PostgreSQL shows them queued on the holder. */
async function raceOnLocks(
  wallets: readonly WalletView[],
  submissions: readonly Submission[],
  minimum: { waiting: number; blockedByHolder: number },
): Promise<ApiResponse[]> {
  const holder = await holdWalletLocks(
    ctx.db.orm,
    wallets.map((wallet) => wallet.id),
  );
  const responses = Promise.all(submissions.map((submission) => submit(ctx, submission)));
  try {
    await waitForLockWaiters(observer, holder.pid, minimum);
  } finally {
    await holder.release();
  }
  return responses;
}

// ---- section 8 -----------------------------------------------------------------------------

function twoBets(wallet: WalletView): Submission[] {
  return [bet(ctx, wallet, '80.00'), bet(ctx, wallet, '80.00')];
}

/** One 200 PROCESSED and one 422 INSUFFICIENT_FUNDS, 20.00 left, exactly one debit. */
async function expectSection8(wallet: WalletView, responses: readonly ApiResponse[]) {
  const sorted = responses.map(summary).sort((left, right) => left.httpStatus - right.httpStatus);
  expect(sorted).toEqual([
    {
      httpStatus: 200,
      transactionId: expect.any(String),
      status: 'PROCESSED',
      failureCode: undefined,
      balance: money('20.00'),
      idempotentReplay: false,
    },
    {
      httpStatus: 422,
      transactionId: expect.any(String),
      status: 'REJECTED',
      failureCode: 'INSUFFICIENT_FUNDS',
      balance: money('20.00'),
      idempotentReplay: false,
    },
  ]);
  const stored = await storedTransactions(ctx, wallet.id);
  expect(stored.map((row) => [row.status, row.failureCode]).sort()).toEqual([
    ['PROCESSED', null],
    ['REJECTED', 'INSUFFICIENT_FUNDS'],
  ]);
  expect(await debitCount(ctx, wallet.id)).toBe(1);
  const view = await ctx.api.get(`/wallets/${wallet.id}`);
  expect(view.body).toMatchObject({ balance: money('20.00'), version: 2 });
}

/** Resending both, in parallel again, replays each answer and debits nothing more. */
async function expectSection8Replays(
  wallet: WalletView,
  bets: readonly Submission[],
  originals: readonly ApiResponse[],
) {
  const replays = await Promise.all(bets.map((submission) => submit(ctx, submission)));
  expect(replays.map(summary)).toEqual(
    originals.map((original) => ({ ...summary(original), idempotentReplay: true })),
  );
  expect(await debitCount(ctx, wallet.id)).toBe(1);
}

describe('section 8 over HTTP: two bets of 80.00 against 100.00 at the same time', () => {
  it(
    `processes one and rejects the other, on each of ${SECTION_8_ROUNDS} new wallets`,
    async () => {
      for (let round = 0; round < SECTION_8_ROUNDS; round += 1) {
        const wallet = await openWalletViaApi(ctx, '100.00');
        const bets = twoBets(wallet);

        const responses = await raceOnLocks([wallet], bets, { waiting: 2, blockedByHolder: 1 });

        await expectSection8(wallet, responses);
        await expectSection8Replays(wallet, bets, responses);
      }
    },
    TIMEOUT_MS,
  );

  it(
    `holds on ${SECTION_8_BURST} wallets raced in one burst`,
    async () => {
      const wallets: WalletView[] = [];
      for (let index = 0; index < SECTION_8_BURST; index += 1) {
        wallets.push(await openWalletViaApi(ctx, '100.00'));
      }
      const perWallet = wallets.map(twoBets);
      const processedBefore = counter(ctx, 'wager_transactions_total', {
        status: 'PROCESSED',
        replay: 'false',
      });

      // Both bets of every wallet wait at once: the first of each pair on the holder, the second
      // behind it.
      const sent = interleave(perWallet);
      const responses = await raceOnLocks(wallets, sent, {
        waiting: 2 * SECTION_8_BURST,
        blockedByHolder: SECTION_8_BURST,
      });

      for (const [index, wallet] of wallets.entries()) {
        const bets = perWallet[index] ?? [];
        const answers = bets.map(
          (submission) => responses[sent.indexOf(submission)] as ApiResponse,
        );
        await expectSection8(wallet, answers);
        await expectSection8Replays(wallet, bets, answers);
      }
      expect(
        counter(ctx, 'wager_transactions_total', { status: 'PROCESSED', replay: 'false' }) -
          processedBefore,
      ).toBe(SECTION_8_BURST);
    },
    TIMEOUT_MS,
  );
});

// ---- the same bet 50 times -----------------------------------------------------------------

describe('section 13, item 1, over HTTP: the same bet 50 times in parallel', () => {
  it(
    'answers one original and 49 replays, with one transaction, one balance and one debit',
    async () => {
      const wallet = await openWalletViaApi(ctx, '100.00');
      const submission = bet(ctx, wallet, '25.00');
      secretAmounts(ctx, '75.00');
      const transientBefore = counter(ctx, 'transient_failures_total', {
        reason: 'POOL_EXHAUSTED',
      });

      const responses = await raceOnLocks([wallet], Array(PARALLEL).fill(submission), {
        waiting: SAME_BET_WAITERS,
        blockedByHolder: 1,
      });

      expect(responses).toHaveLength(PARALLEL);
      expect(responses.filter((response) => response.status === 503)).toEqual([]);
      expect(new Set(responses.map((response) => response.status))).toEqual(new Set([200]));
      expect(responses.filter((response) => response.body.idempotentReplay === false)).toHaveLength(
        1,
      );
      expect(new Set(responses.map((response) => response.body.transactionId)).size).toBe(1);
      expect(new Set(responses.map((response) => JSON.stringify(response.body.balance)))).toEqual(
        new Set([JSON.stringify(money('75.00'))]),
      );
      const stored = await storedTransactions(ctx, wallet.id);
      expect(stored.map((row) => row.id)).toEqual([responses[0]?.body.transactionId as string]);
      expect(await debitCount(ctx, wallet.id)).toBe(1);
      expect((await ctx.api.get(`/wallets/${wallet.id}`)).body).toMatchObject({
        balance: money('75.00'),
        version: 2,
      });
      expect(counter(ctx, 'transient_failures_total', { reason: 'POOL_EXHAUSTED' })).toBe(
        transientBefore,
      );
    },
    TIMEOUT_MS,
  );
});

// ---- distinct wallets ----------------------------------------------------------------------

describe('section 13, item 3, over HTTP: distinct wallets in parallel', () => {
  it(
    `${DISTINCT_WALLETS} wallets wait on their own locks at the same time and all apply`,
    async () => {
      const wallets: WalletView[] = [];
      for (let index = 0; index < DISTINCT_WALLETS; index += 1) {
        wallets.push(await openWalletViaApi(ctx, '100.00'));
      }
      const free = await openWalletViaApi(ctx, '100.00');
      const holder = await holdWalletLocks(
        ctx.db.orm,
        wallets.map((wallet) => wallet.id),
      );
      let freeResponse: ApiResponse | undefined;
      const responses = Promise.all(
        wallets.map((wallet) => submit(ctx, bet(ctx, wallet, '25.00'))),
      );
      try {
        // Every request sits on its own wallet's lock, each blocked by the holder directly.
        const seen = await waitForLockWaiters(observer, holder.pid, {
          waiting: DISTINCT_WALLETS,
          blockedByHolder: DISTINCT_WALLETS,
        });
        expect(seen.blockedByHolder).toBe(DISTINCT_WALLETS);
        // A wallet nobody locked is applied while the others are still waiting.
        freeResponse = await submit(ctx, bet(ctx, free, '25.00'));
      } finally {
        await holder.release();
      }
      const results = await responses;

      expect(freeResponse?.status).toBe(200);
      expect(results.map(summary)).toEqual(
        results.map((response) => ({
          httpStatus: 200,
          transactionId: response.body.transactionId,
          status: 'PROCESSED',
          failureCode: undefined,
          balance: money('75.00'),
          idempotentReplay: false,
        })),
      );
      for (const wallet of [...wallets, free]) {
        expect(await debitCount(ctx, wallet.id)).toBe(1);
      }
    },
    TIMEOUT_MS,
  );

  it(
    'debits and credits interleaved on many wallets end at the algebraic sum',
    async () => {
      const wallets: WalletView[] = [];
      for (let index = 0; index < DISTINCT_WALLETS; index += 1) {
        wallets.push(await openWalletViaApi(ctx, '100.00'));
      }
      // Five bets and five wins of 10.00 per wallet: no order runs out of balance.
      const perWallet = wallets.map((wallet) =>
        Array.from({ length: 10 }, (_, index) =>
          bet(ctx, wallet, '10.00', { kind: index % 2 === 0 ? 'BET' : 'WIN' }),
        ),
      );

      const responses = await Promise.all(
        interleave(perWallet).map((submission) => submit(ctx, submission)),
      );

      expect(new Set(responses.map((response) => response.status))).toEqual(new Set([200]));
      for (const wallet of wallets) {
        expect((await ctx.api.get(`/wallets/${wallet.id}`)).body).toMatchObject({
          balance: money('100.00'),
          version: 11,
        });
      }
    },
    TIMEOUT_MS,
  );
});

// ---- one round, two outcomes ---------------------------------------------------------------

/** Rounds of each race below, each on a new wallet with a BET of 25.00 over 100.00. */
const SAME_BET_ROUNDS = 5;

async function creditCount(walletId: string): Promise<number> {
  const [row] = await ctx.db.sql<{ count: number }>(
    `SELECT count(*)::integer AS count FROM wallet_ledger_entries
      WHERE wallet_id = ? AND direction = 'CREDIT'`,
    [walletId],
  );
  return row?.count ?? -1;
}

/** A wallet of 100.00 with a processed BET of 25.00, and a submission builder over that BET. */
async function placedBet(): Promise<{
  wallet: WalletView;
  over: (kind: string, amount: string) => Submission;
}> {
  const wallet = await openWalletViaApi(ctx, '100.00');
  const placed = bet(ctx, wallet, '25.00');
  expect((await submit(ctx, placed)).status).toBe(200);
  return {
    wallet,
    over: (kind, amount) =>
      bet(ctx, wallet, amount, {
        kind,
        referenceExternalTransactionId: placed.body.externalTransactionId,
      }),
  };
}

function outcome(response: ApiResponse): string {
  return `${response.status} ${String(response.body.status)} ${String(response.body.failureCode)}`;
}

describe('a WIN and a REFUND of the same BET at the same time', () => {
  it(
    `either settle or refund the round, never both, on each of ${SAME_BET_ROUNDS} new wallets`,
    async () => {
      secretAmounts(ctx, '75.00', '115.00');
      for (let round = 0; round < SAME_BET_ROUNDS; round += 1) {
        const { wallet, over } = await placedBet();

        const [win, reversed] = await raceOnLocks(
          [wallet],
          [over('WIN', '40.00'), over('REFUND', '25.00')],
          { waiting: 2, blockedByHolder: 1 },
        );

        const pair = [outcome(win as ApiResponse), outcome(reversed as ApiResponse)];
        const winFirst = ['200 PROCESSED undefined', '422 REJECTED REFERENCE_ALREADY_SETTLED'];
        const reversalFirst = [
          '422 REJECTED REFERENCE_ALREADY_REVERSED',
          '200 PROCESSED undefined',
        ];
        expect([winFirst, reversalFirst]).toContainEqual(pair);
        const balance = pair[0] === winFirst[0] ? money('115.00') : money('100.00');
        expect([win?.body.balance, reversed?.body.balance]).toEqual([balance, balance]);

        // The opening and exactly one of the two credits.
        expect(await creditCount(wallet.id)).toBe(2);
        expect((await ctx.api.get(`/wallets/${wallet.id}`)).body).toMatchObject({
          balance,
          version: 3,
        });
        await expectWalletIntact(ctx.db, wallet.id);
      }
    },
    TIMEOUT_MS,
  );
});

describe('a WIN and a ROLLBACK of the same BET at the same time', () => {
  it(
    `apply both, or the ROLLBACK first closes the round to the WIN, on each of ${SAME_BET_ROUNDS} new wallets`,
    async () => {
      secretAmounts(ctx, '75.00', '115.00', '140.00');
      for (let round = 0; round < SAME_BET_ROUNDS; round += 1) {
        const { wallet, over } = await placedBet();

        const [win, reversed] = await raceOnLocks(
          [wallet],
          [over('WIN', '40.00'), over('ROLLBACK', '25.00')],
          { waiting: 2, blockedByHolder: 1 },
        );

        const pair = [outcome(win as ApiResponse), outcome(reversed as ApiResponse)];
        // The ROLLBACK reverts the BET whatever the WIN did; the WIN has a ROLLBACK of its own.
        const winFirst = ['200 PROCESSED undefined', '200 PROCESSED undefined'];
        const reversalFirst = [
          '422 REJECTED REFERENCE_ALREADY_REVERSED',
          '200 PROCESSED undefined',
        ];
        expect([winFirst, reversalFirst]).toContainEqual(pair);
        const both = pair[0] === winFirst[0];
        const balances = both
          ? [money('115.00'), money('140.00')]
          : [money('100.00'), money('100.00')];
        expect([win?.body.balance, reversed?.body.balance]).toEqual(balances);

        // The opening and the credits that applied.
        expect(await creditCount(wallet.id)).toBe(both ? 3 : 2);
        expect((await ctx.api.get(`/wallets/${wallet.id}`)).body).toMatchObject({
          balance: balances[1],
          version: both ? 4 : 3,
        });
        await expectWalletIntact(ctx.db, wallet.id);
      }
    },
    TIMEOUT_MS,
  );
});

/** New wallets on which a paid round is cancelled by both of its ROLLBACKs at once. */
const CANCELLED_ROUNDS = 10;

describe('the ROLLBACK of a WIN and the ROLLBACK of its BET at the same time', () => {
  it(
    `cancel the paid round back to the balance before the BET, on each of ${CANCELLED_ROUNDS} new wallets`,
    async () => {
      secretAmounts(ctx, '75.00', '125.00', '150.00');
      for (let round = 0; round < CANCELLED_ROUNDS; round += 1) {
        const { wallet, over } = await placedBet();
        const win = over('WIN', '50.00');
        expect((await submit(ctx, win)).status).toBe(200);
        const ofWin = bet(ctx, wallet, '50.00', {
          kind: 'ROLLBACK',
          referenceExternalTransactionId: win.body.externalTransactionId,
        });

        const ofBet = over('ROLLBACK', '25.00');
        // The lock queue tends to serve them in the order they were sent, so the order alternates.
        const sent = round % 2 === 0 ? [ofWin, ofBet] : [ofBet, ofWin];

        const responses = await raceOnLocks([wallet], sent, { waiting: 2, blockedByHolder: 1 });

        expect(responses.map(outcome)).toEqual([
          '200 PROCESSED undefined',
          '200 PROCESSED undefined',
        ]);
        // 75.00 after the ROLLBACK of the WIN first, 150.00 after the ROLLBACK of the BET first.
        const balances: unknown[] = [ofWin, ofBet].map(
          (submission) => responses[sent.indexOf(submission)]?.body.balance,
        );
        const winFirst: unknown[] = [money('75.00'), money('100.00')];
        const betFirst: unknown[] = [money('100.00'), money('150.00')];
        expect([winFirst, betFirst]).toContainEqual(balances);
        // The opening, the WIN and the stake back; the BET and the WIN taken back.
        expect(await creditCount(wallet.id)).toBe(3);
        expect(await debitCount(ctx, wallet.id)).toBe(2);
        expect((await ctx.api.get(`/wallets/${wallet.id}`)).body).toMatchObject({
          balance: money('100.00'),
          version: 5,
        });
        await expectWalletIntact(ctx.db, wallet.id);
      }
    },
    TIMEOUT_MS,
  );
});

describe('a REFUND and a ROLLBACK of the same BET at the same time', () => {
  it(
    `reverse the BET once, on each of ${SAME_BET_ROUNDS} new wallets`,
    async () => {
      for (let round = 0; round < SAME_BET_ROUNDS; round += 1) {
        const { wallet, over } = await placedBet();

        const responses = await raceOnLocks(
          [wallet],
          [over('REFUND', '25.00'), over('ROLLBACK', '25.00')],
          { waiting: 2, blockedByHolder: 1 },
        );

        expect(responses.map(outcome).sort()).toEqual([
          '200 PROCESSED undefined',
          '422 REJECTED REFERENCE_ALREADY_REVERSED',
        ]);
        expect(responses.map((response) => response.body.balance)).toEqual([
          money('100.00'),
          money('100.00'),
        ]);
        expect(await creditCount(wallet.id)).toBe(2);
        expect((await ctx.api.get(`/wallets/${wallet.id}`)).body).toMatchObject({
          balance: money('100.00'),
          version: 3,
        });
        await expectWalletIntact(ctx.db, wallet.id);
      }
    },
    TIMEOUT_MS,
  );
});

describe.each(['REFUND', 'ROLLBACK'])(
  'two distinct %s of the same BET at the same time',
  (kind) => {
    it(
      `reverse the BET once, on each of ${SAME_BET_ROUNDS} new wallets`,
      async () => {
        for (let round = 0; round < SAME_BET_ROUNDS; round += 1) {
          const { wallet, over } = await placedBet();
          const first = over(kind, '25.00');
          const second = over(kind, '25.00');
          expect(second.key).not.toBe(first.key);

          const responses = await raceOnLocks([wallet], [first, second], {
            waiting: 2,
            blockedByHolder: 1,
          });

          expect(responses.map(outcome).sort()).toEqual([
            '200 PROCESSED undefined',
            '422 REJECTED REFERENCE_ALREADY_REVERSED',
          ]);
          expect(responses.map((response) => response.body.balance)).toEqual([
            money('100.00'),
            money('100.00'),
          ]);
          // The opening and exactly one of the two credits.
          expect(await creditCount(wallet.id)).toBe(2);
          expect((await ctx.api.get(`/wallets/${wallet.id}`)).body).toMatchObject({
            balance: money('100.00'),
            version: 3,
          });
          await expectWalletIntact(ctx.db, wallet.id);
        }
      },
      TIMEOUT_MS,
    );
  },
);

describe('every wallet this file touched', () => {
  it('reconciles as consistent through the API and by SQL', async () => {
    expect(await expectEveryWalletConsistent(ctx)).toBeGreaterThan(SECTION_8_ROUNDS);
  });

  it('never logged a player id, amount, balance or key', () => {
    secretAmounts(ctx, '20.00', '90.00');
    expect(expectNoSensitiveLogs(ctx)).toBeGreaterThan(0);
  });
});
