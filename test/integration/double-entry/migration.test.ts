import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Migration20261126190300_create_messaging_tables } from '../../../migrations/Migration20261126190300_create_messaging_tables.ts';
import { Migration20261127084945_create_system_ledger_entries } from '../../../migrations/Migration20261127084945_create_system_ledger_entries.ts';
import { violatedConstraint } from '../../../src/database/persistence-errors.ts';
import type { WagerTransaction } from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import type { WagerTransactionRow } from '../../../src/wagering/infrastructure/persistence/wager-transaction.record.ts';
import type { WalletRow } from '../../../src/wallet/infrastructure/persistence/wallet.record.ts';
import { WalletLedgerEntryRecord } from '../../../src/wallet/infrastructure/persistence/wallet-ledger-entry.record.ts';
import { arrive } from '../pending-references/support.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import {
  insertProcessedTransaction,
  insertRow,
  insertTransaction,
  newId,
  openEmptyWallet,
  openWallet,
  sqlOf,
  walletBalances,
} from '../support/fixtures.ts';
import {
  brl,
  command,
  createHarness,
  expectEveryWalletIntact,
  type WalletRef,
} from '../wagering-application/support.ts';
import { walletApplication } from '../wallet-application/support.ts';
import {
  bookTotalsByCurrency,
  type CompactLine,
  compactBookOf,
  failureOf,
  houseTotals,
  ledgerSizes,
  unbalancedTransactions,
} from './support.ts';

// A database migrated up to the migration before the house ledger, filled the way the
// application wrote before it (no counterparts), then the house ledger migrated up, down and up
// again. The backfill runs after the triggers exist, so the mirror trigger checks every row it
// writes, and an old entry that the rule cannot place stops the whole migration.

const PREVIOUS = Migration20261126190300_create_messaging_tables.name;
const HOUSE_LEDGER = Migration20261127084945_create_system_ledger_entries.name;

/** Every 10.00 movement the rule covers, in the order seedWallet writes them. */
const SEEDED_BOOK: readonly CompactLine[] = [
  ['OPENING', null, 'CREDIT', '100.00', 'FUNDING', 'DEBIT'],
  ['BET', null, 'DEBIT', '10.00', 'STAKES', 'CREDIT'],
  ['WIN', 'BET', 'CREDIT', '10.00', 'PAYOUTS', 'DEBIT'],
  ['ROLLBACK', 'WIN', 'DEBIT', '10.00', 'PAYOUTS', 'CREDIT'],
  ['BET', null, 'DEBIT', '10.00', 'STAKES', 'CREDIT'],
  ['REFUND', 'BET', 'CREDIT', '10.00', 'STAKES', 'DEBIT'],
  ['ROLLBACK', 'REFUND', 'DEBIT', '10.00', 'STAKES', 'CREDIT'],
  ['BET', null, 'DEBIT', '10.00', 'STAKES', 'CREDIT'],
  ['ROLLBACK', 'BET', 'CREDIT', '10.00', 'STAKES', 'DEBIT'],
];

interface HouseLedgerObjects {
  table: boolean;
  functions: string[];
  deferredCheck: string[];
}

async function houseLedgerObjects(db: TestDatabase): Promise<HouseLedgerObjects> {
  const [table] = await db.sql<{ present: boolean }>(
    `SELECT to_regclass('public.system_ledger_entries') IS NOT NULL AS present`,
  );
  const functions = await db.sql<{ name: string }>(
    `SELECT proname AS name FROM pg_proc
      WHERE proname IN ('system_ledger_entries_append_only',
                        'system_ledger_entries_mirror_wallet_entry',
                        'wallet_ledger_entries_require_counterpart')
      ORDER BY proname`,
  );
  const triggers = await db.sql<{ name: string }>(
    `SELECT tgname AS name FROM pg_trigger WHERE tgname = 'wallet_ledger_entries_has_counterpart'`,
  );
  return {
    table: table?.present ?? false,
    functions: functions.map((row) => row.name),
    deferredCheck: triggers.map((row) => row.name),
  };
}

const HOUSE_LEDGER_PRESENT: HouseLedgerObjects = {
  table: true,
  functions: [
    'system_ledger_entries_append_only',
    'system_ledger_entries_mirror_wallet_entry',
    'wallet_ledger_entries_require_counterpart',
  ],
  deferredCheck: ['wallet_ledger_entries_has_counterpart'],
};
const HOUSE_LEDGER_ABSENT: HouseLedgerObjects = { table: false, functions: [], deferredCheck: [] };

async function executedMigrations(db: TestDatabase): Promise<string[]> {
  return (await db.orm.migrator.getExecuted()).map((row) => row.name);
}

async function entryCount(db: TestDatabase): Promise<number> {
  const [row] = await db.sql<{ count: number }>(
    'SELECT count(*)::integer AS count FROM wallet_ledger_entries',
  );
  return row?.count ?? -1;
}

