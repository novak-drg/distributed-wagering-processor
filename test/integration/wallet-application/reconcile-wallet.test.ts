import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { seriesKey } from '../../../src/platform/in-memory-metrics.ts';
import { WagerTransactionRecord } from '../../../src/wagering/infrastructure/persistence/wager-transaction.record.ts';
import type {
  ReconcileWalletOutcome,
  ReconciliationReport,
} from '../../../src/wallet/application/wallet.contract.ts';
import { SystemLedgerEntryRecord } from '../../../src/wallet/infrastructure/persistence/system-ledger-entry.record.ts';
import {
  WalletLedgerEntryRecord,
  type WalletLedgerEntryRow,
} from '../../../src/wallet/infrastructure/persistence/wallet-ledger-entry.record.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import {
  counterpartRow,
  insertProcessedTransaction,
  newId,
  openEmptyWallet,
  openWallet,
  type ProcessedTransactionFixture,
  sqlOf,
  transactionRow,
  walletBalances,
} from '../support/fixtures.ts';
import { markSensitiveAmount } from '../support/log-hygiene.ts';
import { unbalancedEntriesOf } from '../wagering-application/support.ts';
import { CURRENCY, deferred, walletApplication } from './support.ts';

// Balances and amounts these tests expect: no log line may hold them.
markSensitiveAmount(
  '0.00',
  '5.00',
  '20.00',
  '30.00',
  '40.00',
  '50.00',
  '55.00',
  '60.00',
  '70.00',
  '105.00',
);

/** The Money maximum, NUMERIC(19,2). */
const MAX = '99999999999999999.99';
markSensitiveAmount(
  MAX,
  `-${MAX}`,
  '25.00',
  '100000000000000000.00',
  '-0.01',
  '199999999999999999.98',
);

// ReconcileWalletUseCase over the real repositories. Divergences cannot be committed while the
// triggers are on, so they are forged with the user triggers of one table switched off for the
// statements that break the rule.

const RECONCILIATIONS_CONSISTENT = seriesKey('wallet_reconciliations_total', {
  consistent: 'true',
});
const RECONCILIATIONS_DIVERGENT = seriesKey('wallet_reconciliations_total', {
  consistent: 'false',
});
const DIVERGENCES = seriesKey('wallet_reconciliation_divergences_total');

let db: TestDatabase;

beforeAll(async () => {
  // Divergent wallets are forged by SQL: what the reconciliation must report.
  db = await createTestDatabase({ walletsDivergeOnPurpose: true });
});

afterAll(async () => {
  await db?.drop();
});

/** The report as plain values, money as decimal strings. */
function reportOf(outcome: ReconcileWalletOutcome) {
  if (outcome.type !== 'RECONCILED') {
    throw new Error(`expected RECONCILED, got ${outcome.type}`);
  }
  const report: ReconciliationReport = outcome.report;
  for (const money of [report.storedBalance, report.calculatedBalance, report.difference]) {
    expect(money.currency).toBe(CURRENCY);
  }
  return {
    walletId: report.walletId,
    storedBalance: report.storedBalance.toJSON().amount,
    calculatedBalance: report.calculatedBalance.toJSON().amount,
    difference: report.difference.toJSON().amount,
    consistent: report.consistent,
    checkedEntries: report.checkedEntries,
    unbalancedEntries: report.unbalancedEntries,
  };
}

/** Commits a new stored balance with no ledger entry: the wallets triggers off for that UPDATE. */
async function forgeStoredBalance(walletId: string, balance: string): Promise<void> {
  await db.orm.em.fork().transactional(async (em) => {
    const sql = sqlOf(em);
    await sql('ALTER TABLE wallets DISABLE TRIGGER USER');
    await sql('UPDATE wallets SET balance = ? WHERE id = ?', [balance, walletId]);
    await sql('ALTER TABLE wallets ENABLE TRIGGER USER');
  });
}

