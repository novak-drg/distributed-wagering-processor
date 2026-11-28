import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Money } from '../../../src/shared/money.ts';
import { MoneySum } from '../../../src/shared/money-sum.ts';
import type { LedgerSummary } from '../../../src/wallet/domain/ledger-reader.ts';
import { SystemAccount } from '../../../src/wallet/domain/system-account.ts';
import { SystemLedgerEntry } from '../../../src/wallet/domain/system-ledger-entry.ts';
import type { Wallet } from '../../../src/wallet/domain/wallet.ts';
import type { WalletLedgerEntry } from '../../../src/wallet/domain/wallet-ledger-entry.ts';
import { MikroOrmLedgerReader } from '../../../src/wallet/infrastructure/persistence/mikro-orm-ledger-reader.ts';
import { MikroOrmWalletRepository } from '../../../src/wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts';
import {
  SystemLedgerEntryRecord,
  type SystemLedgerEntryRow,
} from '../../../src/wallet/infrastructure/persistence/system-ledger-entry.record.ts';
import {
  ledgerEntryFromRow,
  ledgerEntryToRow,
} from '../../../src/wallet/infrastructure/persistence/wallet-ledger-entry.mapper.ts';
import type { WalletLedgerEntryRow } from '../../../src/wallet/infrastructure/persistence/wallet-ledger-entry.record.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import {
  counterpartRow,
  insertProcessedTransaction,
  insertTransaction,
  newId,
  type OpenedWalletFixture,
  openEmptyWallet,
  openWallet,
  sqlOf,
  walletBalances,
} from '../support/fixtures.ts';

let db: TestDatabase;
let wallets: MikroOrmWalletRepository;
let ledger: MikroOrmLedgerReader;

beforeAll(async () => {
  db = await createTestDatabase();
  wallets = new MikroOrmWalletRepository(db.runner);
  ledger = new MikroOrmLedgerReader(db.runner);
});

afterAll(async () => {
  await db?.drop();
});

type MovementKind = 'BET' | 'WIN';

async function lockOrFail(id: string): Promise<Wallet> {
  const wallet = await wallets.lockById(id);
  if (wallet === undefined) {
    throw new Error('the wallet to lock does not exist');
  }
  return wallet;
}

/** Moves `wallet` inside the current run, after inserting the PROCESSED transaction it needs. */
async function move(
  wallet: Wallet,
  kind: MovementKind,
  amount: string,
  at: Date = new Date(),
): Promise<WalletLedgerEntry> {
  const money = Money.from({ amount, currency: wallet.currency });
  const transactionId = newId();
  const movement = { money, transactionId, entryId: newId(), at };
  const entry = kind === 'BET' ? wallet.debit(movement) : wallet.credit(movement);
  await insertTransaction(
    db,
    {
      id: transactionId,
      walletId: wallet.id,
      playerId: wallet.playerId,
      kind,
      status: 'PROCESSED',
      amount: money.toJSON().amount,
      currency: wallet.currency,
      observedBalanceAmount: entry.balanceAfter.toJSON().amount,
      createdAt: at,
      processedAt: at,
    },
    db.runner.transactionalEntityManager(),
  );
  await wallets.applyMovement(
    wallet,
    entry,
    SystemLedgerEntry.counterpartOf(
      entry,
      kind === 'BET' ? SystemAccount.Stakes : SystemAccount.Payouts,
    ),
  );
  return entry;
}

/** Applies the movements in one committed run and returns their entries. */
function applyAll(
  walletId: string,
  movements: ReadonlyArray<[MovementKind, string]>,
): Promise<WalletLedgerEntry[]> {
  return db.runner.run(async () => {
    const wallet = await lockOrFail(walletId);
    const entries: WalletLedgerEntry[] = [];
    for (const [kind, amount] of movements) {
      entries.push(await move(wallet, kind, amount));
    }
    return entries;
  });
}

function openingEntryOf(fixture: OpenedWalletFixture): WalletLedgerEntry {
  if (fixture.openingEntry === undefined) {
    throw new Error('the fixture wallet has no opening entry');
  }
  return ledgerEntryFromRow(fixture.openingEntry);
}

const rows = (entries: readonly WalletLedgerEntry[]) => entries.map(ledgerEntryToRow);
const versions = (entries: readonly WalletLedgerEntry[]) => entries.map((e) => e.walletVersion);

function summaryOf(summary: LedgerSummary) {
  return {
    entryCount: summary.entryCount,
    totalCredits: summary.totalCredits.toJSON(),
    totalDebits: summary.totalDebits.toJSON(),
    unbalancedEntries: summary.unbalancedEntries,
  };
}

