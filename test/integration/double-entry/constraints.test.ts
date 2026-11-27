import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { EntityManager } from '@mikro-orm/postgresql';
import { isUniqueViolation, violatedConstraint } from '../../../src/database/persistence-errors.ts';
import {
  WagerTransactionRecord,
  type WagerTransactionRow,
} from '../../../src/wagering/infrastructure/persistence/wager-transaction.record.ts';
import {
  SystemLedgerEntryRecord,
  type SystemLedgerEntryRow,
} from '../../../src/wallet/infrastructure/persistence/system-ledger-entry.record.ts';
import {
  WalletRecord,
  type WalletRow,
} from '../../../src/wallet/infrastructure/persistence/wallet.record.ts';
import {
  WalletLedgerEntryRecord,
  type WalletLedgerEntryRow,
} from '../../../src/wallet/infrastructure/persistence/wallet-ledger-entry.record.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import {
  counterpartRow,
  INTERNAL_PROVIDER_ID,
  insertCounterpart,
  insertProcessedTransaction,
  insertRow,
  newId,
  openWallet,
  type Sql,
  sqlOf,
  transactionRow,
} from '../support/fixtures.ts';
import { expectWalletIntact, tablesSnapshot } from '../wagering-application/support.ts';
import { compactBookOf, expectViolation, failureOf, ledgerSizes } from './support.ts';

// Every rule of the house ledger, broken one at a time with the triggers on and identified by the
// name the database reports, next to the valid case. The CHECKs and foreign keys behind the
// triggers are reached with the triggers off, in transactions that never commit.

const MIRRORS = 'system_ledger_entries_mirrors_wallet_entry';
const ACCOUNT_MATCHES_KIND = 'system_ledger_entries_account_matches_kind';
const APPEND_ONLY = 'system_ledger_entries_append_only';
const HAS_COUNTERPART = 'wallet_ledger_entries_has_counterpart';
const PRIMARY_KEY = 'system_ledger_entries_pkey';

type Account = 'FUNDING' | 'STAKES' | 'PAYOUTS';
const ACCOUNTS: readonly Account[] = ['FUNDING', 'STAKES', 'PAYOUTS'];

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db?.drop();
});

/** Raw SQL and the EntityManager of one runner transaction. */
function inTransaction<T>(work: (sql: Sql, em: EntityManager) => Promise<T>): Promise<T> {
  return db.runner.run(() => {
    const em = db.runner.transactionalEntityManager();
    return work(sqlOf(em), em);
  });
}

const insertHouseRow = (sql: Sql, row: Partial<SystemLedgerEntryRow>) =>
  insertRow(sql, db.orm, SystemLedgerEntryRecord, row);

interface Movement {
  wallet: WalletRow;
  transaction: WagerTransactionRow;
  entry: WalletLedgerEntryRow;
}

type MovementOptions = Partial<Omit<WagerTransactionRow, 'status'>>;

/** A PROCESSED transaction of `wallet` committed with its movement and counterpart. */
async function processed(wallet: WalletRow, options: MovementOptions = {}): Promise<Movement> {
  const { transaction, entry } = await insertProcessedTransaction(db, {
    walletId: wallet.id,
    playerId: wallet.playerId,
    currency: wallet.currency,
    ...options,
  });
  if (entry === undefined) {
    throw new Error('this transaction moves no balance');
  }
  return { wallet, transaction, entry };
}

/** Inside `em`'s transaction: a PROCESSED movement of `wallet` whose entry has no counterpart yet. */
async function uncountered(
  em: EntityManager,
  wallet: WalletRow,
  options: MovementOptions = {},
): Promise<Movement> {
  const { transaction, entry } = await insertProcessedTransaction(
    db,
    {
      walletId: wallet.id,
      playerId: wallet.playerId,
      currency: wallet.currency,
      ...options,
      withoutCounterpart: true,
    },
    em,
  );
  if (entry === undefined) {
    throw new Error('this transaction moves no balance');
  }
  return { wallet, transaction, entry };
}