/**
 * Commits a PROCESSED BET of `amount` and a DEBIT entry from `amount` to 0.00 at version 2 on a
 * wallet whose balance stays where it is: the ledger triggers off for that INSERT. The entry still
 * gets its house counterpart, so the only divergence is between balance and ledger.
 */
async function forgeDebitEntry(
  wallet: { id: string; playerId: string },
  amount: string,
): Promise<void> {
  await db.orm.em.fork().transactional(async (em) => {
    const sql = sqlOf(em);
    const bet = transactionRow({
      walletId: wallet.id,
      playerId: wallet.playerId,
      kind: 'BET',
      status: 'PROCESSED',
      amount,
      observedBalanceAmount: '0.00',
    });
    await em.insert(WagerTransactionRecord, bet);
    const entry: WalletLedgerEntryRow = {
      id: newId(),
      walletId: wallet.id,
      transactionId: bet.id,
      direction: 'DEBIT',
      amount,
      currency: CURRENCY,
      balanceBefore: amount,
      balanceAfter: '0.00',
      walletVersion: 2,
      createdAt: new Date(),
    };
    await sql('ALTER TABLE wallet_ledger_entries DISABLE TRIGGER USER');
    await em.insert(WalletLedgerEntryRecord, entry);
    await sql('ALTER TABLE wallet_ledger_entries ENABLE TRIGGER USER');
    await em.insert(SystemLedgerEntryRecord, counterpartRow(entry, 'STAKES'));
  });
}

interface ForgedEntry {
  kind: 'BET' | 'WIN';
  amount: string;
  balanceBefore: string;
  balanceAfter: string;
}

/**
 * Commits a PROCESSED transaction and its entry for each of `entries`, from version 2 on, each with
 * its house counterpart, on a wallet whose balance stays where it is: the wallet ledger triggers off
 * for those INSERTs. Each row still passes its CHECKs; only balance and ledger diverge.
 */
async function forgeEntries(
  wallet: { id: string; playerId: string },
  entries: readonly ForgedEntry[],
): Promise<void> {
  await db.orm.em.fork().transactional(async (em) => {
    const sql = sqlOf(em);
    const rows = entries.map((forged, index) => {
      const transaction = transactionRow({
        walletId: wallet.id,
        playerId: wallet.playerId,
        kind: forged.kind,
        status: 'PROCESSED',
        amount: forged.amount,
        observedBalanceAmount: forged.balanceAfter,
      });
      const entry: WalletLedgerEntryRow = {
        id: newId(),
        walletId: wallet.id,
        transactionId: transaction.id,
        direction: forged.kind === 'BET' ? 'DEBIT' : 'CREDIT',
        amount: forged.amount,
        currency: CURRENCY,
        balanceBefore: forged.balanceBefore,
        balanceAfter: forged.balanceAfter,
        walletVersion: index + 2,
        createdAt: new Date(),
      };
      return { transaction, entry, account: forged.kind === 'BET' ? 'STAKES' : 'PAYOUTS' } as const;
    });
    for (const { transaction } of rows) {
      await em.insert(WagerTransactionRecord, transaction);
    }
    await sql('ALTER TABLE wallet_ledger_entries DISABLE TRIGGER USER');
    for (const { entry } of rows) {
      await em.insert(WalletLedgerEntryRecord, entry);
    }
    await sql('ALTER TABLE wallet_ledger_entries ENABLE TRIGGER USER');
    for (const { entry, account } of rows) {
      await em.insert(SystemLedgerEntryRecord, counterpartRow(entry, account));
    }
  });
}

function entryOf(fixture: ProcessedTransactionFixture) {
  if (fixture.entry === undefined) {
    throw new Error('the forged movement wrote no ledger entry');
  }
  return fixture.entry;
}

/**
 * Commits a PROCESSED `kind` of `amount` whose wallet movement and ledger entry are right but have
 * no house counterpart: the ledger triggers off for that transaction, so the counterpart check at
 * COMMIT is never queued. Balance and ledger still agree.
 */