/** The ledger summary of a wallet that exists, as balanceAndSummary reads it. */
async function summaryFor(walletId: string): Promise<LedgerSummary> {
  const read = await ledger.balanceAndSummary(walletId);
  if (read === undefined) {
    throw new Error('the wallet to summarize does not exist');
  }
  return read.summary;
}

/**
 * Commits a PROCESSED BET of `amount` with the right wallet movement and entry, and
 * `counterpart(entry)` as its house side (none for undefined). The triggers of both ledgers are
 * off for those INSERTs, so neither the mirror check nor the counterpart check at COMMIT runs.
 */
async function forgeBet(
  wallet: { id: string; playerId: string },
  amount: string,
  counterpart: (entry: WalletLedgerEntryRow) => SystemLedgerEntryRow | undefined,
): Promise<WalletLedgerEntryRow> {
  return db.orm.em.fork().transactional(async (em) => {
    const sql = sqlOf(em);
    await sql('ALTER TABLE wallet_ledger_entries DISABLE TRIGGER USER');
    const { entry } = await insertProcessedTransaction(
      db,
      {
        walletId: wallet.id,
        playerId: wallet.playerId,
        kind: 'BET',
        amount,
        withoutCounterpart: true,
      },
      em,
    );
    await sql('ALTER TABLE wallet_ledger_entries ENABLE TRIGGER USER');
    if (entry === undefined) {
      throw new Error('the forged BET wrote no ledger entry');
    }
    const row = counterpart(entry);
    if (row !== undefined) {
      await sql('ALTER TABLE system_ledger_entries DISABLE TRIGGER USER');
      await em.insert(SystemLedgerEntryRecord, row);
      await sql('ALTER TABLE system_ledger_entries ENABLE TRIGGER USER');
    }
    return entry;
  });
}

/** One rule of a cancelling counterpart broken each, for a BET DEBIT of 30.00 BRL. */
const BROKEN_COUNTERPARTS: ReadonlyArray<
  [string, (otherTransactionId: string) => Partial<SystemLedgerEntryRow>]
> = [
  ['another transaction', (otherTransactionId) => ({ transactionId: otherTransactionId })],
  ['another amount', () => ({ amount: '30.01' })],
  ['another currency', () => ({ currency: 'USD' })],
  ['the same direction', () => ({ direction: 'DEBIT' })],
];

async function expectConsistent(walletId: string): Promise<void> {
  const balances = await walletBalances(db, walletId);
  expect(balances.stored).toBe(balances.reconstructed);
}

