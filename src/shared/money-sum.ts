import { CurrencyMismatchError, InvalidMoneyError } from './errors.ts';
import { Money, type MoneyProps } from './money.ts';

// A signed decimal with exactly 2 places and no magnitude limit: the text PostgreSQL gives for
// numeric(38,2), or a negative difference of two sums. "-0.00" is not a canonical form.
const AMOUNT_PATTERN = /^-?(0|[1-9]\d*)\.\d{2}$/;
const CENTS_PER_UNIT = 100n;

/**
 * The exact sum of amounts of one currency, such as the totals of a ledger. A Money holds one
 * balance and stops at NUMERIC(19,2); a sum of many entries may pass that limit, so it is held as
 * a whole number of cents in a bigint: every add and subtract is integer arithmetic and never
 * rounds. Never written to a money column; read from sums and compared or printed.
 */
export class MoneySum {
  private constructor(
    private readonly cents: bigint,
    public readonly currency: string,
  ) {
    Object.freeze(this);
  }

  /**
   * Parses a sum: a decimal string with an optional minus sign and exactly 2 decimal places
   * ("100000000000000024.99", "-0.01"), and a currency that Money accepts.
   */
  static from(props: MoneyProps): MoneySum {
    const input: unknown = props;
    if (typeof input !== 'object' || input === null) {
      throw new InvalidMoneyError('a sum must be an object with amount and currency');
    }
    const { amount, currency } = input as Record<string, unknown>;
    return new MoneySum(parseCents(amount), parseCurrency(currency));
  }

  static zero(currency: string): MoneySum {
    return new MoneySum(0n, parseCurrency(currency));
  }

  static fromMoney(money: Money): MoneySum {
    return MoneySum.from(money.toJSON());
  }

  add(other: MoneySum): MoneySum {
    this.assertSameCurrency(other);
    return new MoneySum(this.cents + other.cents, this.currency);
  }

  subtract(other: MoneySum): MoneySum {
    this.assertSameCurrency(other);
    return new MoneySum(this.cents - other.cents, this.currency);
  }

  isZero(): boolean {
    return this.cents === 0n;
  }

  /** Value equality: same currency and same amount. Different currencies are simply not equal. */
  equals(other: MoneySum): boolean {
    return this.currency === other.currency && this.cents === other.cents;
  }

  /** The contract shape of Money: `{ "amount": "-25.00", "currency": "BRL" }`. */
  toJSON(): MoneyProps {
    return { amount: formatCents(this.cents), currency: this.currency };
  }

  toString(): string {
    return `${formatCents(this.cents)} ${this.currency}`;
  }

  private assertSameCurrency(other: MoneySum): void {
    if (this.currency !== other.currency) {
      throw new CurrencyMismatchError('operation between different currencies');
    }
  }
}

function parseCents(amount: unknown): bigint {
  if (typeof amount !== 'string' || !AMOUNT_PATTERN.test(amount)) {
    throw new InvalidMoneyError(
      'a sum must be a decimal string with an optional minus sign and exactly 2 decimal places',
    );
  }
  const negative = amount.startsWith('-');
  const cents = BigInt((negative ? amount.slice(1) : amount).replace('.', ''));
  if (negative && cents === 0n) {
    throw new InvalidMoneyError('a zero sum has no sign');
  }
  return negative ? -cents : cents;
}

// The currency rule is the one of Money, so a sum and a balance accept the same currencies.
function parseCurrency(currency: unknown): string {
  return Money.zero(currency as string).currency;
}

function formatCents(cents: bigint): string {
  const magnitude = cents < 0n ? -cents : cents;
  const units = magnitude / CENTS_PER_UNIT;
  const fraction = (magnitude % CENTS_PER_UNIT).toString().padStart(2, '0');
  return `${cents < 0n ? '-' : ''}${units}.${fraction}`;
}