async function forgeEntryWithoutCounterpart(
  wallet: { id: string; playerId: string },
  kind: 'BET' | 'WIN',
  amount: string,
) {
  return db.orm.em.fork().transactional(async (em) => {
    const sql = sqlOf(em);
    await sql('ALTER TABLE wallet_ledger_entries DISABLE TRIGGER USER');
    const forged = await insertProcessedTransaction(
      db,
      { walletId: wallet.id, playerId: wallet.playerId, kind, amount, withoutCounterpart: true },
      em,
    );
    await sql('ALTER TABLE wallet_ledger_entries ENABLE TRIGGER USER');
    return entryOf(forged);
  });
}

/**
 * Commits a PROCESSED BET of `amount` whose counterpart has `counterpartAmount` instead: the
 * system ledger triggers off for that INSERT only. Balance and ledger still agree.
 */
async function forgeCounterpartAmount(
  wallet: { id: string; playerId: string },
  amount: string,
  counterpartAmount: string,
) {
  return db.orm.em.fork().transactional(async (em) => {
    const sql = sqlOf(em);
    const entry = entryOf(
      await insertProcessedTransaction(
        db,
        {
          walletId: wallet.id,
          playerId: wallet.playerId,
          kind: 'BET',
          amount,
          withoutCounterpart: true,
        },
        em,
      ),
    );
    await sql('ALTER TABLE system_ledger_entries DISABLE TRIGGER USER');
    await em.insert(
      SystemLedgerEntryRecord,
      counterpartRow(entry, 'STAKES', { amount: counterpartAmount }),
    );
    await sql('ALTER TABLE system_ledger_entries ENABLE TRIGGER USER');
    return entry;
  });
}

/** The wallet row, its ledger and the house side of it as they are now, to prove nothing was corrected. */
async function snapshot(walletId: string) {
  const [wallet] = await db.sql<{ balance: string; version: number; updated_at: string }>(
    'SELECT balance::text AS balance, version, updated_at::text AS updated_at FROM wallets WHERE id = ?',
    [walletId],
  );
  const [counterparts] = await db.sql<{ count: number; digest: string }>(
    `SELECT count(*)::integer AS count,
            md5(COALESCE(string_agg(s::text, '|' ORDER BY s::text), '')) AS digest
       FROM system_ledger_entries s
       JOIN wallet_ledger_entries e ON e.id = s.wallet_entry_id
      WHERE e.wallet_id = ?`,
    [walletId],
  );
  return { wallet, ledger: await walletBalances(db, walletId), counterparts };
}

describe('a consistent wallet', () => {
  it('reports the stored balance equal to the ledger after several movements, and counts it', async () => {
    const { wallet } = await openWallet(db, { balance: '100.00' });
    for (const [kind, amount] of [
      ['BET', '30.00'],
      ['WIN', '50.00'],
      ['BET', '20.00'],
    ] as const) {
      await insertProcessedTransaction(db, {
        walletId: wallet.id,
        playerId: wallet.playerId,
        kind,
        amount,
      });
    }
    const app = walletApplication(db);

    const report = reportOf(await app.reconcile.execute(wallet.id));

    expect(report).toEqual({
      walletId: wallet.id,
      storedBalance: '100.00',
      calculatedBalance: '100.00',
      difference: '0.00',
      consistent: true,
      checkedEntries: 4,
      unbalancedEntries: 0,
    });
    expect(app.runner.runs).toBe(1);
    expect(app.metrics.snapshot().counters).toEqual({ [RECONCILIATIONS_CONSISTENT]: 1 });
    expect(app.logger.lines).toEqual([]);
  });

  it('reports a zero-balance wallet without entries as consistent', async () => {
    const { wallet } = await openEmptyWallet(db);
    const app = walletApplication(db);

    expect(reportOf(await app.reconcile.execute(wallet.id))).toEqual({
      walletId: wallet.id,
      storedBalance: '0.00',
      calculatedBalance: '0.00',
      difference: '0.00',
      consistent: true,
      checkedEntries: 0,
      unbalancedEntries: 0,
    });
  });
});

