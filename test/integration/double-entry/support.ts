import { expect } from 'bun:test';
import { fileURLToPath } from 'node:url';
import type { LogContext, Logger } from '@mikro-orm/core';
import { MikroORM } from '@mikro-orm/postgresql';
import { buildMikroOrmOptions } from '../../../src/database/mikro-orm.config.ts';
import { MikroOrmTransactionRunner } from '../../../src/database/mikro-orm-transaction-runner.ts';
import { violatedConstraint } from '../../../src/database/persistence-errors.ts';
import type { MoneySum } from '../../../src/shared/money-sum.ts';
import { checkLedgerBooks } from '../../../src/wallet/application/check-ledger-books.ts';
import type { SideTotals } from '../../../src/wallet/domain/ledger-books.ts';
import { SystemAccount } from '../../../src/wallet/domain/system-account.ts';
import { MikroOrmLedgerBooksReader } from '../../../src/wallet/infrastructure/persistence/mikro-orm-ledger-books-reader.ts';
import type { TestDatabase } from '../support/database.ts';
import { integrationEnv } from '../support/env.ts';

// Readers of both sides of the books, straight from SQL (the wallet ledger and the house ledger),
// the global check in process and as the command, and a runner that records the statements it
// sends.

/** The error `work` rejects with. Fails the test when it resolves. */
export async function failureOf(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  throw new Error('expected the database to refuse this');
}

/** Rejects with an integrity error that names `constraint`: a key, a CHECK or a trigger rule. */
export async function expectViolation(
  work: Promise<unknown>,
  constraint: string,
): Promise<unknown> {
  const error = await failureOf(work);
  expect(violatedConstraint(error)).toBe(constraint);
  return error;
}

// ---- the books ----------------------------------------------------------------------------

/** One wallet entry next to its house counterpart; the house columns are null without one. */
export interface BookLine {
  kind: string;
  /** Kind of the transaction this one references, when it references one. */
  referenceKind: string | null;
  walletDirection: string;
  amount: string;
  currency: string;
  account: string | null;
  houseDirection: string | null;
  houseAmount: string | null;
  houseCurrency: string | null;
  /** The counterpart names the entry's transaction. */
  sameTransaction: boolean | null;
  /** The counterpart carries the entry's instant. */
  sameInstant: boolean | null;
}

/** Every entry of the wallet, in version order, with its counterpart. */
export async function bookOf(db: TestDatabase, walletId: string): Promise<BookLine[]> {
  const rows = await db.sql<{
    kind: string;
    reference_kind: string | null;
    wallet_direction: string;
    amount: string;
    currency: string;
    account: string | null;
    house_direction: string | null;
    house_amount: string | null;
    house_currency: string | null;
    same_transaction: boolean | null;
    same_instant: boolean | null;
  }>(
    `SELECT t.kind, r.kind AS reference_kind, e.direction AS wallet_direction,
            e.amount::text AS amount, e.currency, s.account, s.direction AS house_direction,
            s.amount::text AS house_amount, s.currency AS house_currency,
            s.transaction_id = e.transaction_id AS same_transaction,
            s.created_at = e.created_at AS same_instant
       FROM wallet_ledger_entries e
       JOIN wager_transactions t ON t.id = e.transaction_id
       LEFT JOIN wager_transactions r ON r.id = t.reference_transaction_id
       LEFT JOIN system_ledger_entries s ON s.wallet_entry_id = e.id
      WHERE e.wallet_id = ?
      ORDER BY e.wallet_version`,
    [walletId],
  );
  return rows.map((row) => ({
    kind: row.kind,
    referenceKind: row.reference_kind,
    walletDirection: row.wallet_direction,
    amount: row.amount,
    currency: row.currency,
    account: row.account,
    houseDirection: row.house_direction,
    houseAmount: row.house_amount,
    houseCurrency: row.house_currency,
    sameTransaction: row.same_transaction,
    sameInstant: row.same_instant,
  }));
}

/** A book line as `[kind, referenceKind, walletDirection, amount, account, houseDirection]`. */
export type CompactLine = readonly [
  string,
  string | null,
  string,
  string,
  string | null,
  string | null,
];

