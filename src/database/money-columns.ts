import { Money } from '../shared/money.ts';

/**
 * Rebuilds Money from a `numeric(19,2)` column (read as a decimal string) and its currency column.
 * Anything that is not a valid stored amount fails loudly with InvalidMoneyError.
 */
export function moneyFromColumns(amount: string, currency: string): Money {
  return Money.from({ amount, currency });
}

/** The value written to a `numeric(19,2)` column: always a decimal string with 2 places. */
export function amountColumn(money: Money): string {
  return money.toJSON().amount;
}
