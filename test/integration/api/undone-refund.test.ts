import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import {
  createObserver,
  eventsOf,
  expectWalletIntact,
  ledgerOf,
} from '../wagering-application/support.ts';
import {
  type ApiContext,
  type ApiResponse,
  bet,
  expectEveryWalletConsistent,
  expectNoSensitiveLogs,
  holdWalletLocks,
  money,
  openWalletViaApi,
  type Submission,
  secretAmounts,
  startApi,
  submit,
  type WalletView,
  waitForLockWaiters,
} from './support.ts';

// A REFUND undone by a PROCESSED ROLLBACK, through HTTP against the real application. The round is
// open again (section 3: BET -> WIN | LOSS | REFUND | ROLLBACK), so a WIN or a LOSS of the BET is
// processed. The BET was still reversed once, and REFUND and ROLLBACK revert once (section 7), so a
// second reversal of the BET stays REFERENCE_ALREADY_REVERSED.

const TIMEOUT_MS = 30_000;
/** Rounds of the race below, each on a new wallet. */
const RACE_ROUNDS = 5;
const RACE_TIMEOUT_MS = 120_000;

let ctx: ApiContext;
let observer: MikroORM;

beforeAll(async () => {
  ctx = await startApi();
  observer = await createObserver(ctx.db);
  secretAmounts(ctx, '75.00', '125.00');
});

afterAll(async () => {
  await observer?.close(true);
  await ctx?.close();
});

/** "<http status> <status> <failureCode>" of an answer. */
function outcome(response: ApiResponse): string {
  return `${response.status} ${String(response.body.status)} ${String(response.body.failureCode)}`;
}

/** A transaction of `kind` on `wallet` that references the transaction `reference` submitted. */
function referencing(
  wallet: WalletView,
  reference: Submission,
  kind: string,
  amount: string,
): Submission {
  return bet(ctx, wallet, amount, {
    kind,
    referenceExternalTransactionId: reference.body.externalTransactionId,
  });
}

/** Submits and expects 200 PROCESSED with `balance`; returns the transaction id. */
async function processed(submission: Submission, balance: string): Promise<string> {
  const response = await submit(ctx, submission);
  expect([outcome(response), response.body.balance]).toEqual([
    '200 PROCESSED undefined',
    money(balance),
  ]);
  return String(response.body.transactionId);
}

interface Round {
  readonly wallet: WalletView;
  readonly placed: Submission;
  readonly betId: string;
  readonly refund: Submission;
  readonly refundId: string;
}

/** A wallet of 100.00 with a BET of 25.00 (75.00) and its REFUND (100.00), both processed. */
async function refundedBet(): Promise<Round> {
  const wallet = await openWalletViaApi(ctx, '100.00');
  const placed = bet(ctx, wallet, '25.00');
  const betId = await processed(placed, '75.00');
  const refund = referencing(wallet, placed, 'REFUND', '25.00');
  const refundId = await processed(refund, '100.00');
  return { wallet, placed, betId, refund, refundId };
}

/** refundedBet, then the ROLLBACK of the REFUND: the stake is debited again, 75.00. */
async function undoneRefund(): Promise<Round & { undoId: string }> {
  const round = await refundedBet();
  const undoId = await processed(
    referencing(round.wallet, round.refund, 'ROLLBACK', '25.00'),
    '75.00',
  );
  return { ...round, undoId };
}

async function walletNow(wallet: WalletView): Promise<{ balance: unknown; version: unknown }> {
  const { body } = await ctx.api.get(`/wallets/${wallet.id}`);
  return { balance: body.balance, version: body.version };
}

/** [direction, amount] of every ledger entry of the wallet, in version order. */
async function movements(wallet: WalletView): Promise<[string, string][]> {
  return (await ledgerOf(ctx.db, wallet.id)).map((entry) => [entry.direction, entry.amount]);
}

/**
 * Submits and expects 422 REJECTED REFERENCE_ALREADY_REVERSED with `balance`, recorded with its
 * rejection event only: no ledger entry, no link to the reference, the wallet unchanged. The same
 * request again replays that answer.
 */