describe('MikroOrmLedgerReader.listEntries', () => {
  let walletId: string;
  let expected: WalletLedgerEntry[];

  beforeAll(async () => {
    const fixture = await openWallet(db, {
      balance: '100.00',
      at: new Date('2026-11-26T07:08:09.123Z'),
    });
    walletId = fixture.wallet.id;
    const moved = await applyAll(walletId, [
      ['WIN', '10.00'],
      ['BET', '30.00'],
      ['WIN', '5.00'],
      ['BET', '15.00'],
    ]);
    expected = [openingEntryOf(fixture), ...moved];
    // Another wallet's entries must never leak into this one's pages.
    const other = await openWallet(db, { balance: '7.00' });
    await applyAll(other.wallet.id, [['BET', '1.00']]);
  });

  it('returns every field of every entry, in ascending walletVersion', async () => {
    const entries = await ledger.listEntries(walletId, { limit: 100 });

    expect(rows(entries)).toEqual(rows(expected));
    expect(versions(entries)).toEqual([1, 2, 3, 4, 5]);
    expect(entries[0]?.createdAt.toISOString()).toBe('2026-11-26T07:08:09.123Z');
    await expectConsistent(walletId);
  });

  it('pages strictly after afterWalletVersion, ending with an empty page', async () => {
    const first = await ledger.listEntries(walletId, { limit: 2 });
    const second = await ledger.listEntries(walletId, { afterWalletVersion: 2, limit: 2 });
    const third = await ledger.listEntries(walletId, { afterWalletVersion: 4, limit: 2 });
    const end = await ledger.listEntries(walletId, { afterWalletVersion: 5, limit: 2 });

    expect(versions(first)).toEqual([1, 2]);
    expect(versions(second)).toEqual([3, 4]);
    expect(versions(third)).toEqual([5]);
    expect(end).toEqual([]);
    expect(rows([...first, ...second, ...third])).toEqual(rows(expected));
  });

  it('treats afterWalletVersion 0 as the start', async () => {
    const page = await ledger.listEntries(walletId, { afterWalletVersion: 0, limit: 3 });

    expect(versions(page)).toEqual([1, 2, 3]);
  });

  it('returns the same page on every call', async () => {
    const page = { afterWalletVersion: 1, limit: 3 };

    const first = await ledger.listEntries(walletId, page);
    const again = await ledger.listEntries(walletId, page);

    expect(rows(again)).toEqual(rows(first));
    expect(versions(first)).toEqual([2, 3, 4]);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    'refuses the limit %p with RangeError',
    async (limit) => {
      await expect(ledger.listEntries(walletId, { limit })).rejects.toBeInstanceOf(RangeError);
    },
  );

  it.each([-1, 2.5, Number.NaN])(
    'refuses the afterWalletVersion %p with RangeError',
    async (afterWalletVersion) => {
      await expect(
        ledger.listEntries(walletId, { afterWalletVersion, limit: 10 }),
      ).rejects.toBeInstanceOf(RangeError);
    },
  );

  it('returns an empty list for a wallet without entries and for an unknown id', async () => {
    const { wallet } = await openEmptyWallet(db);

    expect(await ledger.listEntries(wallet.id, { limit: 10 })).toEqual([]);
    expect(await ledger.listEntries(newId(), { limit: 10 })).toEqual([]);
  });

  it.each(['not-a-uuid', '', "' OR 1=1 --"])(
    'returns an empty list for the malformed id %p without querying',
    async (id) => {
      // A query would fail with 22P02 and abort the transaction; the follow-up SELECT proves none ran.
      const entries = await db.runner.run(async () => {
        const found = await ledger.listEntries(id, { limit: 10 });
        await db.runner.transactionalEntityManager().execute('SELECT 1');
        return found;
      });

      expect(entries).toEqual([]);
    },
  );
});

describe('MikroOrmLedgerReader.balanceAndSummary', () => {
  it('reports zero entries and both totals as 0.00 for a wallet without entries', async () => {
    const { wallet } = await openEmptyWallet(db);

    expect(summaryOf(await summaryFor(wallet.id))).toEqual({
      entryCount: 0,
      totalCredits: { amount: '0.00', currency: 'BRL' },
      totalDebits: { amount: '0.00', currency: 'BRL' },
      unbalancedEntries: 0,
    });
  });

  it('sums credits only', async () => {
    const { wallet } = await openWallet(db, { balance: '100.00' });
    await applyAll(wallet.id, [
      ['WIN', '25.50'],
      ['WIN', '0.01'],
    ]);

    expect(summaryOf(await summaryFor(wallet.id))).toEqual({
      entryCount: 3,
      totalCredits: { amount: '125.51', currency: 'BRL' },
      totalDebits: { amount: '0.00', currency: 'BRL' },
      unbalancedEntries: 0,
    });
    await expectConsistent(wallet.id);
  });

  it('sums credits and debits apart, and their difference is the stored balance it reads', async () => {
    const { wallet } = await openWallet(db, { balance: '100.00' });
    await applyAll(wallet.id, [
      ['BET', '30.00'],
      ['WIN', '12.34'],
      ['BET', '0.34'],
    ]);

    const read = await ledger.balanceAndSummary(wallet.id);
    if (read === undefined) {
      throw new Error('the wallet to summarize does not exist');
    }
    const { summary } = read;

    expect(summaryOf(summary)).toEqual({
      entryCount: 4,
      totalCredits: { amount: '112.34', currency: 'BRL' },
      totalDebits: { amount: '30.34', currency: 'BRL' },
      unbalancedEntries: 0,
    });
    expect(read.walletId).toBe(wallet.id);
    expect(read.storedBalance.toJSON()).toEqual({ amount: '82.00', currency: 'BRL' });
    const { stored } = await walletBalances(db, wallet.id);
    expect(summary.totalCredits.subtract(summary.totalDebits).toJSON().amount).toBe(stored);
    expect(stored).toBe('82.00');
    await expectConsistent(wallet.id);
  });

  it('builds the balance and the totals in the currency of the wallet', async () => {
    const { wallet } = await openWallet(db, { balance: '3.00', currency: 'USD' });

    const read = await ledger.balanceAndSummary(wallet.id);

    expect(read?.storedBalance.toJSON()).toEqual({ amount: '3.00', currency: 'USD' });
    expect(
      read?.summary.totalCredits.equals(MoneySum.from({ amount: '3.00', currency: 'USD' })),
    ).toBe(true);
    expect(read?.summary.totalDebits.equals(MoneySum.zero('USD'))).toBe(true);
  });

  it('sums credits beyond the range of Money exactly, and their difference is still the stored balance', async () => {
    const max = '99999999999999999.99';
    const { wallet } = await openWallet(db, { balance: max });
    // Each entry and every balance fit Money; the credits of the wallet do not.
    await applyAll(wallet.id, [
      ['BET', '25.00'],
      ['WIN', '25.00'],
    ]);

    const summary = await summaryFor(wallet.id);

    expect(summaryOf(summary)).toEqual({
      entryCount: 3,
      totalCredits: { amount: '100000000000000024.99', currency: 'BRL' },
      totalDebits: { amount: '25.00', currency: 'BRL' },
      unbalancedEntries: 0,
    });
    expect(summary.totalCredits.subtract(summary.totalDebits).toJSON().amount).toBe(max);
    expect((await walletBalances(db, wallet.id)).stored).toBe(max);
    await expectConsistent(wallet.id);
  });

  it.each(['not-a-uuid', '', "' OR 1=1 --"])(
    'answers undefined for the malformed id %p without querying',
    async (id) => {
      // A query would fail with 22P02 and abort the transaction; the follow-up SELECT proves none ran.
      const read = await db.runner.run(async () => {
        const found = await ledger.balanceAndSummary(id);
        await db.runner.transactionalEntityManager().execute('SELECT 1');
        return found;
      });

      expect(read).toBeUndefined();
    },
  );

  it('answers undefined for an unknown id', async () => {
    expect(await ledger.balanceAndSummary(newId())).toBeUndefined();
  });
});

describe('MikroOrmLedgerReader.balanceAndSummary, unbalanced entries', () => {
  it('counts an entry without its counterpart, and still sums every entry once', async () => {
    const { wallet } = await openWallet(db, { balance: '100.00' });
    await applyAll(wallet.id, [['WIN', '5.00']]);
    await forgeBet(wallet, '30.00', () => undefined);
    await forgeBet(wallet, '0.01', () => undefined);

    expect(summaryOf(await summaryFor(wallet.id))).toEqual({
      entryCount: 4,
      totalCredits: { amount: '105.00', currency: 'BRL' },
      totalDebits: { amount: '30.01', currency: 'BRL' },
      unbalancedEntries: 2,
    });
    await expectConsistent(wallet.id);
  });

  it.each(BROKEN_COUNTERPARTS)('counts a counterpart with %s', async (_, broken) => {
    const { wallet, openingTransaction } = await openWallet(db, { balance: '100.00' });
    if (openingTransaction === undefined) {
      throw new Error('the fixture wallet has no opening transaction');
    }
    await forgeBet(wallet, '30.00', (entry) =>
      counterpartRow(entry, 'STAKES', broken(openingTransaction.id)),
    );

    expect(summaryOf(await summaryFor(wallet.id))).toEqual({
      entryCount: 2,
      totalCredits: { amount: '100.00', currency: 'BRL' },
      totalDebits: { amount: '30.00', currency: 'BRL' },
      unbalancedEntries: 1,
    });
  });

  it('does not count a counterpart on another account: the account classifies, it does not balance', async () => {
    const { wallet } = await openWallet(db, { balance: '100.00' });
    await forgeBet(wallet, '30.00', (entry) => counterpartRow(entry, 'PAYOUTS'));

    expect((await summaryFor(wallet.id)).unbalancedEntries).toBe(0);
  });

  it("counts only the wallet's own entries", async () => {
    const { wallet: broken } = await openWallet(db, { balance: '100.00' });
    await forgeBet(broken, '30.00', () => undefined);
    const { wallet: intact } = await openWallet(db, { balance: '100.00' });
    await applyAll(intact.id, [['BET', '30.00']]);

    expect((await summaryFor(broken.id)).unbalancedEntries).toBe(1);
    expect(summaryOf(await summaryFor(intact.id))).toEqual({
      entryCount: 2,
      totalCredits: { amount: '100.00', currency: 'BRL' },
      totalDebits: { amount: '30.00', currency: 'BRL' },
      unbalancedEntries: 0,
    });
  });
});

describe('MikroOrmLedgerReader inside a run', () => {
  it('sees the entries and counterparts written earlier in the same transaction', async () => {
    const { wallet: opened } = await openWallet(db, { balance: '50.00' });

    const seen = await db.runner.run(async () => {
      const wallet = await lockOrFail(opened.id);
      await move(wallet, 'BET', '20.00');
      const entries = await ledger.listEntries(opened.id, { limit: 10 });
      const summary = await summaryFor(opened.id);
      return { versions: versions(entries), summary: summaryOf(summary) };
    });

    expect(seen).toEqual({
      versions: [1, 2],
      summary: {
        entryCount: 2,
        totalCredits: { amount: '50.00', currency: 'BRL' },
        totalDebits: { amount: '20.00', currency: 'BRL' },
        unbalancedEntries: 0,
      },
    });
    await expectConsistent(opened.id);
  });
});