/** Every counterpart, as text, ordered by its entry. */
async function counterpartRows(db: TestDatabase): Promise<Record<string, unknown>[]> {
  return db.sql(
    `SELECT wallet_entry_id, transaction_id, account, direction, amount::text AS amount, currency,
            to_json(created_at) #>> '{}' AS created_at
       FROM system_ledger_entries ORDER BY wallet_entry_id`,
  );
}

/** A database with every migration before the house ledger, and nothing else. */
async function databaseBeforeHouseLedger(): Promise<TestDatabase> {
  // Migrations go down and up here, so the tables of the ledger check may not exist at drop.
  const db = await createTestDatabase({ migrate: false, walletsDivergeOnPurpose: true });
  try {
    await db.orm.migrator.up({ to: PREVIOUS });
  } catch (error) {
    await db.drop();
    throw error;
  }
  return db;
}

/**
 * A wallet of 100.00 in `currency` with one 10.00 movement of each kind the rule covers, plus a
 * LOSS, written as before the house ledger: entries without counterparts.
 */
async function seedWallet(db: TestDatabase, currency: string): Promise<WalletRow> {
  const { wallet } = await openWallet(db, { currency, withoutCounterpart: true });
  const move = async (options: Partial<Omit<WagerTransactionRow, 'status'>>) =>
    (
      await insertProcessedTransaction(db, {
        walletId: wallet.id,
        playerId: wallet.playerId,
        currency,
        withoutCounterpart: true,
        ...options,
      })
    ).transaction;
  const referencing = (target: WagerTransactionRow) => ({
    referenceTransactionId: target.id,
    referenceExternalTransactionId: target.externalTransactionId,
  });
  const settledBet = await move({ kind: 'BET' });
  const win = await move({ kind: 'WIN', ...referencing(settledBet) });
  await move({ kind: 'ROLLBACK', ...referencing(win) });
  const refundedBet = await move({ kind: 'BET' });
  const refund = await move({ kind: 'REFUND', ...referencing(refundedBet) });
  await move({ kind: 'ROLLBACK', ...referencing(refund) });
  const cancelledBet = await move({ kind: 'BET' });
  await move({ kind: 'ROLLBACK', ...referencing(cancelledBet) });
  await move({ kind: 'LOSS' });
  await insertTransaction(db, {
    walletId: wallet.id,
    playerId: wallet.playerId,
    currency,
    status: 'REJECTED',
  });
  await insertTransaction(db, {
    walletId: wallet.id,
    playerId: wallet.playerId,
    currency,
    kind: 'REFUND',
    status: 'PENDING_REFERENCE',
  });
  return wallet;
}