/** Inside `em`'s transaction: a new wallet, its OPENING and the opening entry, with no counterpart. */
async function uncounteredOpening(em: EntityManager): Promise<Movement> {
  const at = new Date();
  const wallet: WalletRow = {
    id: newId(),
    playerId: `player-${newId()}`,
    currency: 'BRL',
    balance: '100.00',
    version: 1,
    createdAt: at,
    updatedAt: at,
  };
  const transaction = transactionRow({
    walletId: wallet.id,
    playerId: wallet.playerId,
    kind: 'OPENING',
    providerId: INTERNAL_PROVIDER_ID,
    externalTransactionId: `opening:${wallet.id}`,
    roundId: 'opening',
    gameId: 'opening',
    amount: '100.00',
    observedBalanceAmount: '100.00',
    createdAt: at,
    processedAt: at,
  });
  const entry: WalletLedgerEntryRow = {
    id: newId(),
    walletId: wallet.id,
    transactionId: transaction.id,
    direction: 'CREDIT',
    amount: '100.00',
    currency: 'BRL',
    balanceBefore: '0.00',
    balanceAfter: '100.00',
    walletVersion: 1,
    createdAt: at,
  };
  await em.insert(WalletRecord, wallet);
  await em.insert(WagerTransactionRecord, transaction);
  await em.insert(WalletLedgerEntryRecord, entry);
  return { wallet, transaction, entry };
}

/** Reference columns that point a reversal at `target`. */
function referencing(target: Movement): MovementOptions {
  return {
    referenceTransactionId: target.transaction.id,
    referenceExternalTransactionId: target.transaction.externalTransactionId,
  };
}

async function newWallet(): Promise<WalletRow> {
  return (await openWallet(db)).wallet;
}

interface KindCase {
  name: string;
  /** The house account the rule gives this movement. */
  account: Account;
  /** Commits what the movement needs, then returns the movement to write in the test's transaction. */
  prepare(): Promise<(em: EntityManager) => Promise<Movement>>;
}

// The table of the rule, written out here rather than derived from any helper.
const KINDS: readonly KindCase[] = [
  {
    name: 'an OPENING',
    account: 'FUNDING',
    prepare: async () => uncounteredOpening,
  },
  {
    name: 'a BET',
    account: 'STAKES',
    prepare: async () => {
      const wallet = await newWallet();
      return (em) => uncountered(em, wallet, { kind: 'BET' });
    },
  },
  {
    name: 'a WIN',
    account: 'PAYOUTS',
    prepare: async () => {
      const wallet = await newWallet();
      return (em) => uncountered(em, wallet, { kind: 'WIN' });
    },
  },
  {
    name: 'a REFUND of a BET',
    account: 'STAKES',
    prepare: async () => {
      const wallet = await newWallet();
      const bet = await processed(wallet);
      return (em) => uncountered(em, wallet, { kind: 'REFUND', ...referencing(bet) });
    },
  },
  {
    name: 'a ROLLBACK of a BET',
    account: 'STAKES',
    prepare: async () => {
      const wallet = await newWallet();
      const bet = await processed(wallet);
      return (em) => uncountered(em, wallet, { kind: 'ROLLBACK', ...referencing(bet) });
    },
  },
  {
    name: 'a ROLLBACK of a REFUND',
    account: 'STAKES',
    prepare: async () => {
      const wallet = await newWallet();
      const bet = await processed(wallet);
      const refund = await processed(wallet, { kind: 'REFUND', ...referencing(bet) });
      return (em) => uncountered(em, wallet, { kind: 'ROLLBACK', ...referencing(refund) });
    },
  },
  {
    name: 'a ROLLBACK of a WIN',
    account: 'PAYOUTS',
    prepare: async () => {
      const wallet = await newWallet();
      const win = await processed(wallet, { kind: 'WIN' });
      return (em) => uncountered(em, wallet, { kind: 'ROLLBACK', ...referencing(win) });
    },
  },
];

