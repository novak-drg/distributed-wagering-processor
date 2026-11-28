import type { MoneySum } from '../../shared/money-sum.ts';
import type { SystemAccount } from './system-account.ts';

/** Every total of the books is a sum of many rows, so it may pass the range of Money. */
export interface SideTotals {
  readonly credits: MoneySum;
  readonly debits: MoneySum;
}

export interface CurrencyBooks {
  readonly currency: string;
  /** Every wallet entry of the currency. */
  readonly wallets: SideTotals;
  /** Every house entry of the currency, by account; an account without entries has zero totals. */
  readonly accounts: Readonly<Record<SystemAccount, SideTotals>>;
  /** Sum of the stored balances of the currency's wallets. */
  readonly storedBalances: MoneySum;
  /** Wallets of the currency whose stored balance differs from the sum of their own entries. */
  readonly divergentWallets: number;
}

export interface LedgerBooks {
  /** One per currency found in wallets or in either ledger, ordered by currency. */
  readonly currencies: readonly CurrencyBooks[];
  /** Wallet entries, in every currency, whose counterpart is missing or does not cancel them. */
  readonly unbalancedEntries: number;
}

/** Reads the totals and counts in one statement, so they come from one consistent snapshot. */
export interface LedgerBooksReader {
  read(): Promise<LedgerBooks>;
}