describe('the house ledger migrated over a database that already holds entries', () => {
  let db: TestDatabase;
  let reais: WalletRow;
  let dollars: WalletRow;
  let counterpartsBeforeDown: Record<string, unknown>[];

  beforeAll(async () => {
    db = await databaseBeforeHouseLedger();
    reais = await seedWallet(db, 'BRL');
    dollars = await seedWallet(db, 'USD');
    await openEmptyWallet(db);
  });

  afterAll(async () => {
    await db?.drop();
  });

  it('starts with the entries and without the house ledger', async () => {
    expect(await executedMigrations(db)).not.toContain(HOUSE_LEDGER);
    expect((await executedMigrations(db)).at(-1)).toBe(PREVIOUS);
    expect(await houseLedgerObjects(db)).toEqual(HOUSE_LEDGER_ABSENT);
    expect(await entryCount(db)).toBe(18);
  });

  it('up gives every old entry one counterpart on the account of the rule and closes the books', async () => {
    const applied = await db.orm.migrator.up({ to: HOUSE_LEDGER });

    expect(applied.map((migration) => migration.name)).toEqual([HOUSE_LEDGER]);
    expect(await houseLedgerObjects(db)).toEqual(HOUSE_LEDGER_PRESENT);
    expect(await compactBookOf(db, reais.id)).toEqual([...SEEDED_BOOK]);
    expect(await compactBookOf(db, dollars.id)).toEqual([...SEEDED_BOOK]);
    expect(await ledgerSizes(db)).toEqual({ entries: 18, counterparts: 18 });
    expect(await unbalancedTransactions(db)).toEqual([]);
    expect(await bookTotalsByCurrency(db)).toEqual({ BRL: '0.00', USD: '0.00' });
    expect(await houseTotals(db)).toEqual({
      'BRL FUNDING': '-100.00',
      'BRL PAYOUTS': '0.00',
      'BRL STAKES': '20.00',
      'USD FUNDING': '-100.00',
      'USD PAYOUTS': '0.00',
      'USD STAKES': '20.00',
    });
    expect(await expectEveryWalletIntact(db)).toBe(3);
  });

  it('places every old entry on the account the application gives the same movement now', async () => {
    // The application writes every column of the schema it ships with, so it runs with every
    // migration applied; the file then goes back to the house ledger as the last one.
    await db.orm.migrator.up();
    try {
      const opened = await walletApplication(db).open.execute(
        { playerId: `player-${newId()}`, initialBalance: brl('100.00') },
        { correlationId: 'correlation-open' },
      );
      if (opened.type !== 'OPENED') {
        throw new Error(`expected OPENED, got ${opened.type}`);
      }
      const wallet: WalletRef = { id: opened.wallet.id, playerId: opened.wallet.playerId };
      const harness = createHarness(db);
      const play = (kind: WagerTransactionKind, reference?: WagerTransaction) =>
        arrive(
          harness,
          command(wallet, {
            kind,
            money: brl('10.00'),
            referenceExternalTransactionId: reference?.externalTransactionId,
          }),
        );
      const { Bet, Win, Loss, Refund, Rollback } = WagerTransactionKind;
      const settledBet = await play(Bet);
      await play(Rollback, await play(Win, settledBet));
      await play(Rollback, await play(Refund, await play(Bet)));
      await play(Rollback, await play(Bet));
      await play(Loss);

      expect(await compactBookOf(db, wallet.id)).toEqual(await compactBookOf(db, reais.id));
    } finally {
      await db.orm.migrator.down({ to: HOUSE_LEDGER });
    }
    expect((await executedMigrations(db)).at(-1)).toBe(HOUSE_LEDGER);
  });

  it('down removes the table, its three functions and the deferred check, and keeps every entry', async () => {
    counterpartsBeforeDown = await counterpartRows(db);

    const reverted = await db.orm.migrator.down();

    expect(reverted.map((migration) => migration.name)).toEqual([HOUSE_LEDGER]);
    expect(await houseLedgerObjects(db)).toEqual(HOUSE_LEDGER_ABSENT);
    expect(await entryCount(db)).toBe(27);
    for (const wallet of [reais, dollars]) {
      expect(await walletBalances(db, wallet.id)).toEqual({
        stored: '80.00',
        reconstructed: '80.00',
        entryCount: 9,
      });
    }
    // Without the deferred check, an entry commits without a counterpart again.
    await openWallet(db, { withoutCounterpart: true });
    expect(await entryCount(db)).toBe(28);
  });

  it('up again rebuilds the same counterparts and gives one to the entry written in between', async () => {
    const applied = await db.orm.migrator.up({ to: HOUSE_LEDGER });

    expect(applied.map((migration) => migration.name)).toEqual([HOUSE_LEDGER]);
    const rebuilt = await counterpartRows(db);
    const before = new Set(counterpartsBeforeDown.map((row) => row.wallet_entry_id));
    expect(rebuilt.filter((row) => before.has(row.wallet_entry_id))).toEqual(
      counterpartsBeforeDown,
    );
    expect(rebuilt.filter((row) => !before.has(row.wallet_entry_id))).toMatchObject([
      { account: 'FUNDING', direction: 'DEBIT', amount: '100.00', currency: 'BRL' },
    ]);
    expect(await ledgerSizes(db)).toEqual({ entries: 28, counterparts: 28 });
    expect(await unbalancedTransactions(db)).toEqual([]);
    expect(await bookTotalsByCurrency(db)).toEqual({ BRL: '0.00', USD: '0.00' });
    expect(await expectEveryWalletIntact(db)).toBe(5);
  });
});

describe('an old entry the rule cannot place', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await databaseBeforeHouseLedger();
    await seedWallet(db, 'BRL');
    // An entry for a LOSS, which no rule counters: only the ledger triggers being off let it in.
    const { wallet } = await openWallet(db, { withoutCounterpart: true });
    await db.runner.run(async () => {
      const sql = sqlOf(db.runner.transactionalEntityManager());
      await sql('ALTER TABLE wallet_ledger_entries DISABLE TRIGGER USER');
      const at = new Date();
      const loss = await insertTransaction(
        db,
        {
          walletId: wallet.id,
          playerId: wallet.playerId,
          kind: 'LOSS',
          status: 'PROCESSED',
          observedBalanceAmount: '90.00',
        },
        db.runner.transactionalEntityManager(),
      );
      await sql('UPDATE wallets SET balance = ?, version = ?, updated_at = ? WHERE id = ?', [
        '90.00',
        2,
        at,
        wallet.id,
      ]);
      await insertRow(sql, db.orm, WalletLedgerEntryRecord, {
        id: newId(),
        walletId: wallet.id,
        transactionId: loss.id,
        direction: 'DEBIT',
        amount: '10.00',
        currency: 'BRL',
        balanceBefore: '100.00',
        balanceAfter: '90.00',
        walletVersion: 2,
        createdAt: at,
      });
      await sql('ALTER TABLE wallet_ledger_entries ENABLE TRIGGER USER');
    });
  });

  afterAll(async () => {
    await db?.drop();
  });

  it('makes the mirror trigger refuse its backfilled counterpart and the whole migration roll back', async () => {
    const error = await failureOf(db.orm.migrator.up({ to: HOUSE_LEDGER }));

    expect(violatedConstraint(error)).toBe('system_ledger_entries_account_matches_kind');
    expect(await houseLedgerObjects(db)).toEqual(HOUSE_LEDGER_ABSENT);
    expect((await executedMigrations(db)).at(-1)).toBe(PREVIOUS);
    expect(await entryCount(db)).toBe(11);
  });
});