const KIND_BY_NAME = new Map(KINDS.map((kindCase) => [kindCase.name, kindCase]));

function kindCase(name: string): KindCase {
  const found = KIND_BY_NAME.get(name);
  if (found === undefined) {
    throw new Error(`no case named ${name}`);
  }
  return found;
}

async function houseRowsOf(
  entryId: string,
): Promise<{ account: string; direction: string; amount: string }[]> {
  return db.sql(
    `SELECT account, direction, amount::text AS amount
       FROM system_ledger_entries WHERE wallet_entry_id = ?`,
    [entryId],
  );
}

describe('system_ledger_entries_account_matches_kind', () => {
  const wrongAccounts = KINDS.flatMap((kind) =>
    ACCOUNTS.filter((account) => account !== kind.account).map(
      (account) => [kind.name, account] as const,
    ),
  );

  it.each(wrongAccounts)(
    'refuses %s countered on %s, and nothing of the movement stays',
    async (name, account) => {
      const movement = await kindCase(name).prepare();
      const before = await tablesSnapshot(db);
      let written = false;

      await expectViolation(
        inTransaction(async (sql, em) => {
          const { entry } = await movement(em);
          written = true;
          await insertHouseRow(sql, counterpartRow(entry, account));
        }),
        ACCOUNT_MATCHES_KIND,
      );
      expect(written).toBe(true);
      expect(await tablesSnapshot(db)).toEqual(before);
    },
  );

  it.each(KINDS.map((kind) => [kind.name, kind.account] as const))(
    'accepts %s countered on %s',
    async (name, account) => {
      const movement = await kindCase(name).prepare();

      const { wallet, entry } = await inTransaction(async (sql, em) => {
        const written = await movement(em);
        await insertHouseRow(sql, counterpartRow(written.entry, account));
        return written;
      });

      expect(await houseRowsOf(entry.id)).toEqual([
        {
          account,
          direction: entry.direction === 'CREDIT' ? 'DEBIT' : 'CREDIT',
          amount: entry.amount,
        },
      ]);
      await expectWalletIntact(db, wallet.id);
    },
  );

  it('refuses an account outside the plan before its CHECK is reached', async () => {
    const wallet = await newWallet();

    await expectViolation(
      inTransaction(async (sql, em) => {
        const { entry } = await uncountered(em, wallet);
        await insertHouseRow(sql, counterpartRow(entry, 'BONUS'));
      }),
      ACCOUNT_MATCHES_KIND,
    );
  });
});