describe('a divergent wallet', () => {
  it('reports a positive difference when the stored balance is above the ledger, and corrects nothing', async () => {
    const { wallet } = await openWallet(db, { balance: '100.00' });
    await forgeStoredBalance(wallet.id, '105.00');
    const before = await snapshot(wallet.id);
    const app = walletApplication(db);

    const report = reportOf(await app.reconcile.execute(wallet.id));

    expect(report).toEqual({
      walletId: wallet.id,
      storedBalance: '105.00',
      calculatedBalance: '100.00',
      difference: '5.00',
      consistent: false,
      checkedEntries: 1,
      unbalancedEntries: 0,
    });
    expect(await snapshot(wallet.id)).toEqual(before);
    expect(before.ledger).toEqual({ stored: '105.00', reconstructed: '100.00', entryCount: 1 });
    expect(app.metrics.snapshot().counters).toEqual({
      [DIVERGENCES]: 1,
      [RECONCILIATIONS_DIVERGENT]: 1,
    });
    expect(app.logger.lines).toEqual([
      {
        level: 'warn',
        fields: { walletId: wallet.id, checkedEntries: 1, unbalancedEntries: 0, consistent: false },
        message: 'wallet reconciliation found a divergence',
      },
    ]);
    const logged = app.logger.serialized();
    for (const value of ['105.00', '100.00', '5.00', wallet.playerId]) {
      expect(logged).not.toContain(value);
    }

    // Reconciling again finds the same divergence: the first run changed nothing.
    expect(reportOf(await app.reconcile.execute(wallet.id))).toEqual(report);
    expect(app.metrics.snapshot().counters).toEqual({
      [DIVERGENCES]: 2,
      [RECONCILIATIONS_DIVERGENT]: 2,
    });
  });

  it('reports a negative difference when the stored balance is below the ledger', async () => {
    const { wallet } = await openWallet(db, { balance: '100.00' });
    await insertProcessedTransaction(db, {
      walletId: wallet.id,
      playerId: wallet.playerId,
      kind: 'BET',
      amount: '40.00',
    });
    await forgeStoredBalance(wallet.id, '55.00');
    const before = await snapshot(wallet.id);
    const app = walletApplication(db);

    const report = reportOf(await app.reconcile.execute(wallet.id));

    expect(report).toEqual({
      walletId: wallet.id,
      storedBalance: '55.00',
      calculatedBalance: '60.00',
      difference: '-5.00',
      consistent: false,
      checkedEntries: 2,
      unbalancedEntries: 0,
    });
    expect(await snapshot(wallet.id)).toEqual(before);
    expect(app.metrics.snapshot().counters).toEqual({
      [DIVERGENCES]: 1,
      [RECONCILIATIONS_DIVERGENT]: 1,
    });
    expect(app.logger.lines.map((line) => [line.level, line.fields])).toEqual([
      ['warn', { walletId: wallet.id, checkedEntries: 2, unbalancedEntries: 0, consistent: false }],
    ]);
    const logged = app.logger.serialized();
    for (const value of ['55.00', '60.00', '5.00']) {
      expect(logged).not.toContain(value);
    }
  });

  it('reports a negative calculated balance when the ledger debits more than it credits', async () => {
    const { wallet } = await openEmptyWallet(db);
    await forgeDebitEntry(wallet, '50.00');
    const before = await snapshot(wallet.id);
    const app = walletApplication(db);

    const report = reportOf(await app.reconcile.execute(wallet.id));

    expect(report).toEqual({
      walletId: wallet.id,
      storedBalance: '0.00',
      calculatedBalance: '-50.00',
      difference: '50.00',
      consistent: false,
      checkedEntries: 1,
      unbalancedEntries: 0,
    });
    expect(await snapshot(wallet.id)).toEqual(before);
    expect(app.metrics.snapshot().counters).toEqual({
      [DIVERGENCES]: 1,
      [RECONCILIATIONS_DIVERGENT]: 1,
    });
  });
});

