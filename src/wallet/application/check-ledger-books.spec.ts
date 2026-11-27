import { describe, expect, it } from 'bun:test';
import { MoneySum } from '../../shared/money-sum.ts';
import type { CurrencyBooks, LedgerBooks, SideTotals } from '../domain/ledger-books.ts';
import { SystemAccount } from '../domain/system-account.ts';
import { checkLedgerBooks } from './check-ledger-books.ts';

type Pair = readonly [credits: string, debits: string];

interface BooksInput {
  readonly wallets?: Pair;
  readonly funding?: Pair;
  readonly stakes?: Pair;
  readonly payouts?: Pair;
  readonly stored?: string;
  readonly divergent?: number;
}

function side(currency: string, [credits, debits]: Pair): SideTotals {
  return {
    credits: MoneySum.from({ amount: credits, currency }),
    debits: MoneySum.from({ amount: debits, currency }),
  };
}

function currencyBooks(currency: string, input: BooksInput): CurrencyBooks {
  const zero: Pair = ['0.00', '0.00'];
  return {
    currency,
    wallets: side(currency, input.wallets ?? zero),
    accounts: {
      [SystemAccount.Funding]: side(currency, input.funding ?? zero),
      [SystemAccount.Stakes]: side(currency, input.stakes ?? zero),
      [SystemAccount.Payouts]: side(currency, input.payouts ?? zero),
    },
    storedBalances: MoneySum.from({ amount: input.stored ?? '0.00', currency }),
    divergentWallets: input.divergent ?? 0,
  };
}

/** OPENING 100.00, BET 25.00 and WIN 40.00, each with its counterpart: closed. */
const CLOSED: BooksInput = {
  wallets: ['140.00', '25.00'],
  funding: ['0.00', '100.00'],
  stakes: ['25.00', '0.00'],
  payouts: ['0.00', '40.00'],
  stored: '115.00',
};

function books(currencies: CurrencyBooks[], unbalancedEntries = 0): LedgerBooks {
  return { currencies, unbalancedEntries };
}