describe('system_ledger_entries_mirrors_wallet_entry', () => {
  it('refuses a counterpart of an entry that does not exist', async () => {
    const { openingTransaction } = await openWallet(db);
    const sizes = await ledgerSizes(db);

    await expectViolation(
      insertHouseRow(db.sql, {
        walletEntryId: newId(),
        transactionId: openingTransaction?.id,
        account: 'FUNDING',
        direction: 'DEBIT',
        amount: '100.00',
        currency: 'BRL',
        createdAt: new Date(),
      }),
      MIRRORS,
    );
    expect(await ledgerSizes(db)).toEqual(sizes);
  });

  it('refuses a counterpart written before its entry, in the same transaction', async () => {
    const wallet = await newWallet();
    const before = await tablesSnapshot(db);
    const plannedEntryId = newId();

    await expectViolation(
      inTransaction(async (sql, em) => {
        const bet = transactionRow({
          walletId: wallet.id,
          playerId: wallet.playerId,
          kind: 'BET',
          status: 'PROCESSED',
          observedBalanceAmount: '90.00',
        });
        await em.insert(WagerTransactionRecord, bet);
        await insertHouseRow(sql, {
          walletEntryId: plannedEntryId,
          transactionId: bet.id,
          account: 'STAKES',
          direction: 'CREDIT',
          amount: bet.amount,
          currency: bet.currency,
          createdAt: bet.createdAt,
        });
      }),
      MIRRORS,
    );
    expect(await tablesSnapshot(db)).toEqual(before);
  });

  // Each breaks one field of an otherwise exact counterpart, on the right account.
  const mismatches: readonly (readonly [
    string,
    (entry: WalletLedgerEntryRow, other: Movement) => Partial<SystemLedgerEntryRow>,
  ])[] = [
    [
      'another transaction of the same wallet and amount',
      (_entry, other) => ({
        transactionId: other.transaction.id,
      }),
    ],
    ['another amount', () => ({ amount: '10.01' })],
    ['another currency', () => ({ currency: 'USD' })],
    ['the direction of its entry', (entry) => ({ direction: entry.direction })],
  ];

  it.each(mismatches)('refuses a counterpart with %s', async (_label, override) => {
    const wallet = await newWallet();
    const other = await processed(wallet);
    const before = await tablesSnapshot(db);

    await expectViolation(
      inTransaction(async (sql, em) => {
        const { entry } = await uncountered(em, wallet);
        await insertHouseRow(sql, counterpartRow(entry, 'STAKES', override(entry, other)));
      }),
      MIRRORS,
    );
    expect(await tablesSnapshot(db)).toEqual(before);
  });

  it('lets a direction that is neither DEBIT nor CREDIT through the mirror, to stop at its CHECK', async () => {
    const wallet = await newWallet();

    await expectViolation(
      inTransaction(async (sql, em) => {
        const { entry } = await uncountered(em, wallet);
        await insertHouseRow(sql, counterpartRow(entry, 'STAKES', { direction: 'NONE' }));
      }),
      'system_ledger_entries_direction_valid',
    );
  });

  it('accepts the exact mirror of its entry', async () => {
    const wallet = await newWallet();

    const { entry } = await inTransaction(async (sql, em) => {
      const written = await uncountered(em, wallet);
      await insertHouseRow(sql, counterpartRow(written.entry, 'STAKES'));
      return written;
    });

    expect(await houseRowsOf(entry.id)).toEqual([
      { account: 'STAKES', direction: 'CREDIT', amount: '10.00' },
    ]);
    await expectWalletIntact(db, wallet.id);
  });

  // A NULL makes a comparison of the trigger unknown, never true: the rule or the NOT NULL refuses.
  const COPIED_COLUMNS: Readonly<Record<string, string>> = {
    wallet_entry_id: 'e.id',
    transaction_id: 'e.transaction_id',
    account: `'STAKES'`,
    direction: `'CREDIT'`,
    amount: 'e.amount',
    currency: 'e.currency',
    created_at: 'e.created_at',
  };
  const nullColumns: readonly (readonly [string, { constraint: string } | { column: string }])[] = [
    ['wallet_entry_id', { constraint: MIRRORS }],
    ['transaction_id', { constraint: ACCOUNT_MATCHES_KIND }],
    ['account', { constraint: ACCOUNT_MATCHES_KIND }],
    ['direction', { column: 'direction' }],
    ['amount', { column: 'amount' }],
    ['currency', { column: 'currency' }],
    ['created_at', { column: 'created_at' }],
  ];

  it.each(nullColumns)('refuses a counterpart with a NULL %s', async (nullColumn, expected) => {
    const wallet = await newWallet();
    const columns = Object.keys(COPIED_COLUMNS);
    const values = columns.map((column) =>
      column === nullColumn ? 'NULL' : (COPIED_COLUMNS[column] as string),
    );

    // Straight through the ORM, so the driver error keeps the column it names.
    const error = await failureOf(
      db.orm.em.fork().transactional(async (em) => {
        const { entry } = await uncountered(em, wallet);
        await em.execute(
          `INSERT INTO system_ledger_entries (${columns.join(', ')})
           SELECT ${values.join(', ')} FROM wallet_ledger_entries e WHERE e.id = ?`,
          [entry.id],
        );
      }),
    );

    if ('constraint' in expected) {
      expect(violatedConstraint(error)).toBe(expected.constraint);
    } else {
      expect(error).toMatchObject({ code: '23502', column: expected.column });
    }
  });
});

