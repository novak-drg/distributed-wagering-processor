import { describe, expect, it } from 'bun:test';
import { CurrencyMismatchError, DomainError, InvalidMoneyError } from './errors.ts';
import { Money, type MoneyProps } from './money.ts';
import { MoneySum } from './money-sum.ts';

const MAX = '99999999999999999.99';

function brl(amount: string): MoneySum {
  return MoneySum.from({ amount, currency: 'BRL' });
}

function usd(amount: string): MoneySum {
  return MoneySum.from({ amount, currency: 'USD' });
}

const amountOf = (sum: MoneySum): string => sum.toJSON().amount;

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

// Simulates untyped input (a database row) reaching the factory.
function fromUntyped(input: unknown): MoneySum {
  return MoneySum.from(input as MoneyProps);
}

describe('MoneySum construction', () => {
  it('is built only through its factories: the private constructor is checked by the compiler, not at run time', () => {
    // Never called: `bun run typecheck` fails when the constructor stops being private.
    const construct = () =>
      // @ts-expect-error the constructor is private, so only from, zero and fromMoney build one
      new MoneySum(1n, 'BRL');
    void construct;
  });
});

describe('MoneySum.from', () => {
  it.each([
    ['zero', '0.00'],
    ['one cent', '0.01'],
    ['a negative cent', '-0.01'],
    ['a plain amount', '25.00'],
    ['the Money maximum', MAX],
    ['the negative Money maximum', `-${MAX}`],
    ['a sum above the Money maximum', '100000000000000024.99'],
    ['the largest numeric(38,2) value', `${'9'.repeat(36)}.99`],
    ['a negative sum above the Money maximum', '-199999999999999999.98'],
  ])('keeps %s exactly, as decimal text with 2 places', (_case, amount) => {
    expect(brl(amount).toJSON()).toEqual({ amount, currency: 'BRL' });
  });

  it.each([
    ['empty string', ''],
    ['only whitespace', ' '],
    ['leading whitespace', ' 25.00'],
    ['trailing whitespace', '25.00 '],
    ['trailing newline', '25.00\n'],
    ['no decimal places', '25'],
    ['1 decimal place', '25.5'],
    ['3 decimal places', '25.500'],
    ['a decimal point without a fraction', '25.'],
    ['a fraction without an integer part', '.50'],
    ['a minus sign without an integer part', '-.50'],
    ['a lone minus sign', '-'],
    ['two minus signs', '--1.00'],
    ['plus sign', '+25.00'],
    ['negative zero', '-0.00'],
    ['scientific notation', '1e3'],
    ['uppercase scientific notation', '2.5E1'],
    ['scientific notation with 2 places', '1.00e5'],
    ['NaN', 'NaN'],
    ['Infinity', 'Infinity'],
    ['negative Infinity', '-Infinity'],
    ['two zeros', '00.00'],
    ['a leading zero before digits', '007.00'],
    ['a negative leading zero', '-07.00'],
    ['thousands separator', '1,000.00'],
    ['comma as decimal separator', '25,00'],
    ['two decimal points', '25.0.0'],
    ['hexadecimal', '0x10'],
    ['non-ASCII digits', '٢٥.٠٠'],
    ['letters', 'abc'],
  ])('rejects %s', (_case, amount) => {
    expect(() => brl(amount)).toThrow(InvalidMoneyError);
  });

  it.each([
    ['a number', 25],
    ['a bigint', 2500n],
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
    ['a digit', 'BR1'],
    ['empty', ''],
    ['a number', 986],
    ['null', null],
    ['undefined', undefined],
  ])('rejects a currency that is %s, as Money does', (_case, currency) => {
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
    const currencyError = failureOf(() => MoneySum.from({ amount: '1.00', currency: 'xq9' }));

    expect(amountError.message).not.toContain('424242');
    expect(currencyError.message).not.toContain('xq9');
  });

  it('reports invalid input as a DomainError with a stable code', () => {
    expect(failureOf(() => brl('abc'))).toMatchObject({
      name: 'InvalidMoneyError',
      code: 'INVALID_MONEY',
    });
    expect(failureOf(() => brl('abc'))).toBeInstanceOf(DomainError);
  });
});

