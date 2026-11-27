import { describe, expect, it } from 'bun:test';
import { InvalidMoneyError } from '../../../shared/errors.ts';
import type { SideTotals } from '../../domain/ledger-books.ts';
import { type LedgerBooksRow, ledgerBooksFromRows } from './mikro-orm-ledger-books-reader.ts';

function row(fields: Partial<LedgerBooksRow> & Pick<LedgerBooksRow, 'part'>): LedgerBooksRow {
  return {
    currency: null,
    account: null,
    direction: null,
    total: null,
    entries: null,
    ...fields,
  };
}

const unbalanced = (entries: number) => row({ part: 'UNBALANCED', entries });
const divergent = (currency: string, entries: number) =>
  row({ part: 'DIVERGENT', currency, entries });

function amounts(side: SideTotals | undefined) {
  return side && { credits: side.credits.toJSON(), debits: side.debits.toJSON() };
}

describe('ledgerBooksFromRows', () => {
  it('places every part by currency, account and direction', () => {
    const books = ledgerBooksFromRows([
      row({ part: 'WALLET', currency: 'BRL', direction: 'CREDIT', total: '140.00' }),
      row({ part: 'WALLET', currency: 'BRL', direction: 'DEBIT', total: '25.00' }),
      row({
        part: 'HOUSE',
        currency: 'BRL',
        account: 'FUNDING',
        direction: 'DEBIT',
        total: '100.00',
      }),
      row({
        part: 'HOUSE',
        currency: 'BRL',
        account: 'STAKES',
        direction: 'CREDIT',
        total: '25.00',
      }),
      row({
        part: 'HOUSE',
        currency: 'BRL',
        account: 'PAYOUTS',
        direction: 'DEBIT',
        total: '40.00',
      }),
      row({ part: 'BALANCES', currency: 'BRL', total: '115.00' }),
      unbalanced(2),
      divergent('BRL', 3),
    ]);

    expect(books.unbalancedEntries).toBe(2);
    expect(books.currencies).toHaveLength(1);
    const [brl] = books.currencies;
    const money = (amount: string) => ({ amount, currency: 'BRL' });
    expect(brl?.currency).toBe('BRL');
    expect(amounts(brl?.wallets)).toEqual({ credits: money('140.00'), debits: money('25.00') });
    expect(amounts(brl?.accounts.FUNDING)).toEqual({
      credits: money('0.00'),
      debits: money('100.00'),
    });
    expect(amounts(brl?.accounts.STAKES)).toEqual({
      credits: money('25.00'),
      debits: money('0.00'),
    });
    expect(amounts(brl?.accounts.PAYOUTS)).toEqual({
      credits: money('0.00'),
      debits: money('40.00'),
    });
    expect(brl?.storedBalances.toJSON()).toEqual(money('115.00'));
    expect(brl?.divergentWallets).toBe(3);
  });

  it('counts divergent wallets by currency, zero where the query left no row', () => {
    const books = ledgerBooksFromRows([
      row({ part: 'BALANCES', currency: 'BRL', total: '10.00' }),
      row({ part: 'BALANCES', currency: 'USD', total: '20.00' }),
      divergent('USD', 2),
      unbalanced(0),
    ]);

    expect(
      books.currencies.map(({ currency, divergentWallets }) => ({ currency, divergentWallets })),
    ).toEqual([
      { currency: 'BRL', divergentWallets: 0 },
      { currency: 'USD', divergentWallets: 2 },
    ]);
  });

  it('gives zero totals to every part a currency has no row for, and orders the currencies', () => {
    const books = ledgerBooksFromRows([
      row({ part: 'BALANCES', currency: 'USD', total: '0.00' }),
      row({ part: 'HOUSE', currency: 'EUR', account: 'STAKES', direction: 'DEBIT', total: '1.00' }),
      row({ part: 'WALLET', currency: 'BRL', direction: 'CREDIT', total: '3.00' }),
      unbalanced(0),
    ]);

    expect(books.currencies.map((currency) => currency.currency)).toEqual(['BRL', 'EUR', 'USD']);
    const [brl, eur, usd] = books.currencies;
    expect(brl?.wallets.debits.toJSON()).toEqual({ amount: '0.00', currency: 'BRL' });
    expect(brl?.storedBalances.toJSON()).toEqual({ amount: '0.00', currency: 'BRL' });
    expect(brl?.accounts.FUNDING.credits.isZero()).toBe(true);
    expect(eur?.wallets.credits.toJSON()).toEqual({ amount: '0.00', currency: 'EUR' });
    expect(eur?.accounts.STAKES.debits.toJSON()).toEqual({ amount: '1.00', currency: 'EUR' });
    expect(eur?.accounts.PAYOUTS.debits.isZero()).toBe(true);
    for (const account of ['FUNDING', 'STAKES', 'PAYOUTS'] as const) {
      expect(usd?.accounts[account].credits.toJSON()).toEqual({ amount: '0.00', currency: 'USD' });
    }
  });

  it('reads an empty database as books without currencies', () => {
    expect(ledgerBooksFromRows([unbalanced(0)])).toEqual({ currencies: [], unbalancedEntries: 0 });
  });

  it('returns frozen books', () => {
    const books = ledgerBooksFromRows([
      row({ part: 'WALLET', currency: 'BRL', direction: 'CREDIT', total: '3.00' }),
      unbalanced(0),
    ]);

    expect(Object.isFrozen(books)).toBe(true);
    expect(Object.isFrozen(books.currencies)).toBe(true);
    expect(Object.isFrozen(books.currencies[0])).toBe(true);
    expect(Object.isFrozen(books.currencies[0]?.wallets)).toBe(true);
    expect(Object.isFrozen(books.currencies[0]?.accounts)).toBe(true);
  });

  it.each([
    ['no unbalanced count', [] as LedgerBooksRow[]],
    ['two unbalanced counts', [unbalanced(0), unbalanced(0)]],
    ['a negative unbalanced count', [unbalanced(-1)]],
    ['an unbalanced count that is not an integer', [unbalanced(1.5)]],
    [
      'an unknown system account',
      [
        row({ part: 'HOUSE', currency: 'BRL', account: 'FEES', direction: 'DEBIT', total: '1.00' }),
        unbalanced(0),
      ],
    ],
    [
      'an unknown direction',
      [
        row({ part: 'WALLET', currency: 'BRL', direction: 'SIDEWAYS', total: '1.00' }),
        unbalanced(0),
      ],
    ],
    ['an unknown part', [row({ part: 'OTHER', currency: 'BRL', total: '1.00' }), unbalanced(0)]],
    ['a row without its currency', [row({ part: 'BALANCES', total: '1.00' }), unbalanced(0)]],
    ['a negative divergent count', [divergent('BRL', -1), unbalanced(0)]],
    ['a divergent count that is not an integer', [divergent('BRL', 0.5), unbalanced(0)]],
    [
      'two divergent counts for one currency',
      [divergent('BRL', 1), divergent('BRL', 1), unbalanced(0)],
    ],
    [
      'a divergent count without its currency',
      [row({ part: 'DIVERGENT', entries: 1 }), unbalanced(0)],
    ],
    [
      'a divergent row without its count',
      [row({ part: 'DIVERGENT', currency: 'BRL' }), unbalanced(0)],
    ],
    [
      'a house row without its account',
      [row({ part: 'HOUSE', currency: 'BRL', direction: 'DEBIT', total: '1.00' }), unbalanced(0)],
    ],
  ])('fails loudly on %s instead of dropping it', (_label, rows) => {
    expect(() => ledgerBooksFromRows(rows)).toThrow(Error);
  });

  it('keeps every total beyond the range of Money exactly, to the cent', () => {
    const books = ledgerBooksFromRows([
      row({
        part: 'WALLET',
        currency: 'BRL',
        direction: 'CREDIT',
        total: '300000000000000024.97',
      }),
      row({ part: 'WALLET', currency: 'BRL', direction: 'DEBIT', total: '25.00' }),
      row({
        part: 'HOUSE',
        currency: 'BRL',
        account: 'FUNDING',
        direction: 'DEBIT',
        total: '299999999999999999.97',
      }),
      row({ part: 'BALANCES', currency: 'BRL', total: '299999999999999999.97' }),
      unbalanced(0),
    ]);

    const [brl] = books.currencies;
    const money = (amount: string) => ({ amount, currency: 'BRL' });
    expect(amounts(brl?.wallets)).toEqual({
      credits: money('300000000000000024.97'),
      debits: money('25.00'),
    });
    expect(brl?.accounts.FUNDING.debits.toJSON()).toEqual(money('299999999999999999.97'));
    expect(brl?.storedBalances.toJSON()).toEqual(money('299999999999999999.97'));
  });

  it.each([
    ['in scientific notation', '1e20'],
    ['with 1 decimal place', '1.5'],
    ['that is not a number', 'NaN'],
    ['that is empty', ''],
  ])('fails loudly on a total %s instead of reading it', (_label, total) => {
    expect(() =>
      ledgerBooksFromRows([
        row({ part: 'WALLET', currency: 'BRL', direction: 'CREDIT', total }),
        unbalanced(0),
      ]),
    ).toThrow(InvalidMoneyError);
  });
});
