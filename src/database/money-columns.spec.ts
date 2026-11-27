import { describe, expect, it } from 'bun:test';
import { InvalidMoneyError } from '../shared/errors.ts';
import { Money } from '../shared/money.ts';
import { amountColumn, moneyFromColumns } from './money-columns.ts';

describe('moneyFromColumns', () => {
  it('rebuilds Money from a numeric(19,2) string and its currency', () => {
    const money = moneyFromColumns('100.00', 'BRL');

    expect(money.equals(Money.from({ amount: '100.00', currency: 'BRL' }))).toBe(true);
    expect(money.toJSON()).toEqual({ amount: '100.00', currency: 'BRL' });
  });

  it('reads zero', () => {
    expect(moneyFromColumns('0.00', 'USD').isZero()).toBe(true);
  });

  it('reads the largest value numeric(19,2) holds', () => {
    expect(moneyFromColumns('99999999999999999.99', 'BRL').toJSON().amount).toBe(
      '99999999999999999.99',
    );
  });

  it.each([
    ['a negative amount', '-1.00'],
    ['an empty amount', ''],
    ['scientific notation', '1e5'],
    ['three decimal places', '1.005'],
    ['text', 'abc'],
    ['a value above numeric(19,2)', '100000000000000000.00'],
  ])('fails loudly on %s', (_label, amount) => {
    expect(() => moneyFromColumns(amount, 'BRL')).toThrow(InvalidMoneyError);
  });

  it('fails loudly on a malformed currency', () => {
    expect(() => moneyFromColumns('1.00', 'brl')).toThrow(InvalidMoneyError);
  });

  it('fails loudly when the driver hands over a number instead of a string', () => {
    const amount = 10 as unknown as string;

    expect(() => moneyFromColumns(amount, 'BRL')).toThrow(InvalidMoneyError);
  });
});

describe('amountColumn', () => {
  it.each([
    ['25', '25.00'],
    ['25.5', '25.50'],
    ['0', '0.00'],
    ['0.01', '0.01'],
    ['99999999999999999.99', '99999999999999999.99'],
  ])('writes %s as %s', (amount, expected) => {
    expect(amountColumn(Money.from({ amount, currency: 'BRL' }))).toBe(expected);
  });

  it.each(['0.00', '10.00', '123.45', '99999999999999999.99'])(
    'round-trips the stored value %s unchanged',
    (stored) => {
      expect(amountColumn(moneyFromColumns(stored, 'BRL'))).toBe(stored);
    },
  );
});