describe('MoneySum.zero', () => {
  it('creates zero in the given currency', () => {
    const zero = MoneySum.zero('BRL');
    expect(zero.toJSON()).toEqual({ amount: '0.00', currency: 'BRL' });
    expect(zero.isZero()).toBe(true);
    expect(zero.equals(brl('0.00'))).toBe(true);
  });

  it('rejects an invalid currency', () => {
    expect(() => MoneySum.zero('real')).toThrow(InvalidMoneyError);
  });
});

describe('MoneySum.fromMoney', () => {
  it('keeps the amount and currency of a Money', () => {
    const money = Money.from({ amount: '25.50', currency: 'USD' });
    expect(MoneySum.fromMoney(money).toJSON()).toEqual({ amount: '25.50', currency: 'USD' });
    expect(MoneySum.fromMoney(Money.max('BRL')).toJSON().amount).toBe(MAX);
    expect(MoneySum.fromMoney(Money.zero('BRL')).isZero()).toBe(true);
  });

  it('keeps the sign of a negative Money', () => {
    const negative = Money.zero('BRL').subtract(Money.from({ amount: '5.00', currency: 'BRL' }));
    expect(amountOf(MoneySum.fromMoney(negative))).toBe('-5.00');
  });

  it('goes past the Money maximum where Money itself refuses', () => {
    const max = Money.max('BRL');
    const cent = Money.from({ amount: '0.01', currency: 'BRL' });

    expect(() => max.add(cent)).toThrow(InvalidMoneyError);
    expect(amountOf(MoneySum.fromMoney(max).add(MoneySum.fromMoney(cent)))).toBe(
      '100000000000000000.00',
    );
  });
});

describe('MoneySum arithmetic', () => {
  it('adds without floating-point error: 0.10 + 0.20 is exactly 0.30', () => {
    expect(amountOf(brl('0.10').add(brl('0.20')))).toBe('0.30');
  });

  it('adds past the Money maximum exactly', () => {
    expect(amountOf(brl(MAX).add(brl('25.00')))).toBe('100000000000000024.99');
    expect(amountOf(brl(MAX).add(brl(MAX)))).toBe('199999999999999999.98');
    expect(amountOf(brl(MAX).add(brl(MAX)).add(brl(MAX)).add(brl('25.00')))).toBe(
      '300000000000000024.97',
    );
  });

  it('is exact where a float of the cents would round: 2^53 + 1 cents', () => {
    // 9007199254740993 cents, which a number holds as 9007199254740992.
    expect(amountOf(brl('90071992547409.92').add(brl('0.01')))).toBe('90071992547409.93');
  });

  it('keeps every cent of 1,000 times the Money maximum plus 0.01', () => {
    let sum = MoneySum.zero('BRL');
    for (let index = 0; index < 1_000; index += 1) {
      sum = sum.add(brl(MAX));
    }
    sum = sum.add(brl('0.01'));

    expect(sum.toJSON()).toEqual({ amount: '99999999999999999990.01', currency: 'BRL' });
    expect(amountOf(sum.subtract(brl('0.01')).subtract(brl('99999999999999999990.00')))).toBe(
      '0.00',
    );
  });

  it('subtracts down to negative values beyond the Money range', () => {
    const negative = MoneySum.zero('BRL').subtract(brl(MAX)).subtract(brl(MAX));

    expect(negative.toJSON()).toEqual({ amount: '-199999999999999999.98', currency: 'BRL' });
    expect(negative.toString()).toBe('-199999999999999999.98 BRL');
    expect(amountOf(brl(MAX).subtract(negative))).toBe('299999999999999999.97');
  });

  it('subtracts across zero by single cents', () => {
    expect(amountOf(brl('0.01').subtract(brl('0.02')))).toBe('-0.01');
    expect(amountOf(brl('-0.01').subtract(brl('0.01')))).toBe('-0.02');
    expect(amountOf(brl('-0.01').add(brl('1.00')))).toBe('0.99');
  });

  it('never produces a negative zero', () => {
    const zero = MoneySum.zero('BRL');
    for (const value of [
      brl('25.50').subtract(brl('25.50')),
      brl('-0.01').add(brl('0.01')),
      zero.subtract(zero),
      brl(MAX).add(brl(MAX)).subtract(brl('199999999999999999.98')),
    ]) {
      expect(amountOf(value)).toBe('0.00');
      expect(value.isZero()).toBe(true);
      expect(value.equals(zero)).toBe(true);
      expect(value).toEqual(zero);
    }
  });
});

