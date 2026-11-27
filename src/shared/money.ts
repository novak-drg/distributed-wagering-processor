import { Decimal } from 'decimal.js';
import { CurrencyMismatchError, InvalidMoneyError } from './errors.ts';

/** Contract shape of a monetary value: `{ "amount": "25.00", "currency": "BRL" }`. */
export interface MoneyProps {
  amount: string;
  currency: string;
}

// An isolated Decimal constructor, so a global Decimal.set() elsewhere cannot change money
// arithmetic. Precision 40 is far above the 20 significant digits that the sum of two
// NUMERIC(19,2) values can need, so add/subtract never round. The exponent limits keep
// Decimal#toString() out of exponential notation; toFixed() already never uses it.
const MoneyDecimal = Decimal.clone({
  defaults: true,
  precision: 40,
  toExpNeg: -9e15,
  toExpPos: 9e15,
});

const SCALE = 2;
const AMOUNT_PATTERN = /^(0|[1-9]\d{0,16})\.\d{2}$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
// Largest magnitude that fits PostgreSQL NUMERIC(19,2).
const MAX_ABS_VALUE = new MoneyDecimal('99999999999999999.99');
const ZERO = new MoneyDecimal('0');

export class Money {
  private constructor(
    private readonly value: Decimal,
    public readonly currency: string,
  ) {
    Object.freeze(this);
  }

  /**
   * Parses a contract value. The amount must be a non-negative decimal string with exactly
   * 2 decimal places ("25.00"): the scale is fixed on input as well as on output.
   */
  static from(props: MoneyProps): Money {
    const input: unknown = props;
    if (typeof input !== 'object' || input === null) {
      throw new InvalidMoneyError('money must be an object with amount and currency');
    }
    const { amount, currency } = input as Record<string, unknown>;
    if (typeof amount !== 'string' || !AMOUNT_PATTERN.test(amount)) {
      throw new InvalidMoneyError(
        'amount must be an unsigned decimal string with up to 17 integer digits and exactly 2 decimal places',
      );
    }
    return Money.of(new MoneyDecimal(amount), parseCurrency(currency));
  }

  static zero(currency: string): Money {
    return Money.of(ZERO, parseCurrency(currency));
  }

  /** The largest amount a Money holds, the limit of NUMERIC(19,2): 99999999999999999.99. */
  static max(currency: string): Money {
    return Money.of(MAX_ABS_VALUE, parseCurrency(currency));
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return Money.of(this.value.plus(other.value), this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return Money.of(this.value.minus(other.value), this.currency);
  }

  negate(): Money {
    return Money.of(this.value.negated(), this.currency);
  }

  isZero(): boolean {
    return this.value.isZero();
  }

  // Comparisons instead of Decimal#isPositive/isNegative, which only read the sign bit and
  // therefore report zero as positive.
  isPositive(): boolean {
    return this.value.gt(ZERO);
  }

  isNegative(): boolean {
    return this.value.lt(ZERO);
  }

  isLessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.value.lt(other.value);
  }

  /** Value equality: same currency and same amount. Different currencies are simply not equal. */
  equals(other: Money): boolean {
    return this.currency === other.currency && this.value.eq(other.value);
  }

  toJSON(): MoneyProps {
    return { amount: this.value.toFixed(SCALE), currency: this.currency };
  }

  toString(): string {
    return `${this.value.toFixed(SCALE)} ${this.currency}`;
  }

  // Every instance is built here, so these checks hold for all Money values: the scale guard
  // means toFixed(2) never rounds, and the range guard means the value always fits the column.
  private static of(value: Decimal, currency: string): Money {
    if (value.decimalPlaces() > SCALE) {
      throw new InvalidMoneyError('amount must have at most 2 decimal places');
    }
    if (value.abs().gt(MAX_ABS_VALUE)) {
      throw new InvalidMoneyError('amount is outside the supported range of NUMERIC(19,2)');
    }
    // decimal.js keeps a signed zero; collapse it so zero is never negative.
    return new Money(value.isZero() ? ZERO : value, currency);
  }

  private assertSameCurrency(other: Money): void {
    if (this.currency !== other.currency) {
      throw new CurrencyMismatchError('operation between different currencies');
    }
  }
}

function parseCurrency(currency: unknown): string {
  if (typeof currency !== 'string' || !CURRENCY_PATTERN.test(currency)) {
    throw new InvalidMoneyError('currency must be a 3-letter uppercase ISO-4217 code');
  }
  return currency;
}
