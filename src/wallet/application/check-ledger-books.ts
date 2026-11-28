import type { MoneySum } from '../../shared/money-sum.ts';
import type { CurrencyBooks, LedgerBooks, SideTotals } from '../domain/ledger-books.ts';
import { SystemAccount } from '../domain/system-account.ts';

export interface CurrencyCheck {
  readonly currency: string;
  /** Wallet credits − debits + every account's credits − debits: zero in balanced books. */
  readonly total: MoneySum;
  /**
   * No divergent wallet, so differences of opposite sign in two wallets cannot cancel out, and the
   * stored balances add up to wallet credits − debits.
   */
  readonly storedBalancesMatch: boolean;
  /** A zero total and stored balances that match. */
  readonly balanced: boolean;
}

export interface LedgerBooksCheck {
  readonly currencies: readonly CurrencyCheck[];
  readonly unbalancedEntries: number;
  /** Every currency balanced and no unbalanced entry. */
  readonly balanced: boolean;
}

function net(side: SideTotals): MoneySum {
  return side.credits.subtract(side.debits);
}

function checkCurrency(books: CurrencyBooks): CurrencyCheck {
  const wallets = net(books.wallets);
  const total = Object.values(SystemAccount).reduce(
    (sum, account) => sum.add(net(books.accounts[account])),
    wallets,
  );
  const storedBalancesMatch = books.divergentWallets === 0 && books.storedBalances.equals(wallets);
  return {
    currency: books.currency,
    total,
    storedBalancesMatch,
    balanced: total.isZero() && storedBalancesMatch,
  };
}

/** Pure: whether the books close, by currency and as a whole. */
export function checkLedgerBooks(books: LedgerBooks): LedgerBooksCheck {
  const currencies = books.currencies.map(checkCurrency);
  return {
    currencies,
    unbalancedEntries: books.unbalancedEntries,
    balanced: books.unbalancedEntries === 0 && currencies.every((currency) => currency.balanced),
  };
}