describe('system_ledger_entries_pkey', () => {
  it('refuses a second counterpart of a committed entry', async () => {
    const { entry } = await processed(await newWallet());

    const error = await expectViolation(
      insertHouseRow(db.sql, counterpartRow(entry, 'STAKES')),
      PRIMARY_KEY,
    );
    expect(isUniqueViolation(error, PRIMARY_KEY)).toBe(true);
    expect(await houseRowsOf(entry.id)).toHaveLength(1);
  });

  it('refuses a second counterpart of an entry in the same transaction', async () => {
    const wallet = await newWallet();
    const before = await tablesSnapshot(db);

    const error = await expectViolation(
      inTransaction(async (sql, em) => {
        const { entry } = await uncountered(em, wallet);
        await insertCounterpart(sql, entry.id);
        await insertCounterpart(sql, entry.id);
      }),
      PRIMARY_KEY,
    );
    expect(isUniqueViolation(error, PRIMARY_KEY)).toBe(true);
    expect(await tablesSnapshot(db)).toEqual(before);
  });
});

describe('system_ledger_entries_append_only', () => {
  it('refuses to UPDATE, DELETE or TRUNCATE a counterpart, and the books stay as they were', async () => {
    const { wallet, entry } = await processed(await newWallet(), { kind: 'WIN' });
    const book = await compactBookOf(db, wallet.id);
    const sizes = await ledgerSizes(db);

    for (const statement of [
      'UPDATE system_ledger_entries SET amount = amount WHERE wallet_entry_id = ?',
      `UPDATE system_ledger_entries SET account = 'STAKES' WHERE wallet_entry_id = ?`,
      'DELETE FROM system_ledger_entries WHERE wallet_entry_id = ?',
    ]) {
      await expectViolation(db.sql(statement, [entry.id]), APPEND_ONLY);
    }
    await expectViolation(db.sql('TRUNCATE system_ledger_entries'), APPEND_ONLY);

    expect(await compactBookOf(db, wallet.id)).toEqual(book);
    expect(await ledgerSizes(db)).toEqual(sizes);
  });
});

describe('wallet_ledger_entries_has_counterpart (deferred to COMMIT)', () => {
  it('refuses at COMMIT an opening without its counterpart, after every statement passed', async () => {
    let opened: Movement | undefined;

    await expectViolation(
      inTransaction(async (_sql, em) => {
        opened = await uncounteredOpening(em);
      }),
      HAS_COUNTERPART,
    );
    expect(opened).toBeDefined();
    expect(await db.sql('SELECT 1 FROM wallets WHERE id = ?', [opened?.wallet.id])).toEqual([]);
  });

  it('refuses at COMMIT a movement without its counterpart', async () => {
    const wallet = await newWallet();
    const before = await tablesSnapshot(db);
    let moved = false;

    await expectViolation(
      inTransaction(async (_sql, em) => {
        await uncountered(em, wallet);
        moved = true;
      }),
      HAS_COUNTERPART,
    );
    expect(moved).toBe(true);
    expect(await tablesSnapshot(db)).toEqual(before);
  });

  it('refuses at COMMIT two movements of one transaction when only the first has its counterpart', async () => {
    const wallet = await newWallet();
    const before = await tablesSnapshot(db);

    await expectViolation(
      inTransaction(async (sql, em) => {
        const first = await uncountered(em, wallet);
        await insertCounterpart(sql, first.entry.id);
        await uncountered(em, wallet, { kind: 'WIN' });
      }),
      HAS_COUNTERPART,
    );
    expect(await tablesSnapshot(db)).toEqual(before);
  });

  it('counts no counterpart undone by ROLLBACK TO SAVEPOINT', async () => {
    const wallet = await newWallet();
    const before = await tablesSnapshot(db);
    let afterSavepoint: unknown;

    await expectViolation(
      inTransaction(async (sql, em) => {
        const { entry } = await uncountered(em, wallet);
        await sql('SAVEPOINT before_counterpart');
        await insertCounterpart(sql, entry.id);
        await sql('ROLLBACK TO SAVEPOINT before_counterpart');
        afterSavepoint = await sql(
          'SELECT count(*)::integer AS count FROM system_ledger_entries WHERE wallet_entry_id = ?',
          [entry.id],
        );
      }),
      HAS_COUNTERPART,
    );
    expect(afterSavepoint).toEqual([{ count: 0 }]);
    expect(await tablesSnapshot(db)).toEqual(before);
  });

  it.each(['DISABLE TRIGGER USER', 'DISABLE TRIGGER wallet_ledger_entries_has_counterpart'])(
    'refuses to %s on the ledger while an entry waits for its check',
    async (action) => {
      const wallet = await newWallet();
      const before = await tablesSnapshot(db);

      const error = await failureOf(
        inTransaction(async (sql, em) => {
          await uncountered(em, wallet);
          await sql(`ALTER TABLE wallet_ledger_entries ${action}`);
        }),
      );

      // 55006: the table has pending trigger events, so the deferred check cannot be switched off.
      expect(error).toMatchObject({ code: '55006' });
      expect(await tablesSnapshot(db)).toEqual(before);
    },
  );
});