describe('checkLedgerBooks', () => {
  it('closes balanced books: a zero total, stored balances that match, no unbalanced entry', () => {
    const check = checkLedgerBooks(books([currencyBooks('BRL', CLOSED)]));

    expect(check.balanced).toBe(true);
    expect(check.unbalancedEntries).toBe(0);
    expect(check.currencies).toHaveLength(1);
    const [brl] = check.currencies;
    expect(brl?.currency).toBe('BRL');
    expect(brl?.total.toJSON()).toEqual({ amount: '0.00', currency: 'BRL' });
    expect(brl?.storedBalancesMatch).toBe(true);
    expect(brl?.balanced).toBe(true);
  });

  it('treats books without any currency as closed', () => {
    expect(checkLedgerBooks(books([]))).toEqual({
      currencies: [],
      unbalancedEntries: 0,
      balanced: true,
    });
  });

  it('closes a currency whose wallets hold 0.00 and have no entries', () => {
    const check = checkLedgerBooks(books([currencyBooks('EUR', {})]));

    expect(check.balanced).toBe(true);
    expect(check.currencies[0]?.total.isZero()).toBe(true);
  });

  it('opens on a wallet entry without its counterpart: the total is the missing side', () => {
    // A WIN of 30.00 that moved the balance and wrote the wallet entry, but no PAYOUTS debit.
    const check = checkLedgerBooks(
      books(
        [
          currencyBooks('BRL', {
            ...CLOSED,
            wallets: ['170.00', '25.00'],
            stored: '145.00',
          }),
        ],
        1,
      ),
    );

    expect(check.balanced).toBe(false);
    expect(check.unbalancedEntries).toBe(1);
    const [brl] = check.currencies;
    expect(brl?.total.toJSON().amount).toBe('30.00');
    expect(brl?.storedBalancesMatch).toBe(true);
    expect(brl?.balanced).toBe(false);
  });

  it('opens on an unbalanced entry even when every currency sums to zero', () => {
    const check = checkLedgerBooks(books([currencyBooks('BRL', CLOSED)], 1));

    expect(check.currencies[0]?.balanced).toBe(true);
    expect(check.balanced).toBe(false);
  });

  it('opens on the currency that does not close and keeps the one that does', () => {
    // USD: a BET of 5.00 whose STAKES credit is missing, so the house side is short.
    const check = checkLedgerBooks(
      books([
        currencyBooks('BRL', CLOSED),
        currencyBooks('USD', {
          wallets: ['50.00', '5.00'],
          funding: ['0.00', '50.00'],
          stored: '45.00',
        }),
      ]),
    );

    expect(check.balanced).toBe(false);
    expect(check.currencies.map(({ currency, balanced }) => ({ currency, balanced }))).toEqual([
      { currency: 'BRL', balanced: true },
      { currency: 'USD', balanced: false },
    ]);
    expect(check.currencies[1]?.total.toJSON()).toEqual({ amount: '-5.00', currency: 'USD' });
    expect(check.currencies[1]?.storedBalancesMatch).toBe(true);
  });

  it('opens when the stored balances differ from the wallet ledger, with a zero total', () => {
    const check = checkLedgerBooks(books([currencyBooks('BRL', { ...CLOSED, stored: '114.99' })]));

    const [brl] = check.currencies;
    expect(brl?.total.isZero()).toBe(true);
    expect(brl?.storedBalancesMatch).toBe(false);
    expect(brl?.balanced).toBe(false);
    expect(check.balanced).toBe(false);
  });

  it('opens on divergent wallets whose differences cancel out in the sums by currency', () => {
    // One wallet stores 10.00 more than its entries, another 10.00 less.
    const check = checkLedgerBooks(books([currencyBooks('BRL', { ...CLOSED, divergent: 2 })]));

    const [brl] = check.currencies;
    expect(brl?.total.isZero()).toBe(true);
    expect(brl?.storedBalancesMatch).toBe(false);
    expect(brl?.balanced).toBe(false);
    expect(check.unbalancedEntries).toBe(0);
    expect(check.balanced).toBe(false);
  });

  it('opens on one divergent wallet in one currency and keeps the other currency closed', () => {
    const check = checkLedgerBooks(
      books([currencyBooks('BRL', CLOSED), currencyBooks('USD', { ...CLOSED, divergent: 1 })]),
    );

    expect(
      check.currencies.map(({ currency, storedBalancesMatch, balanced }) => ({
        currency,
        storedBalancesMatch,
        balanced,
      })),
    ).toEqual([
      { currency: 'BRL', storedBalancesMatch: true, balanced: true },
      { currency: 'USD', storedBalancesMatch: false, balanced: false },
    ]);
    expect(check.balanced).toBe(false);
  });

  it('sums every account with its own sign: refunds and rollbacks go back through them', () => {
    // OPENING 100.00; BET 20.00 refunded; BET 10.00; WIN 15.00 rolled back.
    const check = checkLedgerBooks(
      books([
        currencyBooks('BRL', {
          wallets: ['135.00', '45.00'],
          funding: ['0.00', '100.00'],
          stakes: ['30.00', '20.00'],
          payouts: ['15.00', '15.00'],
          stored: '90.00',
        }),
      ]),
    );

    expect(check.balanced).toBe(true);
    expect(check.currencies[0]?.total.isZero()).toBe(true);
  });

  // Three wallets opened at 99999999999999999.99, then a BET of 25.00 and a WIN of 25.00: every
  // total but the movements is beyond the range of one balance.
  const AT_THE_LIMIT: BooksInput = {
    wallets: ['300000000000000024.97', '25.00'],
    funding: ['0.00', '299999999999999999.97'],
    stakes: ['25.00', '0.00'],
    payouts: ['0.00', '25.00'],
    stored: '299999999999999999.97',
  };

  it('closes books whose totals are beyond the range of Money, to the cent', () => {
    const check = checkLedgerBooks(books([currencyBooks('BRL', AT_THE_LIMIT)]));

    expect(check.balanced).toBe(true);
    expect(check.currencies[0]?.total.toJSON()).toEqual({ amount: '0.00', currency: 'BRL' });
    expect(check.currencies[0]?.storedBalancesMatch).toBe(true);
  });

  it('opens on one cent missing from a house total beyond the range of Money', () => {
    const check = checkLedgerBooks(
      books([
        currencyBooks('BRL', { ...AT_THE_LIMIT, funding: ['0.00', '299999999999999999.96'] }),
      ]),
    );

    const [brl] = check.currencies;
    expect(brl?.total.toJSON().amount).toBe('0.01');
    expect(brl?.storedBalancesMatch).toBe(true);
    expect(brl?.balanced).toBe(false);
    expect(check.balanced).toBe(false);
  });

  it('opens on stored balances one cent off the wallet ledger beyond the range of Money', () => {
    const check = checkLedgerBooks(
      books([currencyBooks('BRL', { ...AT_THE_LIMIT, stored: '299999999999999999.98' })]),
    );

    const [brl] = check.currencies;
    expect(brl?.total.isZero()).toBe(true);
    expect(brl?.storedBalancesMatch).toBe(false);
    expect(check.balanced).toBe(false);
  });
});
