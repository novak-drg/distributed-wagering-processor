import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Money } from '../../../src/shared/money.ts';
import type { SubmitWagerTransactionCommand } from '../../../src/wagering/application/apply-wager-transaction.contract.ts';
import type { WagerTransaction } from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import { WagerTransactionStatus } from '../../../src/wagering/domain/wager-transaction-status.ts';
import { arrive, at, createWorker, report } from '../pending-references/support.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import {
  brl,
  command,
  createHarness,
  expectEveryWalletIntact,
  FixedClock,
  type WalletRef,
} from '../wagering-application/support.ts';
import { walletApplication } from '../wallet-application/support.ts';
import {
  bookTotalsByCurrency,
  checkedBooksOf,
  compactBookOf,
  houseTotals,
  ledgerSizes,
  rowsOfTransaction,
  runLedgerCheck,
  unbalancedTransactions,
} from './support.ts';

// Every kind of movement through the real use cases (opening, apply, the reference worker), then
// both sides of the books read back by SQL: one counterpart per entry, on the account of its
// kind and in the opposite direction, and every transaction and every currency adding up to zero.

let db: TestDatabase;

/** What the scenario left behind, for the assertions. */
interface Scenario {
  main: WalletRef;
  dollars: WalletRef;
  empty: WalletRef;
  loss: WagerTransaction;
  rejected: WagerTransaction;
  pending: WagerTransaction;
  /** The waiting transaction's rows before the worker ran. */
  pendingRowsBeforeWorker: { entries: number; counterparts: number };
  workerReport: unknown;
}

let scenario: Scenario;

function usd(amount: string): Money {
  return Money.from({ amount, currency: 'USD' });
}

async function open(playerId: string, initialBalance: Money): Promise<WalletRef> {
  const outcome = await walletApplication(db).open.execute(
    { playerId, initialBalance },
    { correlationId: 'correlation-open' },
  );
  if (outcome.type !== 'OPENED') {
    throw new Error(`expected OPENED, got ${outcome.type}`);
  }
  return { id: outcome.wallet.id, playerId };
}

async function play(): Promise<Scenario> {
  const start = new Date();
  const clock = new FixedClock(start);
  const harness = createHarness(db, { clock });
  const apply = (cmd: SubmitWagerTransactionCommand) => arrive(harness, cmd);

  const main = await open('player-main', brl('1000.00'));
  const dollars = await open('player-dollars', usd('500.00'));
  const empty = await open('player-empty', brl('0.00'));

  const on = (
    wallet: WalletRef,
    kind: WagerTransactionKind,
    money: Money,
    reference?: WagerTransaction,
  ) =>
    command(wallet, {
      kind,
      money,
      ...(reference === undefined
        ? {}
        : { referenceExternalTransactionId: reference.externalTransactionId }),
    });
  const { Bet, Win, Loss, Refund, Rollback } = WagerTransactionKind;

  const firstBet = await apply(on(main, Bet, brl('100.00')));
  await apply(on(main, Win, brl('250.00'), firstBet));
  const lostBet = await apply(on(main, Bet, brl('30.00')));
  const loss = await apply(on(main, Loss, brl('30.00'), lostBet));
  const refundedBet = await apply(on(main, Bet, brl('40.00')));
  await apply(on(main, Refund, brl('40.00'), refundedBet));
  const cancelledBet = await apply(on(main, Bet, brl('20.00')));
  await apply(on(main, Rollback, brl('20.00'), cancelledBet));
  const cancelledWin = await apply(on(main, Win, brl('75.00')));
  await apply(on(main, Rollback, brl('75.00'), cancelledWin));
  const betOfCancelledRefund = await apply(on(main, Bet, brl('10.00')));
  const cancelledRefund = await apply(on(main, Refund, brl('10.00'), betOfCancelledRefund));
  await apply(on(main, Rollback, brl('10.00'), cancelledRefund));
  const rejected = await apply(on(main, Bet, brl('5000.00')));
  const pending = await apply(
    command(main, {
      kind: Refund,
      money: brl('15.00'),
      referenceExternalTransactionId: 'ext-late-bet',
    }),
  );
  const pendingRowsBeforeWorker = await rowsOfTransaction(db, pending.id);
  await apply(command(main, { externalTransactionId: 'ext-late-bet', money: brl('15.00') }));
  clock.set(at(start, 1_000));
  const workerReport = await createWorker(db, { clock }).worker.runOnce();

  await apply(on(dollars, Bet, usd('120.00')));
  await apply(on(dollars, Win, usd('30.00')));

  return {
    main,
    dollars,
    empty,
    loss,
    rejected,
    pending,
    pendingRowsBeforeWorker,
    workerReport,
  };
}

beforeAll(async () => {
  db = await createTestDatabase();
  scenario = await play();
}, 30_000);

afterAll(async () => {
  await db?.drop();
});