describe('the CHECKs and foreign keys behind the triggers', () => {
  const layers: readonly (readonly [
    string,
    string,
    (entry: WalletLedgerEntryRow) => Partial<SystemLedgerEntryRow>,
  ])[] = [
    [
      'an account outside the plan',
      'system_ledger_entries_account_valid',
      () => ({
        account: 'BONUS',
      }),
    ],
    [
      'a direction outside DEBIT and CREDIT',
      'system_ledger_entries_direction_valid',
      () => ({
        direction: 'NONE',
      }),
    ],
    ['a zero amount', 'system_ledger_entries_amount_positive', () => ({ amount: '0.00' })],
    ['a negative amount', 'system_ledger_entries_amount_positive', () => ({ amount: '-10.00' })],
    ['a NaN amount', 'system_ledger_entries_amount_positive', () => ({ amount: 'NaN' })],
    [
      'a lowercase currency',
      'system_ledger_entries_currency_format',
      () => ({
        currency: 'brl',
      }),
    ],
    [
      'a wallet entry that does not exist',
      'system_ledger_entries_wallet_entry_fkey',
      () => ({
        walletEntryId: newId(),
      }),
    ],
    [
      'a transaction that does not exist',
      'system_ledger_entries_transaction_fkey',
      () => ({
        transactionId: newId(),
      }),
    ],
  ];

  it.each(layers)(
    'refuses %s with %s when the triggers of the house ledger are off',
    async (_label, constraint, override) => {
      const wallet = await newWallet();

      const error = await failureOf(
        inTransaction(async (sql, em) => {
          await sql('ALTER TABLE system_ledger_entries DISABLE TRIGGER USER');
          const { entry } = await uncountered(em, wallet);
          await insertHouseRow(sql, counterpartRow(entry, 'STAKES', override(entry)));
          throw new Error('expected the database to refuse this; rolling back');
        }),
      );

      expect(violatedConstraint(error)).toBe(constraint);
    },
  );

  it('leaves every trigger of both ledgers on after the attempts above', async () => {
    const triggers = await db.sql<{ name: string; enabled: string }>(
      `SELECT t.tgname AS name, t.tgenabled AS enabled FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
        WHERE c.relname IN ('system_ledger_entries', 'wallet_ledger_entries')
          AND NOT t.tgisinternal
        ORDER BY t.tgname`,
    );

    expect(triggers).toEqual(
      [
        'system_ledger_entries_mirror_wallet_entry',
        'system_ledger_entries_no_truncate',
        'system_ledger_entries_no_update_delete',
        'wallet_ledger_entries_has_counterpart',
        'wallet_ledger_entries_match_sources',
        'wallet_ledger_entries_no_truncate',
        'wallet_ledger_entries_no_update_delete',
      ].map((name) => ({ name, enabled: 'O' })),
    );
  });
});