describe('ledger sums beyond the range of Money', () => {
  it('reports a wallet at the maximum as consistent although its credits pass the maximum', async () => {
    const { wallet } = await openWallet(db, { balance: MAX });
    for (const kind of ['BET', 'WIN'] as const) {
      await insertProcessedTransaction(db, {
        walletId: wallet.id,
        playerId: wallet.playerId,
        kind,
        amount: '25.00',
      });
    }
    const app = walletApplication(db);

    const report = reportOf(await app.reconcile.execute(wallet.id));

    expect(report).toEqual({
      walletId: wallet.id,
      storedBalance: MAX,
      calculatedBalance: MAX,
      difference: '0.00',
      consistent: true,
      checkedEntries: 3,
      unbalancedEntries: 0,
    });
    expect(app.metrics.snapshot().counters).toEqual({ [RECONCILIATIONS_CONSISTENT]: 1 });
    expect(app.logger.lines).toEqual([]);
    const balances = await walletBalances(db, wallet.id);
    expect(balances.stored).toBe(balances.reconstructed);
  });

  it('reports a calculated balance above the maximum as a divergence, and corrects nothing', async () => {
    const { wallet } = await openWallet(db, { balance: MAX });
    // A WIN of 0.01 in the ledger that never reached the balance.
    await forgeEntries(wallet, [
      { kind: 'WIN', amount: '0.01', balanceBefore: '0.00', balanceAfter: '0.01' },
    ]);
    const before = await snapshot(wallet.id);
    const app = walletApplication(db);

    const report = reportOf(await app.reconcile.execute(wallet.id));

    expect(report).toEqual({
      walletId: wallet.id,
      storedBalance: MAX,
      calculatedBalance: '100000000000000000.00',
      difference: '-0.01',
      consistent: false,
      checkedEntries: 2,
      unbalancedEntries: 0,
    });
    expect(await snapshot(wallet.id)).toEqual(before);
    expect(app.metrics.snapshot().counters).toEqual({
      [DIVERGENCES]: 1,
      [RECONCILIATIONS_DIVERGENT]: 1,
    });
    expect(app.logger.lines.map((line) => [line.level, line.fields])).toEqual([
      ['warn', { walletId: wallet.id, checkedEntries: 2, unbalancedEntries: 0, consistent: false }],
    ]);
  });

  it('reports a difference above the maximum as a divergence, and corrects nothing', async () => {
    const { wallet } = await openWallet(db, { balance: MAX });
    // Two BETs of the maximum in the ledger that never reached the balance.
    const betOfMax = {
      kind: 'BET',
      amount: MAX,
      balanceBefore: MAX,
      balanceAfter: '0.00',
    } as const;
    await forgeEntries(wallet, [betOfMax, betOfMax]);
    const before = await snapshot(wallet.id);
    const app = walletApplication(db);

    const report = reportOf(await app.reconcile.execute(wallet.id));

    expect(report).toEqual({
      walletId: wallet.id,
      storedBalance: MAX,
      calculatedBalance: `-${MAX}`,
      difference: '199999999999999999.98',
      consistent: false,
      checkedEntries: 3,
      unbalancedEntries: 0,
    });
    expect(await snapshot(wallet.id)).toEqual(before);
    expect(app.metrics.snapshot().counters).toEqual({
      [DIVERGENCES]: 1,
      [RECONCILIATIONS_DIVERGENT]: 1,
    });
    const logged = app.logger.serialized();
    for (const value of [MAX, '199999999999999999.98']) {
      expect(logged).not.toContain(value);
    }
  });
});