async function expectAlreadyReversed(
  wallet: WalletView,
  submission: Submission,
  balance: string,
): Promise<void> {
  const before = await walletNow(wallet);
  const entriesBefore = await movements(wallet);

  const response = await submit(ctx, submission);

  expect(response.status).toBe(422);
  expect(response.body).toEqual({
    transactionId: expect.any(String),
    status: 'REJECTED',
    failureCode: 'REFERENCE_ALREADY_REVERSED',
    balance: money(balance),
    idempotentReplay: false,
  });
  const transactionId = String(response.body.transactionId);
  const view = await ctx.api.get(`/wagering/transactions/${transactionId}`);
  expect(view.body).toMatchObject({
    kind: submission.body.kind,
    status: 'REJECTED',
    failureCode: 'REFERENCE_ALREADY_REVERSED',
    referenceExternalTransactionId: submission.body.referenceExternalTransactionId,
  });
  expect(view.body).not.toContainKey('referenceTransactionId');
  expect((await eventsOf(ctx.db, transactionId)).map((event) => event.eventType)).toEqual([
    'WagerTransactionRejected',
  ]);
  expect(await movements(wallet)).toEqual(entriesBefore);
  expect(await walletNow(wallet)).toEqual(before);
  const again = await submit(ctx, submission);
  expect([again.status, again.body]).toEqual([422, { ...response.body, idempotentReplay: true }]);
  await expectWalletIntact(ctx.db, wallet.id);
}

describe('a BET whose REFUND a ROLLBACK undid', () => {
  it(
    'takes a WIN: processed, credited once, linked to the BET, with both events',
    async () => {
      const { wallet, placed, betId } = await undoneRefund();

      const response = await submit(ctx, referencing(wallet, placed, 'WIN', '50.00'));

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        transactionId: expect.any(String),
        status: 'PROCESSED',
        balance: money('125.00'),
        idempotentReplay: false,
      });
      const winId = String(response.body.transactionId);
      const view = await ctx.api.get(`/wagering/transactions/${winId}`);
      expect(view.body).toMatchObject({ kind: 'WIN', referenceTransactionId: betId });
      const entries = await ledgerOf(ctx.db, wallet.id);
      expect(entries.filter((entry) => entry.transactionId === winId)).toEqual([
        {
          transactionId: winId,
          direction: 'CREDIT',
          amount: '50.00',
          balanceBefore: '75.00',
          balanceAfter: '125.00',
          walletVersion: 5,
        },
      ]);
      const events = await eventsOf(ctx.db, winId);
      expect(events.map((event) => [event.eventType, event.aggregateId])).toEqual([
        ['WagerTransactionProcessed', winId],
        ['WalletBalanceChanged', wallet.id],
      ]);
      expect(events[0]?.payload.data).toMatchObject({ referenceTransactionId: betId });
      expect(await walletNow(wallet)).toEqual({ balance: money('125.00'), version: 5 });
      await expectWalletIntact(ctx.db, wallet.id);
    },
    TIMEOUT_MS,
  );

  it(
    'takes a LOSS: processed without a ledger entry, the balance as it was',
    async () => {
      const { wallet, placed, betId } = await undoneRefund();
      const entriesBefore = await movements(wallet);

      const response = await submit(ctx, referencing(wallet, placed, 'LOSS', '25.00'));

      expect([outcome(response), response.body.balance]).toEqual([
        '200 PROCESSED undefined',
        money('75.00'),
      ]);
      const lossId = String(response.body.transactionId);
      const view = await ctx.api.get(`/wagering/transactions/${lossId}`);
      expect(view.body).toMatchObject({ kind: 'LOSS', referenceTransactionId: betId });
      expect(await movements(wallet)).toEqual(entriesBefore);
      expect((await eventsOf(ctx.db, lossId)).map((event) => event.eventType)).toEqual([
        'WagerTransactionProcessed',
      ]);
      expect(await walletNow(wallet)).toEqual({ balance: money('75.00'), version: 4 });
      await expectWalletIntact(ctx.db, wallet.id);
    },
    TIMEOUT_MS,
  );

  it.each(['REFUND', 'ROLLBACK'])(
    'refuses a %s of the BET with 422 REFERENCE_ALREADY_REVERSED: it was reversed once already',
    async (kind) => {
      const { wallet, placed } = await undoneRefund();

      await expectAlreadyReversed(wallet, referencing(wallet, placed, kind, '25.00'), '75.00');

      expect(await movements(wallet)).toEqual([
        ['CREDIT', '100.00'],
        ['DEBIT', '25.00'],
        ['CREDIT', '25.00'],
        ['DEBIT', '25.00'],
      ]);
    },
    TIMEOUT_MS,
  );

  it(
    'refuses a second ROLLBACK of the REFUND with 422 REFERENCE_ALREADY_REVERSED',
    async () => {
      const { wallet, refund } = await undoneRefund();

      await expectAlreadyReversed(
        wallet,
        referencing(wallet, refund, 'ROLLBACK', '25.00'),
        '75.00',
      );
    },
    TIMEOUT_MS,
  );

  it(
    'rolls the WIN back, and still refuses a ROLLBACK of the BET: the stake comes back once',
    async () => {
      const { wallet, placed } = await undoneRefund();
      const win = referencing(wallet, placed, 'WIN', '50.00');
      await processed(win, '125.00');

      await processed(referencing(wallet, win, 'ROLLBACK', '50.00'), '75.00');
      await expectAlreadyReversed(
        wallet,
        referencing(wallet, placed, 'ROLLBACK', '25.00'),
        '75.00',
      );
      await expectAlreadyReversed(wallet, referencing(wallet, placed, 'REFUND', '25.00'), '75.00');

      // The stake debited, returned once and debited again; the WIN credited and taken back.
      expect(await movements(wallet)).toEqual([
        ['CREDIT', '100.00'],
        ['DEBIT', '25.00'],
        ['CREDIT', '25.00'],
        ['DEBIT', '25.00'],
        ['CREDIT', '50.00'],
        ['DEBIT', '50.00'],
      ]);
      expect(await walletNow(wallet)).toEqual({ balance: money('75.00'), version: 6 });
      const reconciliation = await ctx.api.post(`/wallets/${wallet.id}/reconciliation`);
      expect(reconciliation.body).toMatchObject({
        consistent: true,
        storedBalance: money('75.00'),
      });
      await expectWalletIntact(ctx.db, wallet.id);
    },
    TIMEOUT_MS,
  );
});