describe('MoneySum comparison', () => {
  it('compares by value, not by instance', () => {
    expect(brl('25.00').equals(brl('25.00'))).toBe(true);
    expect(brl('25.50').equals(brl('25.00').add(brl('0.50')))).toBe(true);
    expect(brl('25.00').equals(brl('25.01'))).toBe(false);
    expect(brl('-25.00').equals(brl('25.00'))).toBe(false);
    expect(brl(MAX).add(brl('0.01')).equals(brl('100000000000000000.00'))).toBe(true);
  });

  it('never considers different currencies equal', () => {
    expect(brl('25.00').equals(usd('25.00'))).toBe(false);
    expect(MoneySum.zero('BRL').equals(MoneySum.zero('USD'))).toBe(false);
  });

  it('tells zero apart from a cent on either side', () => {
    expect(brl('0.00').isZero()).toBe(true);
    expect(brl('0.01').isZero()).toBe(false);
    expect(brl('-0.01').isZero()).toBe(false);
  });
});

describe('MoneySum currency conflicts', () => {
  it.each([
    ['add', (a: MoneySum, b: MoneySum) => a.add(b)],
    ['subtract', (a: MoneySum, b: MoneySum) => a.subtract(b)],
  ])('%s across currencies throws CurrencyMismatchError', (_name, operation) => {
    const error = failureOf(() => operation(brl('1.00'), usd('1.00')));

    expect(error).toBeInstanceOf(CurrencyMismatchError);
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toMatchObject({ name: 'CurrencyMismatchError', code: 'CURRENCY_MISMATCH' });
  });
});

describe('MoneySum immutability', () => {
  it('returns new instances and leaves the operands unchanged', () => {
    const a = brl('10.00');
    const b = brl('2.50');

    for (const result of [a.add(b), a.subtract(b)]) {
      expect(result).not.toBe(a);
      expect(result).not.toBe(b);
    }
    expect(a.toJSON()).toEqual({ amount: '10.00', currency: 'BRL' });
    expect(b.toJSON()).toEqual({ amount: '2.50', currency: 'BRL' });
  });

  it('is frozen at runtime', () => {
    const sum = brl('10.00');
    expect(Object.isFrozen(sum)).toBe(true);
    expect(() => {
      (sum as { currency: string }).currency = 'USD';
    }).toThrow(TypeError);
    expect(sum.currency).toBe('BRL');
  });
});

describe('MoneySum serialization', () => {
  it('serializes to the Money contract format, always with 2 places', () => {
    expect(JSON.stringify(brl('25.00'))).toBe('{"amount":"25.00","currency":"BRL"}');
    expect(JSON.stringify({ total: brl('-0.50') })).toBe(
      '{"total":{"amount":"-0.50","currency":"BRL"}}',
    );
    expect(brl('7.05').toJSON().amount).toBe('7.05');
    expect(brl('100.00').toJSON().amount).toBe('100.00');
  });

  it('round-trips through toJSON and from', () => {
    const original = brl(MAX).add(brl(MAX)).add(brl('0.03'));
    expect(MoneySum.from(original.toJSON()).equals(original)).toBe(true);
  });

  it('renders amount and currency in toString', () => {
    expect(brl('25.00').toString()).toBe('25.00 BRL');
    expect(`${usd('-0.10')}`).toBe('-0.10 USD');
  });
});