describe('an unbalanced ledger', () => {
  it('reports an entry without its counterpart as a divergence even with a zero difference, and corrects nothing', async () => {
    const { wallet } = await openWallet(db, { balance: '100.00' });
    await insertProcessedTransaction(db, {
      walletId: wallet.id,
      playerId: wallet.playerId,
      kind: 'BET',
      amount: '30.00',
    });
    const forged = await forgeEntryWithoutCounterpart(wallet, 'WIN', '20.00');
    const before = await snapshot(wallet.id);
    const app = walletApplication(db);

    const report = reportOf(await app.reconcile.execute(wallet.id));

    expect(report).toEqual({
      walletId: wallet.id,
      storedBalance: '90.00',
      calculatedBalance: '90.00',
      difference: '0.00',
      consistent: false,
      checkedEntries: 3,
      unbalancedEntries: 1,
    });
    expect(await unbalancedEntriesOf(db, wallet.id)).toEqual([{ id: forged.id, walletVersion: 3 }]);
    expect(await snapshot(wallet.id)).toEqual(before);
    expect(before.counterparts?.count).toBe(2);
    expect(app.metrics.snapshot().counters).toEqual({
      [DIVERGENCES]: 1,
      [RECONCILIATIONS_DIVERGENT]: 1,
    });
    expect(app.logger.lines).toEqual([
      {
        level: 'warn',
        fields: { walletId: wallet.id, checkedEntries: 3, unbalancedEntries: 1, consistent: false },
        message: 'wallet reconciliation found a divergence',
      },
    ]);
    const logged = app.logger.serialized();
    for (const value of ['90.00', '30.00', '20.00', wallet.playerId]) {
      expect(logged).not.toContain(value);
    }

    // Reconciling again finds the same divergence: the first run wrote no counterpart.
    expect(reportOf(await app.reconcile.execute(wallet.id))).toEqual(report);
    expect(await snapshot(wallet.id)).toEqual(before);
    expect(app.metrics.snapshot().counters).toEqual({
      [DIVERGENCES]: 2,
      [RECONCILIATIONS_DIVERGENT]: 2,
    });
  });

  it('reports a counterpart that does not cancel its entry', async () => {
    const { wallet } = await openWallet(db, { balance: '100.00' });
    await forgeCounterpartAmount(wallet, '30.00', '31.00');
    const app = walletApplication(db);

    expect(reportOf(await app.reconcile.execute(wallet.id))).toEqual({
      walletId: wallet.id,
      storedBalance: '70.00',
      calculatedBalance: '70.00',
      difference: '0.00',
      consistent: false,
      checkedEntries: 2,
      unbalancedEntries: 1,
    });
    expect(app.metrics.snapshot().counters).toEqual({
      [DIVERGENCES]: 1,
      [RECONCILIATIONS_DIVERGENT]: 1,
    });
    expect(app.logger.serialized()).not.toContain('31.00');
  });

  it('reports both divergences in one report, counted as one divergent reconciliation', async () => {
    const { wallet } = await openWallet(db, { balance: '100.00' });
    await forgeEntryWithoutCounterpart(wallet, 'BET', '10.00');
    await forgeEntryWithoutCounterpart(wallet, 'BET', '15.00');
    await forgeStoredBalance(wallet.id, '80.00');
    const app = walletApplication(db);

    expect(reportOf(await app.reconcile.execute(wallet.id))).toEqual({
      walletId: wallet.id,
      storedBalance: '80.00',
      calculatedBalance: '75.00',
      difference: '5.00',
      consistent: false,
      checkedEntries: 3,
      unbalancedEntries: 2,
    });
    expect(app.metrics.snapshot().counters).toEqual({
      [DIVERGENCES]: 1,
      [RECONCILIATIONS_DIVERGENT]: 1,
    });
    expect(app.logger.lines.map((line) => [line.level, line.fields])).toEqual([
      ['warn', { walletId: wallet.id, checkedEntries: 3, unbalancedEntries: 2, consistent: false }],
    ]);
  });
});