/** The book of a wallet in compact form, after checking each counterpart copies its entry. */
export async function compactBookOf(db: TestDatabase, walletId: string): Promise<CompactLine[]> {
  const book = await bookOf(db, walletId);
  const copies = book.map((line) => [
    line.houseAmount === line.amount,
    line.houseCurrency === line.currency,
    line.sameTransaction,
    line.sameInstant,
  ]);
  expect(copies).toEqual(book.map(() => [true, true, true, true]));
  return book.map((line) => [
    line.kind,
    line.referenceKind,
    line.walletDirection,
    line.amount,
    line.account,
    line.houseDirection,
  ]);
}

// Both ledgers as one list of signed rows: CREDIT adds, DEBIT subtracts.
const SIGNED_ROWS = `SELECT transaction_id, currency,
                            CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END AS signed
                       FROM wallet_ledger_entries
                     UNION ALL
                     SELECT transaction_id, currency,
                            CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END AS signed
                       FROM system_ledger_entries`;

/** The signed total of both ledgers by currency: every value is 0.00 when the books close. */
export async function bookTotalsByCurrency(db: TestDatabase): Promise<Record<string, string>> {
  const rows = await db.sql<{ currency: string; total: string }>(
    `SELECT currency, SUM(signed)::numeric(38,2)::text AS total
       FROM (${SIGNED_ROWS}) b
      GROUP BY currency
      ORDER BY currency`,
  );
  return Object.fromEntries(rows.map((row) => [row.currency, row.total]));
}

/** The signed total of every house account, keyed `<currency> <account>`. */
export async function houseTotals(db: TestDatabase): Promise<Record<string, string>> {
  const rows = await db.sql<{ key: string; total: string }>(
    `SELECT currency || ' ' || account AS key,
            SUM(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END)::numeric(38,2)::text AS total
       FROM system_ledger_entries
      GROUP BY currency, account
      ORDER BY currency, account`,
  );
  return Object.fromEntries(rows.map((row) => [row.key, row.total]));
}

/** Transactions whose rows in both ledgers do not add up to zero. */
export async function unbalancedTransactions(db: TestDatabase): Promise<string[]> {
  const rows = await db.sql<{ transaction_id: string }>(
    `SELECT transaction_id FROM (${SIGNED_ROWS}) b
      GROUP BY transaction_id
     HAVING SUM(signed) <> 0
      ORDER BY transaction_id`,
  );
  return rows.map((row) => row.transaction_id);
}

/** Wallet entries and house counterparts of one transaction. */
export async function rowsOfTransaction(
  db: TestDatabase,
  transactionId: string,
): Promise<{ entries: number; counterparts: number }> {
  const [row] = await db.sql<{ entries: number; counterparts: number }>(
    `SELECT (SELECT count(*) FROM wallet_ledger_entries WHERE transaction_id = ?)::integer AS entries,
            (SELECT count(*) FROM system_ledger_entries WHERE transaction_id = ?)::integer AS counterparts`,
    [transactionId, transactionId],
  );
  return row ?? { entries: -1, counterparts: -1 };
}

/** How many wallet entries and house counterparts the whole database holds. */
export async function ledgerSizes(
  db: TestDatabase,
): Promise<{ entries: number; counterparts: number }> {
  const [row] = await db.sql<{ entries: number; counterparts: number }>(
    `SELECT (SELECT count(*) FROM wallet_ledger_entries)::integer AS entries,
            (SELECT count(*) FROM system_ledger_entries)::integer AS counterparts`,
  );
  return row ?? { entries: -1, counterparts: -1 };
}

// ---- the global check ---------------------------------------------------------------------

interface SideText {
  credits: string;
  debits: string;
}

/** One currency of the books and its check, every amount as decimal text. */
export interface CheckedCurrency {
  currency: string;
  wallets: SideText;
  accounts: Record<SystemAccount, SideText>;
  storedBalances: string;
  divergentWallets: number;
  total: string;
  storedBalancesMatch: boolean;
  balanced: boolean;
}

export interface CheckedBooks {
  balanced: boolean;
  unbalancedEntries: number;
  currencies: CheckedCurrency[];
}

const textOf = (sum: MoneySum): string => sum.toJSON().amount;
const sideText = (side: SideTotals): SideText => ({
  credits: textOf(side.credits),
  debits: textOf(side.debits),
});

