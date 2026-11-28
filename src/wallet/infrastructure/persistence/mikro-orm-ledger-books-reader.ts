import type { MikroOrmTransactionRunner } from '../../../database/mikro-orm-transaction-runner.ts';
import { MoneySum } from '../../../shared/money-sum.ts';
import type {
  CurrencyBooks,
  LedgerBooks,
  LedgerBooksReader,
  SideTotals,
} from '../../domain/ledger-books.ts';
import { LedgerDirection } from '../../domain/ledger-direction.ts';
import { SystemAccount } from '../../domain/system-account.ts';

/** One row of BOOKS_SQL; `part` says which of the other columns are set. */
export interface LedgerBooksRow {
  part: string;
  currency: string | null;
  account: string | null;
  direction: string | null;
  total: string | null;
  /** The count of an UNBALANCED or DIVERGENT row. */
  entries: number | null;
}

// One statement, so every part reads the same snapshot even under READ COMMITTED. Sums leave as
// text with 2 places, so they never pass through a JS number, and become MoneySum: a sum of many
// rows may pass the NUMERIC(19,2) range of one balance. The unbalanced filter is the one of
// the per-wallet reconciliation: a missing counterpart, or one that does not cancel the entry.
// DIVERGENT counts, by currency, the wallets whose balance differs from their own entries, which
// the sums by currency miss when two differences cancel out; it leaves a row only above zero.
const BOOKS_SQL = `SELECT 'WALLET'::text AS part, currency, NULL::text AS account, direction,
       SUM(amount)::numeric(38,2)::text AS total, NULL::integer AS entries
  FROM wallet_ledger_entries
 GROUP BY currency, direction
UNION ALL
SELECT 'HOUSE', currency, account, direction, SUM(amount)::numeric(38,2)::text, NULL
  FROM system_ledger_entries
 GROUP BY currency, account, direction
UNION ALL
SELECT 'BALANCES', currency, NULL, NULL, SUM(balance)::numeric(38,2)::text, NULL
  FROM wallets
 GROUP BY currency
UNION ALL
SELECT 'UNBALANCED', NULL, NULL, NULL, NULL, count(*)::integer
  FROM wallet_ledger_entries e
  LEFT JOIN system_ledger_entries s ON s.wallet_entry_id = e.id
 WHERE s.wallet_entry_id IS NULL
    OR s.transaction_id <> e.transaction_id
    OR s.amount <> e.amount
    OR s.currency <> e.currency
    OR s.direction = e.direction
UNION ALL
SELECT 'DIVERGENT', w.currency, NULL, NULL, NULL, count(*)::integer
  FROM wallets w
  LEFT JOIN (SELECT wallet_id, SUM(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END) AS net
               FROM wallet_ledger_entries
              GROUP BY wallet_id) l ON l.wallet_id = w.id
 WHERE w.balance <> COALESCE(l.net, 0)
 GROUP BY w.currency`;

interface MutableSide {
  credits: MoneySum;
  debits: MoneySum;
}

interface MutableCurrency {
  wallets: MutableSide;
  accounts: Record<SystemAccount, MutableSide>;
  storedBalances: MoneySum;
  divergentWallets: number | undefined;
}

function zeroSide(currency: string): MutableSide {
  return { credits: MoneySum.zero(currency), debits: MoneySum.zero(currency) };
}

function emptyCurrency(currency: string): MutableCurrency {
  return {
    wallets: zeroSide(currency),
    accounts: {
      [SystemAccount.Funding]: zeroSide(currency),
      [SystemAccount.Stakes]: zeroSide(currency),
      [SystemAccount.Payouts]: zeroSide(currency),
    },
    storedBalances: MoneySum.zero(currency),
    divergentWallets: undefined,
  };
}

function required<T>(value: T | null, column: string, part: string): T {
  if (value === null) {
    throw new Error(`the ledger books query returned a ${part} row without ${column}`);
  }
  return value;
}

function isCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function addTo(side: MutableSide, direction: string, amount: MoneySum): void {
  if (direction === LedgerDirection.Credit) {
    side.credits = side.credits.add(amount);
  } else if (direction === LedgerDirection.Debit) {
    side.debits = side.debits.add(amount);
  } else {
    throw new Error('the ledger books query returned an unknown direction');
  }
}

function systemAccountOf(account: string): SystemAccount {
  const known = Object.values(SystemAccount).find((candidate) => candidate === account);
  if (known === undefined) {
    throw new Error('the ledger books query returned an unknown system account');
  }
  return known;
}

function frozenSide(side: MutableSide): SideTotals {
  return Object.freeze({ credits: side.credits, debits: side.debits });
}

/**
 * The books from the rows of BOOKS_SQL: every currency of any part, ordered, with zero totals where
 * a part has no row. A row it cannot place fails loudly rather than drop money from the totals.
 */
export function ledgerBooksFromRows(rows: readonly LedgerBooksRow[]): LedgerBooks {
  const currencies = new Map<string, MutableCurrency>();
  const booksOf = (currency: string): MutableCurrency => {
    let books = currencies.get(currency);
    if (books === undefined) {
      books = emptyCurrency(currency);
      currencies.set(currency, books);
    }
    return books;
  };
  let unbalancedEntries: number | undefined;

  for (const row of rows) {
    if (row.part === 'UNBALANCED') {
      const entries = required(row.entries, 'entries', row.part);
      if (unbalancedEntries !== undefined || !isCount(entries)) {
        throw new Error('the ledger books query returned an invalid unbalanced count');
      }
      unbalancedEntries = entries;
      continue;
    }
    const currency = required(row.currency, 'currency', row.part);
    if (row.part === 'DIVERGENT') {
      const wallets = required(row.entries, 'entries', row.part);
      const books = booksOf(currency);
      if (books.divergentWallets !== undefined || !isCount(wallets)) {
        throw new Error('the ledger books query returned an invalid divergent wallet count');
      }
      books.divergentWallets = wallets;
      continue;
    }
    const total = MoneySum.from({ amount: required(row.total, 'total', row.part), currency });
    const books = booksOf(currency);
    if (row.part === 'WALLET') {
      addTo(books.wallets, required(row.direction, 'direction', row.part), total);
    } else if (row.part === 'HOUSE') {
      const account = systemAccountOf(required(row.account, 'account', row.part));
      addTo(books.accounts[account], required(row.direction, 'direction', row.part), total);
    } else if (row.part === 'BALANCES') {
      books.storedBalances = books.storedBalances.add(total);
    } else {
      throw new Error('the ledger books query returned an unknown part');
    }
  }
  if (unbalancedEntries === undefined) {
    throw new Error('the ledger books query returned no unbalanced count');
  }

  const ordered: CurrencyBooks[] = [...currencies.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([currency, books]) =>
      Object.freeze({
        currency,
        wallets: frozenSide(books.wallets),
        accounts: Object.freeze({
          [SystemAccount.Funding]: frozenSide(books.accounts[SystemAccount.Funding]),
          [SystemAccount.Stakes]: frozenSide(books.accounts[SystemAccount.Stakes]),
          [SystemAccount.Payouts]: frozenSide(books.accounts[SystemAccount.Payouts]),
        }),
        storedBalances: books.storedBalances,
        divergentWallets: books.divergentWallets ?? 0,
      }),
    );
  return Object.freeze({ currencies: Object.freeze(ordered), unbalancedEntries });
}

/**
 * The global books of both sides, read in auto-commit, or inside the current transaction when
 * called within TransactionRunner.run.
 */
export class MikroOrmLedgerBooksReader implements LedgerBooksReader {
  constructor(private readonly runner: MikroOrmTransactionRunner) {}

  async read(): Promise<LedgerBooks> {
    const rows = await this.runner.entityManager().execute<LedgerBooksRow[]>(BOOKS_SQL);
    return ledgerBooksFromRows(rows);
  }
}