describe('a wallet that does not exist', () => {
  it('answers WALLET_NOT_FOUND for an unknown id and for an id that is not a UUID, with no metric or log', async () => {
    const app = walletApplication(db);

    expect(await app.reconcile.execute(newId())).toEqual({ type: 'WALLET_NOT_FOUND' });
    expect(await app.reconcile.execute('not-a-uuid')).toEqual({ type: 'WALLET_NOT_FOUND' });
    expect(app.runner.runs).toBe(2);
    expect(app.metrics.snapshot().counters).toEqual({});
    expect(app.logger.lines).toEqual([]);
  });
});

describe('one snapshot, no wallet lock', () => {
  it('answers while a movement holds the wallet row, from the state committed before it', async () => {
    const { wallet } = await openWallet(db, { balance: '100.00' });
    const app = walletApplication(db);
    const moved = deferred();
    const release = deferred();
    // A movement on another connection: it locks the wallet row, writes the BET, its debit and its
    // entry, and does not commit until the report is back.
    const movement = db.orm.em.fork().transactional(async (em) => {
      await insertProcessedTransaction(
        db,
        { walletId: wallet.id, playerId: wallet.playerId, kind: 'BET', amount: '30.00' },
        em,
      );
      moved.resolve();
      await release.promise;
    });
    await Promise.race([moved.promise, movement]);

    let report: ReturnType<typeof reportOf>;
    try {
      // Waiting for the row lock here would end in the runner's lock timeout.
      report = reportOf(await app.reconcile.execute(wallet.id));
    } finally {
      release.resolve();
      await movement;
    }

    expect(report).toEqual({
      walletId: wallet.id,
      storedBalance: '100.00',
      calculatedBalance: '100.00',
      difference: '0.00',
      consistent: true,
      checkedEntries: 1,
      unbalancedEntries: 0,
    });
    expect(reportOf(await app.reconcile.execute(wallet.id))).toMatchObject({
      storedBalance: '70.00',
      calculatedBalance: '70.00',
      consistent: true,
      checkedEntries: 2,
      unbalancedEntries: 0,
    });
  });

  it('reads balance and ledger at one instant while bets commit: every report is consistent', async () => {
    const { wallet } = await openWallet(db, { balance: '100000.00' });
    const app = walletApplication(db);
    // At least this many reports, spanning at least this many bets committed between them.
    const MIN_REPORTS = 100;
    const MIN_BETS_SPANNED = 50;
    const MAX_REPORTS = 5_000;
    let betting = true;
    const bettor = async () => {
      while (betting) {
        await insertProcessedTransaction(db, {
          walletId: wallet.id,
          playerId: wallet.playerId,
          kind: 'BET',
          amount: '1.00',
        });
      }
    };
    const bettors = [bettor(), bettor()];

    const reports: ReturnType<typeof reportOf>[] = [];
    try {
      const spanned = () =>
        (reports.at(-1)?.checkedEntries ?? 0) - (reports[0]?.checkedEntries ?? 0);
      while (reports.length < MIN_REPORTS || spanned() < MIN_BETS_SPANNED) {
        if (reports.length >= MAX_REPORTS) {
          throw new Error(`${spanned()} bets committed across ${reports.length} reports`);
        }
        reports.push(reportOf(await app.reconcile.execute(wallet.id)));
      }
    } finally {
      betting = false;
      await Promise.all(bettors);
    }

    // A balance from one instant and a ledger from another would show a difference.
    expect(reports.filter((report) => !report.consistent)).toEqual([]);
    const final = reportOf(await app.reconcile.execute(wallet.id));
    expect(final.consistent).toBe(true);
    expect(await walletBalances(db, wallet.id)).toMatchObject({
      stored: final.storedBalance,
      entryCount: final.checkedEntries,
    });
  });
});
