import 'reflect-metadata';
import { MikroORM } from '@mikro-orm/postgresql';
import { ConfigError, loadConfig } from '../config/env.schema.ts';
import { buildMikroOrmOptions } from '../database/mikro-orm.config.ts';
import { MikroOrmTransactionRunner } from '../database/mikro-orm-transaction-runner.ts';
import { safeErrorFields } from '../shared/error-fields.ts';
import type { Money } from '../shared/money.ts';
import {
  checkLedgerBooks,
  type LedgerBooksCheck,
} from '../wallet/application/check-ledger-books.ts';
import type { LedgerBooks, SideTotals } from '../wallet/domain/ledger-books.ts';
import { SystemAccount } from '../wallet/domain/system-account.ts';
import { MikroOrmLedgerBooksReader } from '../wallet/infrastructure/persistence/mikro-orm-ledger-books-reader.ts';

// Checks that the double-entry books close in every currency: both sides sum to zero, the stored
// balances match the wallet ledger and every wallet entry has the counterpart that cancels it.
// Prints one JSON line of house aggregates by currency, account and side; never a wallet or player.

export const EXIT_CODES = { balanced: 0, unbalanced: 1, failed: 2 } as const;

export interface SideOutput {
  readonly credits: string;
  readonly debits: string;
}

export interface CurrencyOutput {
  readonly currency: string;
  readonly wallets: SideOutput;
  readonly accounts: Readonly<Record<SystemAccount, SideOutput>>;
  readonly storedBalances: string;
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

const amountOf = (money: Money): string => money.toJSON().amount;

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
  const { stack: _stack, ...fields } = safeErrorFields(error);
  return fields;
}

function reportFailure(error: unknown): void {
  console.error(
    JSON.stringify({ level: 'error', msg: 'ledger check failed', ...failureFields(error) }),
  );
  process.exitCode = EXIT_CODES.failed;
}

async function main(): Promise<void> {
  let orm: MikroORM | undefined;
  try {
    // On the host this needs the .env file, as the setup script does.
    const config = loadConfig(process.env);
    orm = await MikroORM.init(buildMikroOrmOptions(config));
    const books = await new MikroOrmLedgerBooksReader(new MikroOrmTransactionRunner(orm)).read();
    const check = checkLedgerBooks(books);
    console.log(JSON.stringify(ledgerCheckOutput(books, check)));
    process.exitCode = check.balanced ? EXIT_CODES.balanced : EXIT_CODES.unbalanced;
  } catch (error) {
    reportFailure(error);
  } finally {
    // Guarded, so a failed close cannot leave with code 1 and read as unbalanced books.
    await orm?.close().catch(reportFailure);
  }
}

if (import.meta.main) {
  await main();
}
