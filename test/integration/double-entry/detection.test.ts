import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { seriesKey } from '../../../src/platform/in-memory-metrics.ts';
import { WagerTransactionStatus } from '../../../src/wagering/domain/wager-transaction-status.ts';
import type { ReconcileWalletOutcome } from '../../../src/wallet/application/wallet.contract.ts';
import { SystemLedgerEntryRecord } from '../../../src/wallet/infrastructure/persistence/system-ledger-entry.record.ts';
import type { WalletRow } from '../../../src/wallet/infrastructure/persistence/wallet.record.ts';
import type { WalletLedgerEntryRow } from '../../../src/wallet/infrastructure/persistence/wallet-ledger-entry.record.ts';
import { arrive } from '../pending-references/support.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import {
  counterpartRow,
  insertProcessedTransaction,
  insertRow,
  openWallet,
  sqlOf,
  walletBalances,
} from '../support/fixtures.ts';
import {
  brl,
  command,
  createHarness,
  unbalancedEntriesOf,
} from '../wagering-application/support.ts';
import { walletApplication } from '../wallet-application/support.ts';
import {
  bookTotalsByCurrency,
  checkedBooksOf,
  rowsOfTransaction,
  runLedgerCheck,
  unbalancedTransactions,
} from './support.ts';

/** A reconciliation report with every amount as decimal text. */
function reportOf(outcome: ReconcileWalletOutcome): Record<string, unknown> {
  if (outcome.type !== 'RECONCILED') {
    throw new Error(`expected RECONCILED, got ${outcome.type}`);
  }
  const { report } = outcome;
  return {
    ...report,
    storedBalance: report.storedBalance.toJSON(),
    calculatedBalance: report.calculatedBalance.toJSON(),
    difference: report.difference.toJSON(),
  };
}

// Unbalanced books can only be committed with triggers switched off for the transaction that
// writes them. Each case does that once, in a database of its own so the totals are its own, and
// shows how the books read afterwards: found, never repaired.

interface Forged {
  wallet: WalletRow;
  entry: WalletLedgerEntryRow;
}

/**
 * A WIN of 30.00 committed with the user triggers of wallets and of the wallet ledger off, so the
 * deferred check of its counterpart is never queued: the wallet moves, the entry is written, the
 * house side is not.
 */
async function forgeMissingCounterpart(db: TestDatabase): Promise<Forged> {
  const { wallet } = await openWallet(db);
  const entry = await db.runner.run(async () => {
    const em = db.runner.transactionalEntityManager();
    const sql = sqlOf(em);
    await sql('ALTER TABLE wallets DISABLE TRIGGER USER');
    await sql('ALTER TABLE wallet_ledger_entries DISABLE TRIGGER USER');
    const moved = await insertProcessedTransaction(
      db,
      {
        walletId: wallet.id,
        playerId: wallet.playerId,
        kind: 'WIN',
        amount: '30.00',
        withoutCounterpart: true,
      },
      em,
    );
    await sql('ALTER TABLE wallet_ledger_entries ENABLE TRIGGER USER');
    await sql('ALTER TABLE wallets ENABLE TRIGGER USER');
    return moved.entry;
  });
  if (entry === undefined) {
    throw new Error('the forged WIN wrote no entry');
  }
  return { wallet, entry };
}

/**
 * A BET of 25.00 whose counterpart says 20.00, committed with the user triggers of the house
 * ledger off: the counterpart exists, so the deferred check passes, but it does not cancel the
 * entry.
 */
async function forgeWrongAmount(db: TestDatabase): Promise<Forged> {
  const { wallet } = await openWallet(db);
  const entry = await db.runner.run(async () => {
    const em = db.runner.transactionalEntityManager();
    const sql = sqlOf(em);
    await sql('ALTER TABLE system_ledger_entries DISABLE TRIGGER USER');
    const moved = await insertProcessedTransaction(
      db,
      {
        walletId: wallet.id,
        playerId: wallet.playerId,
        kind: 'BET',
        amount: '25.00',
        withoutCounterpart: true,
      },
      em,
    );
    if (moved.entry === undefined) {
      throw new Error('the forged BET wrote no entry');
    }
    await insertRow(
      sql,
      db.orm,
      SystemLedgerEntryRecord,
      counterpartRow(moved.entry, 'STAKES', { amount: '20.00' }),
    );
    await sql('ALTER TABLE system_ledger_entries ENABLE TRIGGER USER');
    return moved.entry;
  });
  return { wallet, entry };
}

