import { describe, expect, it } from 'bun:test';
import { ConfigError } from '../config/env.schema.ts';
import { Money } from '../shared/money.ts';
import { checkLedgerBooks } from '../wallet/application/check-ledger-books.ts';
import type { CurrencyBooks, LedgerBooks } from '../wallet/domain/ledger-books.ts';
import { EXIT_CODES, failureFields, ledgerCheckOutput } from './check-ledger.ts';

function money(amount: string, currency: string): Money {
  return Money.from({ amount, currency });
}

function currencyBooks(
  currency: string,
  [walletCredits, walletDebits]: readonly [string, string],
  funding: string,
  stakes: string,
  stored: string,
): CurrencyBooks {
  const zero = money('0.00', currency);
  return {
    currency,
    wallets: { credits: money(walletCredits, currency), debits: money(walletDebits, currency) },
    accounts: {
      FUNDING: { credits: zero, debits: money(funding, currency) },
      STAKES: { credits: money(stakes, currency), debits: zero },
      PAYOUTS: { credits: zero, debits: zero },
    },
    storedBalances: money(stored, currency),
  };
}

const ZERO_SIDE = { credits: '0.00', debits: '0.00' };

describe('ledgerCheckOutput', () => {
  it('prints balanced books as aggregates by currency, account and side, amounts as text', () => {
    const books: LedgerBooks = {
      currencies: [currencyBooks('BRL', ['100.00', '25.00'], '100.00', '25.00', '75.00')],
      unbalancedEntries: 0,
    };

    const output = ledgerCheckOutput(books, checkLedgerBooks(books));

    expect(output).toEqual({
      balanced: true,
      unbalancedEntries: 0,
      currencies: [
        {
          currency: 'BRL',
          wallets: { credits: '100.00', debits: '25.00' },
          accounts: {
            FUNDING: { credits: '0.00', debits: '100.00' },
            STAKES: { credits: '25.00', debits: '0.00' },
            PAYOUTS: ZERO_SIDE,
          },
          storedBalances: '75.00',
          total: '0.00',
          storedBalancesMatch: true,
          balanced: true,
        },
      ],
    });
    expect(JSON.stringify(output)).not.toMatch(/:\s*-?\d+\.\d+[,}]/);
  });

  it('prints open books with the signed total of the currency that does not close', () => {
    // USD: a BET of 5.00 without its STAKES credit.
    const books: LedgerBooks = {
      currencies: [
        currencyBooks('BRL', ['100.00', '25.00'], '100.00', '25.00', '75.00'),
        currencyBooks('USD', ['50.00', '5.00'], '50.00', '0.00', '45.00'),
      ],
      unbalancedEntries: 1,
    };

    const output = ledgerCheckOutput(books, checkLedgerBooks(books));

    expect(output.balanced).toBe(false);
    expect(output.unbalancedEntries).toBe(1);
    expect(
      output.currencies.map(({ currency, total, balanced }) => ({ currency, total, balanced })),
    ).toEqual([
      { currency: 'BRL', total: '0.00', balanced: true },
      { currency: 'USD', total: '-5.00', balanced: false },
    ]);
  });

  it('prints an empty database as balanced books without currencies', () => {
    const books: LedgerBooks = { currencies: [], unbalancedEntries: 0 };

    expect(ledgerCheckOutput(books, checkLedgerBooks(books))).toEqual({
      balanced: true,
      unbalancedEntries: 0,
      currencies: [],
    });
  });

  it('refuses a check that misses a currency of the books', () => {
    const books: LedgerBooks = {
      currencies: [currencyBooks('BRL', ['1.00', '0.00'], '1.00', '0.00', '1.00')],
      unbalancedEntries: 0,
    };

    expect(() =>
      ledgerCheckOutput(books, { currencies: [], unbalancedEntries: 0, balanced: true }),
    ).toThrow('the check has no result for a currency of the books');
  });
});

describe('failureFields', () => {
  it('keeps the name and code of a connection error, never its message', () => {
    const error = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5442 secret-value'), {
      code: 'ECONNREFUSED',
    });

    const fields = failureFields(error);

    expect(fields).toEqual({ errorName: 'Error', code: 'ECONNREFUSED' });
    expect(JSON.stringify(fields)).not.toContain('secret-value');
  });

  it('keeps the configuration problems, which name variables only', () => {
    const fields = failureFields(new ConfigError(['DATABASE_PORT: must be an integer']));

    expect(fields).toEqual({
      errorName: 'ConfigError',
      reason: 'Invalid configuration:\n  - DATABASE_PORT: must be an integer',
    });
  });
});

describe('EXIT_CODES', () => {
  it('tells closed books, open books and a failed check apart', () => {
    expect(EXIT_CODES).toEqual({ balanced: 0, unbalanced: 1, failed: 2 });
  });
});