describe('a wallet moved through every kind of transaction', () => {
  it('gives every entry one counterpart on the account of its kind, in the opposite direction', async () => {
    expect(await compactBookOf(db, scenario.main.id)).toEqual([
      ['OPENING', null, 'CREDIT', '1000.00', 'FUNDING', 'DEBIT'],
      ['BET', null, 'DEBIT', '100.00', 'STAKES', 'CREDIT'],
      ['WIN', 'BET', 'CREDIT', '250.00', 'PAYOUTS', 'DEBIT'],
      ['BET', null, 'DEBIT', '30.00', 'STAKES', 'CREDIT'],
      ['BET', null, 'DEBIT', '40.00', 'STAKES', 'CREDIT'],
      ['REFUND', 'BET', 'CREDIT', '40.00', 'STAKES', 'DEBIT'],
      ['BET', null, 'DEBIT', '20.00', 'STAKES', 'CREDIT'],
      ['ROLLBACK', 'BET', 'CREDIT', '20.00', 'STAKES', 'DEBIT'],
      ['WIN', null, 'CREDIT', '75.00', 'PAYOUTS', 'DEBIT'],
      ['ROLLBACK', 'WIN', 'DEBIT', '75.00', 'PAYOUTS', 'CREDIT'],
      ['BET', null, 'DEBIT', '10.00', 'STAKES', 'CREDIT'],
      ['REFUND', 'BET', 'CREDIT', '10.00', 'STAKES', 'DEBIT'],
      ['ROLLBACK', 'REFUND', 'DEBIT', '10.00', 'STAKES', 'CREDIT'],
      ['BET', null, 'DEBIT', '15.00', 'STAKES', 'CREDIT'],
      ['REFUND', 'BET', 'CREDIT', '15.00', 'STAKES', 'DEBIT'],
    ]);
    expect(await compactBookOf(db, scenario.dollars.id)).toEqual([
      ['OPENING', null, 'CREDIT', '500.00', 'FUNDING', 'DEBIT'],
      ['BET', null, 'DEBIT', '120.00', 'STAKES', 'CREDIT'],
      ['WIN', null, 'CREDIT', '30.00', 'PAYOUTS', 'DEBIT'],
    ]);
    expect(await ledgerSizes(db)).toEqual({ entries: 18, counterparts: 18 });
  });

  it('writes no entry and no counterpart for a LOSS, a rejected bet or a wallet opened at zero', async () => {
    expect(scenario.loss.status).toBe(WagerTransactionStatus.Processed);
    expect(scenario.rejected.status).toBe(WagerTransactionStatus.Rejected);
    expect(await rowsOfTransaction(db, scenario.loss.id)).toEqual({ entries: 0, counterparts: 0 });
    expect(await rowsOfTransaction(db, scenario.rejected.id)).toEqual({
      entries: 0,
      counterparts: 0,
    });
    expect(await compactBookOf(db, scenario.empty.id)).toEqual([]);
  });

  it('gives a transaction waiting for its reference its counterpart only when the worker processes it', async () => {
    expect(scenario.pending.status).toBe(WagerTransactionStatus.PendingReference);
    expect(scenario.pendingRowsBeforeWorker).toEqual({ entries: 0, counterparts: 0 });
    expect(scenario.workerReport).toEqual(report({ examined: 1, processed: 1 }));
    expect(await rowsOfTransaction(db, scenario.pending.id)).toEqual({
      entries: 1,
      counterparts: 1,
    });
  });

  it('balances every transaction across both ledgers', async () => {
    expect(await unbalancedTransactions(db)).toEqual([]);
  });

  it('balances every currency across both ledgers, with each house account holding what moved through it', async () => {
    expect(await bookTotalsByCurrency(db)).toEqual({ BRL: '0.00', USD: '0.00' });
    expect(await houseTotals(db)).toEqual({
      'BRL FUNDING': '-1000.00',
      'BRL PAYOUTS': '-250.00',
      'BRL STAKES': '140.00',
      'USD FUNDING': '-500.00',
      'USD PAYOUTS': '-30.00',
      'USD STAKES': '120.00',
    });
    expect(await expectEveryWalletIntact(db)).toBe(3);
  });

  it('the global check of the books finds every currency closed and no unbalanced entry', async () => {
    const expected = {
      balanced: true,
      unbalancedEntries: 0,
      currencies: [
        {
          currency: 'BRL',
          wallets: { credits: '1410.00', debits: '300.00' },
          accounts: {
            FUNDING: { credits: '0.00', debits: '1000.00' },
            STAKES: { credits: '225.00', debits: '85.00' },
            PAYOUTS: { credits: '75.00', debits: '325.00' },
          },
          storedBalances: '1110.00',
          divergentWallets: 0,
          total: '0.00',
          storedBalancesMatch: true,
          balanced: true,
        },
        {
          currency: 'USD',
          wallets: { credits: '530.00', debits: '120.00' },
          accounts: {
            FUNDING: { credits: '0.00', debits: '500.00' },
            STAKES: { credits: '120.00', debits: '0.00' },
            PAYOUTS: { credits: '0.00', debits: '30.00' },
          },
          storedBalances: '410.00',
          divergentWallets: 0,
          total: '0.00',
          storedBalancesMatch: true,
          balanced: true,
        },
      ],
    };

    expect(await checkedBooksOf(db)).toEqual(expected);
    const ledgerCheck = await runLedgerCheck(db);
    expect(ledgerCheck.code).toBe(0);
    expect(JSON.parse(ledgerCheck.stdout)).toEqual(expected);
    for (const wallet of [scenario.main, scenario.dollars, scenario.empty]) {
      expect(ledgerCheck.stdout).not.toContain(wallet.id);
      expect(ledgerCheck.stdout).not.toContain(wallet.playerId);
    }
  });
});
