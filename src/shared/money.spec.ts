import { describe, expect, it } from 'bun:test';
import { Decimal } from 'decimal.js';
import { CurrencyMismatchError, DomainError, InvalidMoneyError } from './errors.ts';
import { Money, type MoneyProps } from './money.ts';

const MAX = '99999999999999999.99';

function brl(amount: string): Money {
  return Money.from({ amount, currency: 'BRL' });
}

function usd(amount: string): Money {
  return Money.from({ amount, currency: 'USD' });
}

function failureOf(action: () => unknown): Error {
  try {
    action();
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the action to throw');
}

// Simulates untyped input (parsed JSON, a database row) reaching the factory.
function fromUntyped(input: unknown): Money {
  return Money.from(input as MoneyProps);
}

describe('Money construction', () => {
  it('is built only through its factories: the private constructor is checked by the compiler, not at run time', () => {
    // Never called: `bun run typecheck` fails when the constructor stops being private.
    const construct = () =>
      // @ts-expect-error the constructor is private, so only from, zero and max build one
      new Money(new Decimal('1.00'), 'BRL');
    void construct;
  });
});

describe('Money.from', () => {
  it('keeps the scale of 2 in the output, trailing zeros included', () => {
    expect(brl('25.00').toJSON()).toEqual({ amount: '25.00', currency: 'BRL' });
    expect(brl('25.50').toJSON()).toEqual({ amount: '25.50', currency: 'BRL' });
    expect(brl('25.05').toJSON()).toEqual({ amount: '25.05', currency: 'BRL' });
    expect(brl('0.00').toJSON()).toEqual({ amount: '0.00', currency: 'BRL' });
    expect(brl('0.01').toJSON()).toEqual({ amount: '0.01', currency: 'BRL' });
  });

  it.each([
    ['"0.00"', '0.00'],
    ['"0.01"', '0.01'],
    ['"10.00"', '10.00'],
    ['a 17-digit amount', '12345678901234567.00'],
  ])('accepts %s', (_case, amount) => {
    expect(() => brl(amount)).not.toThrow();
  });

  it('accepts the NUMERIC(19,2) maximum: 17 integer digits and 2 decimal places', () => {
    expect(brl(MAX).toJSON().amount).toBe(MAX);
  });

  it.each([
    ['no decimal places', '25'],
    ['zero without decimal places', '0'],
    ['1 decimal place', '25.5'],
    ['3 decimal places', '25.500'],
    ['3 non-zero decimal places', '25.001'],
    ['a decimal point without a fraction', '25.'],
    ['a fraction without an integer part', '.50'],
  ])('rejects an amount without exactly 2 decimal places: %s', (_case, amount) => {
    expect(() => brl(amount)).toThrow(InvalidMoneyError);
  });

  it.each([
    ['empty string', ''],
    ['only whitespace', ' '],
    ['leading whitespace', ' 25.00'],
    ['trailing whitespace', '25.00 '],
    ['trailing newline', '25.00\n'],
    ['inner whitespace', '2 5.00'],
    ['plus sign', '+25.00'],
    ['minus sign', '-25.00'],
    ['negative zero', '-0.00'],
    ['scientific notation', '1e3'],
    ['uppercase scientific notation', '2.5E1'],
    ['NaN', 'NaN'],
    ['Infinity', 'Infinity'],
    ['negative Infinity', '-Infinity'],
    ['18 integer digits', '100000000000000000.00'],
    ['an 18-digit amount', '123456789012345678.00'],
    ['two zeros', '00.00'],
    ['a leading zero before digits', '007.00'],
    ['leading zeros with decimals', '0025.50'],
    ['a leading zero before a zero fraction', '00.50'],
    ['a leading zero before a non-zero integer', '025.00'],
    ['thousands separator', '1,000.00'],
    ['comma as decimal separator', '25,00'],
    ['two decimal points', '25.0.0'],
    ['hexadecimal', '0x10'],
    ['non-ASCII digits', '٢٥'],
    ['letters', 'abc'],
  ])('rejects %s', (_case, amount) => {
    expect(() => brl(amount)).toThrow(InvalidMoneyError);
  });

  it.each([
    ['a number', 25],
    ['a bigint', 25n],
    ['null', null],
    ['undefined', undefined],
    ['a boolean', true],
    ['an object', {}],
    ['a boxed string', new String('25.00')],
  ])('rejects an amount that is %s', (_case, amount) => {
    expect(() => fromUntyped({ amount, currency: 'BRL' })).toThrow(InvalidMoneyError);
  });

  it.each([
    ['lowercase', 'brl'],
    ['two letters', 'BR'],
    ['four letters', 'BRLL'],
    ['a digit', 'BR1'],
    ['whitespace', ' BRL'],
    ['empty', ''],
    ['a number', 986],
    ['null', null],
    ['undefined', undefined],
  ])('rejects a currency that is %s', (_case, currency) => {
    expect(() => fromUntyped({ amount: '25.00', currency })).toThrow(InvalidMoneyError);
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a string', '25.00'],
  ])('rejects props that are %s', (_case, props) => {
    expect(() => fromUntyped(props)).toThrow(InvalidMoneyError);
  });

  it('does not echo the rejected input in the error message', () => {
    const amountError = failureOf(() => brl('424242.4242'));
    const currencyError = failureOf(() => Money.from({ amount: '1.00', currency: 'xq9' }));

    expect(amountError.message).not.toContain('424242');
    expect(currencyError.message).not.toContain('xq9');
  });
});

describe('Money.zero', () => {
  it('creates zero in the given currency', () => {
    const zero = Money.zero('BRL');
    expect(zero.toJSON()).toEqual({ amount: '0.00', currency: 'BRL' });
    expect(zero.isZero()).toBe(true);
    expect(zero.isPositive()).toBe(false);
    expect(zero.isNegative()).toBe(false);
  });

  it('rejects an invalid currency', () => {
    expect(() => Money.zero('real')).toThrow(InvalidMoneyError);
  });
});

describe('Money.max', () => {
  it('is the NUMERIC(19,2) maximum in the given currency, and nothing can be added to it', () => {
    expect(Money.max('USD').toJSON()).toEqual({ amount: MAX, currency: 'USD' });
    expect(Money.max('BRL').equals(brl(MAX))).toBe(true);
    expect(() => Money.max('BRL').add(brl('0.01'))).toThrow(InvalidMoneyError);
  });

  it('rejects an invalid currency', () => {
    expect(() => Money.max('real')).toThrow(InvalidMoneyError);
  });
});

describe('Money arithmetic', () => {
  it('adds without floating-point error (rounding check): 0.10 + 0.20 is exactly 0.30', () => {
    const sum = brl('0.10').add(brl('0.20'));
    expect(sum.toJSON().amount).toBe('0.30');
    expect(sum.equals(brl('0.30'))).toBe(true);
  });

  it('rejects 3 decimal places instead of rounding them (rounding check)', () => {
    expect(() => brl('0.105')).toThrow(InvalidMoneyError);
    expect(() => brl('0.999')).toThrow(InvalidMoneyError);
  });

  it('is exact beyond the 15-17 digits a float can hold', () => {
    expect(brl('12345678901234567.89').add(brl('0.01')).toJSON().amount).toBe(
      '12345678901234567.90',
    );
    expect(brl(MAX).subtract(brl('0.01')).toJSON().amount).toBe('99999999999999999.98');
  });

  it('subtracts down to negative values, which serialize with a minus sign', () => {
    const difference = brl('10.00').subtract(brl('15.00'));
    expect(difference.toJSON()).toEqual({ amount: '-5.00', currency: 'BRL' });
    expect(difference.toString()).toBe('-5.00 BRL');
    expect(difference.isNegative()).toBe(true);
    expect(difference.isPositive()).toBe(false);
  });

  it('negates', () => {
    expect(brl('25.50').negate().toJSON().amount).toBe('-25.50');
    expect(brl('25.50').negate().negate().equals(brl('25.50'))).toBe(true);
    expect(brl(MAX).negate().toJSON().amount).toBe(`-${MAX}`);
  });

  it('never produces a negative zero', () => {
    const zero = Money.zero('BRL');
    const negatedZero = zero.negate();
    const selfDifference = brl('25.50').subtract(brl('25.50'));

    for (const value of [negatedZero, selfDifference, brl('0.00').negate()]) {
      expect(value.toJSON().amount).toBe('0.00');
      expect(value.isNegative()).toBe(false);
      expect(value.isZero()).toBe(true);
      expect(value.equals(zero)).toBe(true);
      expect(value).toEqual(zero);
    }
  });

  it('rejects a result above the NUMERIC(19,2) range instead of rounding it', () => {
    expect(() => brl(MAX).add(brl('0.01'))).toThrow(InvalidMoneyError);
    expect(() => brl(MAX).subtract(brl(MAX).negate())).toThrow(InvalidMoneyError);
  });

  it('rejects a result below the NUMERIC(19,2) range', () => {
    expect(() => brl(MAX).negate().subtract(brl('0.01'))).toThrow(InvalidMoneyError);
  });

  it('keeps results exactly at the range limits', () => {
    expect(brl(MAX).add(Money.zero('BRL')).toJSON().amount).toBe(MAX);
    expect(brl(MAX).negate().add(brl(MAX)).isZero()).toBe(true);
  });
});

describe('Money immutability', () => {
  it('returns new instances and leaves the operands unchanged', () => {
    const a = brl('10.00');
    const b = brl('2.50');

    const results = [a.add(b), a.subtract(b), a.negate()];

    for (const result of results) {
      expect(result).not.toBe(a);
      expect(result).not.toBe(b);
    }
    expect(a.toJSON()).toEqual({ amount: '10.00', currency: 'BRL' });
    expect(b.toJSON()).toEqual({ amount: '2.50', currency: 'BRL' });
  });

  it('is frozen at runtime', () => {
    const money = brl('10.00');
    expect(Object.isFrozen(money)).toBe(true);
    expect(() => {
      (money as { currency: string }).currency = 'USD';
    }).toThrow(TypeError);
    expect(money.currency).toBe('BRL');
  });
});

describe('Money comparison', () => {
  it('classifies zero, positive and negative values', () => {
    expect(brl('0.01').isPositive()).toBe(true);
    expect(brl('0.01').isZero()).toBe(false);
    expect(brl('0.01').negate().isNegative()).toBe(true);
    expect(brl('0.00').isZero()).toBe(true);
  });

  it('compares values of the same currency', () => {
    expect(brl('9.99').isLessThan(brl('10.00'))).toBe(true);
    expect(brl('10.00').isLessThan(brl('9.99'))).toBe(false);
    expect(brl('10.00').isLessThan(brl('10.00'))).toBe(false);
    expect(brl('10.00').negate().isLessThan(Money.zero('BRL'))).toBe(true);
  });

  it('compares by value, not by instance', () => {
    expect(brl('25.00').equals(brl('25.00'))).toBe(true);
    expect(brl('25.50').equals(brl('25.00').add(brl('0.50')))).toBe(true);
    expect(brl('25.00').equals(brl('25.01'))).toBe(false);
  });

  it('never considers different currencies equal', () => {
    expect(brl('25.00').equals(usd('25.00'))).toBe(false);
  });
});

describe('Money currency conflicts', () => {
  it.each([
    ['add', (a: Money, b: Money) => a.add(b)],
    ['subtract', (a: Money, b: Money) => a.subtract(b)],
    ['isLessThan', (a: Money, b: Money) => a.isLessThan(b)],
  ])('%s across currencies throws CurrencyMismatchError', (_name, operation) => {
    const error = failureOf(() => operation(brl('1.00'), usd('1.00')));

    expect(error).toBeInstanceOf(CurrencyMismatchError);
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toMatchObject({ name: 'CurrencyMismatchError', code: 'CURRENCY_MISMATCH' });
  });
});

describe('Money serialization', () => {
  it('serializes to the contract format through JSON.stringify', () => {
    expect(JSON.stringify(brl('25.00'))).toBe('{"amount":"25.00","currency":"BRL"}');
    expect(JSON.stringify({ money: brl('0.50') })).toBe(
      '{"money":{"amount":"0.50","currency":"BRL"}}',
    );
  });

  it('round-trips through toJSON and from', () => {
    const original = brl('1234.56');
    expect(Money.from(original.toJSON()).equals(original)).toBe(true);
  });

  it('renders amount and currency in toString', () => {
    expect(brl('25.00').toString()).toBe('25.00 BRL');
    expect(`${usd('0.10')}`).toBe('0.10 USD');
  });

  it('reports invalid input as a DomainError with a stable code', () => {
    const error = failureOf(() => brl('abc'));

    expect(error).toBeInstanceOf(InvalidMoneyError);
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toMatchObject({ name: 'InvalidMoneyError', code: 'INVALID_MONEY' });
  });
});