describe('a movement committed without its counterpart', () => {
  let db: TestDatabase;
  let forged: Forged;

  beforeAll(async () => {
    db = await createTestDatabase();
    forged = await forgeMissingCounterpart(db);
  });

  afterAll(async () => {
    await db?.drop();
  });

  it('shows as one unbalanced entry, with the stored balance still equal to the ledger', async () => {
    expect(await unbalancedEntriesOf(db, forged.wallet.id)).toEqual([
      { id: forged.entry.id, walletVersion: 2 },
    ]);
    expect(await walletBalances(db, forged.wallet.id)).toEqual({
      stored: '130.00',
      reconstructed: '130.00',
      entryCount: 2,
    });
    expect(await rowsOfTransaction(db, forged.entry.transactionId)).toEqual({
      entries: 1,
      counterparts: 0,
    });
    expect(await unbalancedTransactions(db)).toEqual([forged.entry.transactionId]);
    expect(await bookTotalsByCurrency(db)).toEqual({ BRL: '30.00' });
  });

  it('the wallet reconciliation answers consistent false with one unbalanced entry and zero difference, logs a warn line without amounts and counts one divergence', async () => {
    const app = walletApplication(db);
    const walletId = forged.wallet.id;

    const first = reportOf(await app.reconcile.execute(walletId));

    expect(first).toEqual({
      walletId,
      storedBalance: { amount: '130.00', currency: 'BRL' },
      calculatedBalance: { amount: '130.00', currency: 'BRL' },
      difference: { amount: '0.00', currency: 'BRL' },
      consistent: false,
      checkedEntries: 2,
      unbalancedEntries: 1,
    });
    expect(app.logger.lines.filter((line) => line.level === 'warn')).toEqual([
      {
        level: 'warn',
        fields: { walletId, checkedEntries: 2, unbalancedEntries: 1, consistent: false },
        message: 'wallet reconciliation found a divergence',
      },
    ]);
    const logged = app.logger.serialized();
    for (const secret of [forged.wallet.playerId, '130.00', '100.00', '30.00', 'playerId']) {
      expect(logged).not.toContain(secret);
    }
    const counters = app.metrics.snapshot().counters;
    expect(counters[seriesKey('wallet_reconciliation_divergences_total')]).toBe(1);
    expect(counters[seriesKey('wallet_reconciliations_total', { consistent: 'false' })]).toBe(1);

    // Reconciling corrects nothing: the same report, the entry still without its counterpart.
    expect(reportOf(await app.reconcile.execute(walletId))).toEqual(first);
    expect(await unbalancedEntriesOf(db, walletId)).toEqual([
      { id: forged.entry.id, walletVersion: 2 },
    ]);
    expect(await rowsOfTransaction(db, forged.entry.transactionId)).toEqual({
      entries: 1,
      counterparts: 0,
    });
  });

  it('the global check finds one unbalanced entry and BRL open, and ledger:check exits with 1', async () => {
    const expected = {
      balanced: false,
      unbalancedEntries: 1,
      currencies: [
        {
          currency: 'BRL',
          wallets: { credits: '130.00', debits: '0.00' },
          accounts: {
            FUNDING: { credits: '0.00', debits: '100.00' },
            STAKES: { credits: '0.00', debits: '0.00' },
            PAYOUTS: { credits: '0.00', debits: '0.00' },
          },
          storedBalances: '130.00',
          divergentWallets: 0,
          total: '30.00',
          storedBalancesMatch: true,
          balanced: false,
        },
      ],
    };

    expect(await checkedBooksOf(db)).toEqual(expected);
    const ledgerCheck = await runLedgerCheck(db);
    expect(ledgerCheck.code).toBe(1);
    expect(JSON.parse(ledgerCheck.stdout)).toEqual(expected);
    for (const output of [ledgerCheck.stdout, ledgerCheck.stderr]) {
      for (const secret of [
        forged.wallet.id,
        forged.wallet.playerId,
        forged.entry.id,
        forged.entry.transactionId,
        'playerId',
      ]) {
        expect(output).not.toContain(secret);
      }
    }
  });

  it('is never repaired: a later movement gets its own counterpart and the forged entry stays open', async () => {
    const harness = createHarness(db);
    const ref = { id: forged.wallet.id, playerId: forged.wallet.playerId };

    const bet = await arrive(harness, command(ref, { money: brl('10.00') }));

    expect(bet.status).toBe(WagerTransactionStatus.Processed);
    expect(await rowsOfTransaction(db, bet.id)).toEqual({ entries: 1, counterparts: 1 });
    expect(await unbalancedEntriesOf(db, forged.wallet.id)).toEqual([
      { id: forged.entry.id, walletVersion: 2 },
    ]);
    expect(await bookTotalsByCurrency(db)).toEqual({ BRL: '30.00' });
    expect(await walletBalances(db, forged.wallet.id)).toEqual({
      stored: '120.00',
      reconstructed: '120.00',
      entryCount: 3,
    });
  });
});

describe('a counterpart committed with another amount', () => {
  let db: TestDatabase;
  let forged: Forged;

  beforeAll(async () => {
    db = await createTestDatabase();
    forged = await forgeWrongAmount(db);
  });

  afterAll(async () => {
    await db?.drop();
  });

  it('shows as one unbalanced entry although every entry has a counterpart', async () => {
    expect(await rowsOfTransaction(db, forged.entry.transactionId)).toEqual({
      entries: 1,
      counterparts: 1,
    });
    expect(await unbalancedEntriesOf(db, forged.wallet.id)).toEqual([
      { id: forged.entry.id, walletVersion: 2 },
    ]);
    expect(await walletBalances(db, forged.wallet.id)).toEqual({
      stored: '75.00',
      reconstructed: '75.00',
      entryCount: 2,
    });
    expect(await unbalancedTransactions(db)).toEqual([forged.entry.transactionId]);
    expect(await bookTotalsByCurrency(db)).toEqual({ BRL: '-5.00' });
  });
});