describe('a BET whose reversal still stands', () => {
  it.each(['WIN', 'LOSS'])(
    'refuses a %s after a REFUND nothing undid with 422 REFERENCE_ALREADY_REVERSED',
    async (kind) => {
      const { wallet, placed } = await refundedBet();

      await expectAlreadyReversed(wallet, referencing(wallet, placed, kind, '50.00'), '100.00');
    },
    TIMEOUT_MS,
  );

  it(
    'refuses a WIN after a ROLLBACK of the BET, which nothing can undo',
    async () => {
      const wallet = await openWalletViaApi(ctx, '100.00');
      const placed = bet(ctx, wallet, '25.00');
      await processed(placed, '75.00');
      const rollback = referencing(wallet, placed, 'ROLLBACK', '25.00');
      await processed(rollback, '100.00');

      // Section 7, rule 3: a ROLLBACK references a BET, a WIN or a REFUND, never a ROLLBACK.
      const undo = await submit(ctx, referencing(wallet, rollback, 'ROLLBACK', '25.00'));
      expect([outcome(undo), undo.body.balance]).toEqual([
        '422 REJECTED REFERENCE_KIND_NOT_ALLOWED',
        money('100.00'),
      ]);

      await expectAlreadyReversed(wallet, referencing(wallet, placed, 'WIN', '50.00'), '100.00');
      expect(await walletNow(wallet)).toEqual({ balance: money('100.00'), version: 3 });
    },
    TIMEOUT_MS,
  );
});

