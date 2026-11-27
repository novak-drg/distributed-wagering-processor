import { describe, expect, test } from 'bun:test';
import { MoneySum } from '../../../src/shared/money-sum.ts';
import type {
  CurrencyBooks,
  LedgerBooks,
  SideTotals,
} from '../../../src/wallet/domain/ledger-books.ts';
import { SystemAccount } from '../../../src/wallet/domain/system-account.ts';
import { doubleEntryResult } from './verify.ts';

// The books verdict of the load test, from books built by hand. Reading the books from a database
// is covered by the integration tests of the global check; the load run exercises the wiring.

const money = (amount: string) => MoneySum.from({ amount, currency: 'BRL' });
const side = (credits: string, debits: string): SideTotals => ({
  credits: money(credits),
  debits: money(debits),
});

function currencyBooks(overrides: Partial<CurrencyBooks> = {}): CurrencyBooks {
  return {
    currency: 'BRL',
    wallets: side('100.00', '0.00'),
    accounts: {
      [SystemAccount.Funding]: side('0.00', '100.00'),
      [SystemAccount.Stakes]: side('0.00', '0.00'),
      [SystemAccount.Payouts]: side('0.00', '0.00'),
    },
    storedBalances: money('100.00'),
    divergentWallets: 0,
    ...overrides,
  };
}

const booksOf = (currency: CurrencyBooks, unbalancedEntries = 0): LedgerBooks => ({
  currencies: [currency],
  unbalancedEntries,
});

describe('doubleEntryResult', () => {
  test('passes for books that close', () => {
    const result = doubleEntryResult(booksOf(currencyBooks()));
    expect(result.passed).toBe(true);
    expect(result.detail).toBe('1 currencies, 0 entries without counterpart, 0 not closing');
  });

  test('fails with the total of the currency that does not close', () => {
    const result = doubleEntryResult(
      booksOf(
        currencyBooks({ wallets: side('130.00', '0.00'), storedBalances: money('130.00') }),
        1,
      ),
    );
    expect(result.passed).toBe(false);
    expect(result.detail).toBe(
      '1 currencies, 1 entries without counterpart, 1 not closing (BRL total 30.00, 0 divergent wallets)',
    );
  });

  test('fails on divergent wallets even when the totals cancel out', () => {
    const result = doubleEntryResult(booksOf(currencyBooks({ divergentWallets: 2 })));
    expect(result.passed).toBe(false);
    expect(result.detail).toContain('BRL total 0.00, 2 divergent wallets');
  });
});
