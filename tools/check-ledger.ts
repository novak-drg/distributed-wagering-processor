import 'reflect-metadata';
import { MikroORM } from '@mikro-orm/postgresql';
import { type AppConfig, ConfigError, loadConfig } from '../src/config/env.schema.ts';
import { buildMikroOrmOptions } from '../src/database/mikro-orm.config.ts';
import { MikroOrmTransactionRunner } from '../src/database/mikro-orm-transaction-runner.ts';
import { safeErrorFieldsWithoutStack } from '../src/shared/error-fields.ts';
import type { MoneySum } from '../src/shared/money-sum.ts';
import {
  checkLedgerBooks,
  type LedgerBooksCheck,
} from '../src/wallet/application/check-ledger-books.ts';
import type { LedgerBooks, SideTotals } from '../src/wallet/domain/ledger-books.ts';
import { SystemAccount } from '../src/wallet/domain/system-account.ts';
import { MikroOrmLedgerBooksReader } from '../src/wallet/infrastructure/persistence/mikro-orm-ledger-books-reader.ts';

// Checks that the double-entry books close in every currency: both sides sum to zero, every
// wallet's stored balance matches its own entries and every wallet entry has the counterpart that
// cancels it. Prints one JSON line of aggregates by currency, account and side, and counts; never
// a wallet or player.

export const EXIT_CODES = { balanced: 0, unbalanced: 1, failed: 2 } as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

/** How long the command waits for its connection to the database to open. */
export const LEDGER_CHECK_CONNECT_TIMEOUT_MS = 5_000;

/** How long the books statement may run before the server cancels it. */
export const LEDGER_CHECK_STATEMENT_TIMEOUT_MS = 30_000;

/** How long the client waits for an answer: above the statement timeout, so the server cancels first. */
export const LEDGER_CHECK_QUERY_TIMEOUT_MS = LEDGER_CHECK_STATEMENT_TIMEOUT_MS + 5_000;

/**
 * The application's ORM options with deadlines of the command's own: the books are read in
 * auto-commit, outside TransactionRunner.run, so the runner's timeouts do not apply.
 */
export function ledgerCheckOrmOptions(config: AppConfig) {
  const options = buildMikroOrmOptions(config, { queryTimeoutMs: LEDGER_CHECK_QUERY_TIMEOUT_MS });
  const driverOptions: Record<string, unknown> = {
    ...options.driverOptions,
    connectionTimeoutMillis: LEDGER_CHECK_CONNECT_TIMEOUT_MS,
    // pg sends it as a startup parameter, so it holds for every statement of the connection.
    statement_timeout: LEDGER_CHECK_STATEMENT_TIMEOUT_MS,
  };
  return { ...options, driverOptions };
}

export interface SideOutput {
  readonly credits: string;
  readonly debits: string;
}

export interface CurrencyOutput {
  readonly currency: string;
  readonly wallets: SideOutput;
  readonly accounts: Readonly<Record<SystemAccount, SideOutput>>;
  readonly storedBalances: string;
  /** Wallets whose stored balance differs from their own entries: 0 in balanced books. */
  readonly divergentWallets: number;
  /** Signed total of both sides: 0.00 in balanced books. */
  readonly total: string;
  readonly storedBalancesMatch: boolean;
  readonly balanced: boolean;
}

export interface LedgerCheckOutput {
  readonly balanced: boolean;
  readonly unbalancedEntries: number;
  readonly currencies: readonly CurrencyOutput[];
}

const amountOf = (sum: MoneySum): string => sum.toJSON().amount;

const sideOutput = (side: SideTotals): SideOutput => ({
  credits: amountOf(side.credits),
  debits: amountOf(side.debits),
});

/** The printed line: every amount as decimal text with 2 places, never a number. */
export function ledgerCheckOutput(books: LedgerBooks, check: LedgerBooksCheck): LedgerCheckOutput {
  const checks = new Map(check.currencies.map((currency) => [currency.currency, currency]));
  return {
    balanced: check.balanced,
    unbalancedEntries: check.unbalancedEntries,
    currencies: books.currencies.map((currency) => {
      const checked = checks.get(currency.currency);
      if (checked === undefined) {
        throw new Error('the check has no result for a currency of the books');
      }
      return {
        currency: currency.currency,
        wallets: sideOutput(currency.wallets),
        accounts: {
          [SystemAccount.Funding]: sideOutput(currency.accounts[SystemAccount.Funding]),
          [SystemAccount.Stakes]: sideOutput(currency.accounts[SystemAccount.Stakes]),
          [SystemAccount.Payouts]: sideOutput(currency.accounts[SystemAccount.Payouts]),
        },
        storedBalances: amountOf(currency.storedBalances),
        divergentWallets: currency.divergentWallets,
        total: amountOf(checked.total),
        storedBalancesMatch: checked.storedBalancesMatch,
        balanced: checked.balanced,
      };
    }),
  };
}

/** What may be printed about a failure: the configuration problems, else name and code only. */
export function failureFields(error: unknown): Record<string, unknown> {
  if (error instanceof ConfigError) {
    // ConfigError messages list variable names and rules only.
    return { errorName: error.name, reason: error.message };
  }
  return safeErrorFieldsWithoutStack(error);
}

/** Where the command writes: the books line to `out`, a failure line to `err`. */
export interface LedgerCheckWriters {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

const CONSOLE_WRITERS: LedgerCheckWriters = {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
};

function reportFailure(error: unknown, writers: LedgerCheckWriters): ExitCode {
  writers.err(
    JSON.stringify({ level: 'error', msg: 'ledger check failed', ...failureFields(error) }),
  );
  return EXIT_CODES.failed;
}

/**
 * Reads, checks and prints the books, and returns the exit code. A read that fails, a deadline
 * that runs out among them, prints one error line instead and returns `failed`.
 */
export async function checkLedger(
  read: () => Promise<LedgerBooks>,
  writers: LedgerCheckWriters = CONSOLE_WRITERS,
): Promise<ExitCode> {
  try {
    const books = await read();
    const check = checkLedgerBooks(books);
    writers.out(JSON.stringify(ledgerCheckOutput(books, check)));
    return check.balanced ? EXIT_CODES.balanced : EXIT_CODES.unbalanced;
  } catch (error) {
    return reportFailure(error, writers);
  }
}

async function main(): Promise<void> {
  let orm: MikroORM | undefined;
  try {
    // On the host this needs the .env file, as the setup script does.
    const config = loadConfig(process.env);
    orm = await MikroORM.init(ledgerCheckOrmOptions(config));
    const reader = new MikroOrmLedgerBooksReader(new MikroOrmTransactionRunner(orm));
    process.exitCode = await checkLedger(() => reader.read());
  } catch (error) {
    process.exitCode = reportFailure(error, CONSOLE_WRITERS);
  } finally {
    // Guarded, so a failed close cannot leave with code 1 and read as unbalanced books.
    await orm?.close().catch((error: unknown) => {
      process.exitCode = reportFailure(error, CONSOLE_WRITERS);
    });
  }
}

if (import.meta.main) {
  await main();
}