describe('a ROLLBACK of the REFUND and a WIN of the BET at the same time', () => {
  /** Fires both at once; resolves when PostgreSQL shows them queued on the held wallet lock. */
  async function raceOnLock(
    wallet: WalletView,
    submissions: readonly Submission[],
  ): Promise<ApiResponse[]> {
    const holder = await holdWalletLocks(ctx.db.orm, [wallet.id]);
    const responses = Promise.all(submissions.map((submission) => submit(ctx, submission)));
    try {
      await waitForLockWaiters(observer, holder.pid, { waiting: 2, blockedByHolder: 1 });
    } finally {
      await holder.release();
    }
    return responses;
  }

  /**
   * Holds the wallet lock, sends `first` and, once PostgreSQL shows it blocked by the holder, sends
   * `second`, which then queues behind first's tuple lock: on release they decide in that order.
   */
  async function queueInOrder(
    wallet: WalletView,
    first: Submission,
    second: Submission,
  ): Promise<[ApiResponse, ApiResponse]> {
    const holder = await holdWalletLocks(ctx.db.orm, [wallet.id]);
    const firstResponse = submit(ctx, first);
    let secondResponse: Promise<ApiResponse> | undefined;
    try {
      await waitForLockWaiters(observer, holder.pid, { waiting: 1, blockedByHolder: 1 });
      secondResponse = submit(ctx, second);
      await waitForLockWaiters(observer, holder.pid, { waiting: 2, blockedByHolder: 1 });
    } finally {
      await holder.release();
    }
    if (secondResponse === undefined) {
      throw new Error('the second request was never sent');
    }
    return [await firstResponse, await secondResponse];
  }

  // The WIN decided first, under the REFUND, or second, once the REFUND was undone.
  const WIN_FIRST: unknown[][] = [
    ['200 PROCESSED undefined', money('75.00')],
    ['422 REJECTED REFERENCE_ALREADY_REVERSED', money('100.00')],
  ];
  const UNDO_FIRST: unknown[][] = [
    ['200 PROCESSED undefined', money('75.00')],
    ['200 PROCESSED undefined', money('125.00')],
  ];

  /** [outcome, balance] of the ROLLBACK and of the WIN; the ledger and wallet that go with them. */
  async function expectDecided(
    wallet: WalletView,
    undo: ApiResponse,
    win: ApiResponse,
  ): Promise<unknown[][]> {
    const pair: unknown[][] = [
      [outcome(undo), undo.body.balance],
      [outcome(win), win.body.balance],
    ];
    expect([WIN_FIRST, UNDO_FIRST]).toContainEqual(pair);
    const winApplied = win.status === 200;
    // The opening, the BET, the REFUND and its ROLLBACK, plus the WIN only when it applied.
    expect(await movements(wallet)).toEqual([
      ['CREDIT', '100.00'],
      ['DEBIT', '25.00'],
      ['CREDIT', '25.00'],
      ['DEBIT', '25.00'],
      ...(winApplied ? ([['CREDIT', '50.00']] as [string, string][]) : []),
    ]);
    expect(await walletNow(wallet)).toEqual(
      winApplied
        ? { balance: money('125.00'), version: 5 }
        : { balance: money('75.00'), version: 4 },
    );
    await expectWalletIntact(ctx.db, wallet.id);
    return pair;
  }

  it(
    `either reopen the round before the WIN or refuse it, on each of ${RACE_ROUNDS} new wallets`,
    async () => {
      for (let round = 0; round < RACE_ROUNDS; round += 1) {
        const { wallet, placed, refund } = await refundedBet();

        const [undo, win] = (await raceOnLock(wallet, [
          referencing(wallet, refund, 'ROLLBACK', '25.00'),
          referencing(wallet, placed, 'WIN', '50.00'),
        ])) as [ApiResponse, ApiResponse];

        await expectDecided(wallet, undo, win);
      }
    },
    RACE_TIMEOUT_MS,
  );

  it(
    'decide in the order they queued on the lock: each of the two outcomes, on purpose',
    async () => {
      const undoQueuedFirst = await refundedBet();
      const [undo, win] = await queueInOrder(
        undoQueuedFirst.wallet,
        referencing(undoQueuedFirst.wallet, undoQueuedFirst.refund, 'ROLLBACK', '25.00'),
        referencing(undoQueuedFirst.wallet, undoQueuedFirst.placed, 'WIN', '50.00'),
      );
      expect(await expectDecided(undoQueuedFirst.wallet, undo, win)).toEqual(UNDO_FIRST);

      const winQueuedFirst = await refundedBet();
      const [lateWin, lateUndo] = await queueInOrder(
        winQueuedFirst.wallet,
        referencing(winQueuedFirst.wallet, winQueuedFirst.placed, 'WIN', '50.00'),
        referencing(winQueuedFirst.wallet, winQueuedFirst.refund, 'ROLLBACK', '25.00'),
      );
      expect(await expectDecided(winQueuedFirst.wallet, lateUndo, lateWin)).toEqual(WIN_FIRST);
    },
    RACE_TIMEOUT_MS,
  );
});

describe('every wallet this file touched', () => {
  it('reconciles as consistent through the API and by SQL', async () => {
    expect(await expectEveryWalletConsistent(ctx)).toBeGreaterThan(RACE_ROUNDS);
  });

  it('never logged a player id, amount, balance or key', () => {
    expect(expectNoSensitiveLogs(ctx)).toBeGreaterThan(0);
  });
});