/** The books of the whole database, as the reader gives them, next to their check. */
export async function checkedBooksOf(db: TestDatabase): Promise<CheckedBooks> {
  const books = await new MikroOrmLedgerBooksReader(db.runner).read();
  const check = checkLedgerBooks(books);
  return {
    balanced: check.balanced,
    unbalancedEntries: check.unbalancedEntries,
    currencies: books.currencies.map((currency) => {
      const checked = check.currencies.find((each) => each.currency === currency.currency);
      return {
        currency: currency.currency,
        wallets: sideText(currency.wallets),
        accounts: {
          [SystemAccount.Funding]: sideText(currency.accounts[SystemAccount.Funding]),
          [SystemAccount.Stakes]: sideText(currency.accounts[SystemAccount.Stakes]),
          [SystemAccount.Payouts]: sideText(currency.accounts[SystemAccount.Payouts]),
        },
        storedBalances: textOf(currency.storedBalances),
        divergentWallets: currency.divergentWallets,
        total: checked === undefined ? 'missing' : textOf(checked.total),
        storedBalancesMatch: checked?.storedBalancesMatch ?? false,
        balanced: checked?.balanced ?? false,
      };
    }),
  };
}

// The repository root, where `bun run` finds the command.
const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

/** `bun run src/tools/check-ledger.ts` against the test database: exit code and both outputs. */
export async function runLedgerCheck(
  db: TestDatabase,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, 'run', 'src/tools/check-ledger.ts'], {
    cwd: ROOT,
    env: { ...process.env, ...integrationEnv({ DATABASE_NAME: db.name }) },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

// ---- statements ---------------------------------------------------------------------------

/**
 * A statement as a short tag: `begin`, `commit`, `rollback`, `timeouts`, `lock <table>` (a SELECT
 * FOR UPDATE), `select <table>`, `insert <table>`, `update <table>` or `delete <table>`, with
 * ` refused` when the database failed it. Values never leave the logger.
 */
function tagOf(query: string, failed: boolean): string {
  const sql = query.replace(/\s+/g, ' ').trim().toLowerCase();
  let tag = 'other';
  if (sql.startsWith('start transaction') || sql === 'begin') {
    tag = 'begin';
  } else if (sql === 'commit' || sql === 'rollback') {
    tag = sql;
  } else if (sql.startsWith('select set_config(')) {
    tag = 'timeouts';
  } else {
    const write = /^(insert into|update|delete from) "?(\w+)"?/.exec(sql);
    const read = /^select .*? from "?(\w+)"?/.exec(sql);
    if (write?.[1] !== undefined && write[2] !== undefined) {
      tag = `${write[1].split(' ')[0]} ${write[2]}`;
    } else if (read?.[1] !== undefined) {
      tag = `${sql.endsWith(' for update') ? 'lock' : 'select'} ${read[1]}`;
    }
  }
  return failed ? `${tag} refused` : tag;
}

export interface StatementRecorder {
  /** A runner over an ORM of its own, every statement of which is recorded. */
  readonly runner: MikroOrmTransactionRunner;
  /** The tags of each transaction, from begin to commit or rollback, in order. */
  transactions(): string[][];
  clear(): void;
  close(): Promise<void>;
}

/** Records the statements of a runner of its own over the test database. */
export async function statementRecorder(db: TestDatabase): Promise<StatementRecorder> {
  const tags: string[] = [];
  const logger: Logger = {
    log() {},
    error() {},
    warn() {},
    setDebugMode() {},
    isEnabled: () => true,
    logQuery(context: LogContext) {
      if (typeof context.query === 'string') {
        tags.push(tagOf(context.query, context.level === 'error'));
      }
    },
  };
  const orm = await MikroORM.init({
    ...buildMikroOrmOptions(db.config),
    contextName: 'statement-recorder',
    debug: ['query'],
    loggerFactory: () => logger,
  });
  return {
    runner: new MikroOrmTransactionRunner(orm),
    transactions: () => {
      const groups: string[][] = [];
      let current: string[] | undefined;
      for (const tag of tags) {
        if (tag === 'begin') {
          current = [];
          groups.push(current);
        }
        current?.push(tag);
        if (tag === 'commit' || tag === 'rollback') {
          current = undefined;
        }
      }
      return groups;
    },
    clear: () => {
      tags.length = 0;
    },
    close: () => orm.close(true),
  };
}

/** The locks and writes of a transaction's tags: no begin, commit, timeouts or plain reads. */
export function locksAndWrites(transaction: readonly string[]): string[] {
  return transaction.filter((tag) => /^(lock|insert|update|delete) /.test(tag));
}
