import { describe, expect, it } from 'bun:test';
import {
  CurrencyMismatchError,
  DomainError,
  InvalidLedgerEntryError,
} from '../../shared/errors.ts';
import { Money } from '../../shared/money.ts';
import { LedgerDirection } from './ledger-direction.ts';
import { type CreateLedgerEntryProps, WalletLedgerEntry } from './wallet-ledger-entry.ts';

const MAX = '99999999999999999.99';
const createdAt = new Date('2026-11-26T12:00:00.000Z');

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

// A valid CREDIT of 25.00 on a balance of 100.00.
function creditProps(overrides: Partial<CreateLedgerEntryProps> = {}): CreateLedgerEntryProps {
  return {
    id: 'entry-1',
    walletId: 'wallet-1',
    transactionId: 'transaction-1',
    direction: LedgerDirection.Credit,
    money: brl('25.00'),
    balanceBefore: brl('100.00'),
    balanceAfter: brl('125.00'),
    walletVersion: 2,
    createdAt,
    ...overrides,
  };
}

// A valid DEBIT of 25.00 on a balance of 100.00.
function debitProps(overrides: Partial<CreateLedgerEntryProps> = {}): CreateLedgerEntryProps {
  return creditProps({
    direction: LedgerDirection.Debit,
    balanceAfter: brl('75.00'),
    ...overrides,
  });
}

describe('WalletLedgerEntry construction', () => {
  it('is built only through its factories: the private constructor is checked by the compiler, not at run time', () => {
    // Never called: `bun run typecheck` fails when the constructor stops being private.
    const construct = () =>
      // @ts-expect-error the constructor is private, so only create and rehydrate build one
      new WalletLedgerEntry(creditProps());
    void construct;
  });
});

describe('WalletLedgerEntry.create: valid arithmetic', () => {
  it('creates a CREDIT entry where balanceBefore + money = balanceAfter', () => {
    const entry = WalletLedgerEntry.create(creditProps());

    expect(entry.isBalanced()).toBe(true);
    expect(entry.id).toBe('entry-1');
    expect(entry.walletId).toBe('wallet-1');
    expect(entry.transactionId).toBe('transaction-1');
    expect(entry.direction).toBe(LedgerDirection.Credit);
    expect(entry.money.toJSON()).toEqual({ amount: '25.00', currency: 'BRL' });
    expect(entry.balanceBefore.toJSON()).toEqual({ amount: '100.00', currency: 'BRL' });
    expect(entry.balanceAfter.toJSON()).toEqual({ amount: '125.00', currency: 'BRL' });
    expect(entry.walletVersion).toBe(2);
    expect(entry.createdAt).toEqual(createdAt);
  });

  it('creates a DEBIT entry where balanceBefore - money = balanceAfter', () => {
    const entry = WalletLedgerEntry.create(debitProps());

    expect(entry.isBalanced()).toBe(true);
    expect(entry.direction).toBe(LedgerDirection.Debit);
    expect(entry.balanceAfter.toJSON()).toEqual({ amount: '75.00', currency: 'BRL' });
  });

  it('accepts a DEBIT that takes the balance to exactly zero', () => {
    const entry = WalletLedgerEntry.create(
      debitProps({ money: brl('100.00'), balanceAfter: brl('0.00') }),
    );

    expect(entry.balanceAfter.isZero()).toBe(true);
  });

  it('accepts an opening CREDIT from a zero balance at walletVersion 1', () => {
    const entry = WalletLedgerEntry.create(
      creditProps({
        money: brl('1000.00'),
        balanceBefore: Money.zero('BRL'),
        balanceAfter: brl('1000.00'),
        walletVersion: 1,
      }),
    );

    expect(entry.isBalanced()).toBe(true);
    expect(entry.walletVersion).toBe(1);
  });

  it('accepts a CREDIT that reaches the top of the Money range', () => {
    const entry = WalletLedgerEntry.create(
      creditProps({
        money: brl('0.01'),
        balanceBefore: brl('99999999999999999.98'),
        balanceAfter: brl(MAX),
      }),
    );

    expect(entry.balanceAfter.toJSON().amount).toBe(MAX);
  });

  it('accepts any currency as long as all three values share it', () => {
    const entry = WalletLedgerEntry.create(
      creditProps({ money: usd('1.00'), balanceBefore: usd('1.00'), balanceAfter: usd('2.00') }),
    );

    expect(entry.money.currency).toBe('USD');
  });
});

describe('WalletLedgerEntry.create: invalid entries throw InvalidLedgerEntryError', () => {
  it.each([
    ['an empty id', { id: '' }],
    ['a whitespace id', { id: '   ' }],
    ['an empty walletId', { walletId: '' }],
    ['a whitespace walletId', { walletId: ' ' }],
    ['an empty transactionId', { transactionId: '' }],
    ['a whitespace transactionId', { transactionId: '\t' }],
  ])('rejects %s', (_case, overrides) => {
    expect(() => WalletLedgerEntry.create(creditProps(overrides))).toThrow(InvalidLedgerEntryError);
  });

  it.each([
    ['zero', { money: brl('0.00'), balanceAfter: brl('100.00') }],
    ['negative', { money: brl('25.00').negate(), balanceAfter: brl('75.00') }],
  ])('rejects %s money: the amount must be strictly positive', (_case, overrides) => {
    expect(() => WalletLedgerEntry.create(creditProps(overrides))).toThrow(InvalidLedgerEntryError);
  });

  it.each([
    ['money', { money: usd('25.00') }],
    ['balanceBefore', { balanceBefore: usd('100.00') }],
    ['balanceAfter', { balanceAfter: usd('125.00') }],
  ])(
    'rejects a currency conflict on %s without leaking CurrencyMismatchError',
    (_case, overrides) => {
      const error = failureOf(() => WalletLedgerEntry.create(creditProps(overrides)));

      expect(error).toBeInstanceOf(InvalidLedgerEntryError);
      expect(error).not.toBeInstanceOf(CurrencyMismatchError);
    },
  );

  it('rejects a negative balanceBefore even when the arithmetic balances', () => {
    // -10.00 + 25.00 = 15.00
    const props = creditProps({ balanceBefore: brl('10.00').negate(), balanceAfter: brl('15.00') });

    expect(() => WalletLedgerEntry.create(props)).toThrow(InvalidLedgerEntryError);
  });

  it('rejects a negative balanceAfter even when the arithmetic balances', () => {
    // 10.00 - 25.00 = -15.00
    const props = debitProps({ balanceBefore: brl('10.00'), balanceAfter: brl('15.00').negate() });

    expect(() => WalletLedgerEntry.create(props)).toThrow(InvalidLedgerEntryError);
  });

  it.each([
    ['a CREDIT one cent short', creditProps({ balanceAfter: brl('124.99') })],
    ['a CREDIT one cent over', creditProps({ balanceAfter: brl('125.01') })],
    ['a DEBIT one cent off', debitProps({ balanceAfter: brl('75.01') })],
    ['a CREDIT carrying debit arithmetic', creditProps({ balanceAfter: brl('75.00') })],
    ['a DEBIT carrying credit arithmetic', debitProps({ balanceAfter: brl('125.00') })],
    ['an unchanged balance', creditProps({ balanceAfter: brl('100.00') })],
  ])('rejects unbalanced arithmetic: %s', (_case, props) => {
    expect(() => WalletLedgerEntry.create(props)).toThrow(InvalidLedgerEntryError);
  });

  it('rejects a CREDIT whose balanceBefore + money would overflow Money as unbalanced', () => {
    const props = creditProps({
      balanceBefore: brl(MAX),
      money: brl('0.01'),
      balanceAfter: brl(MAX),
    });

    expect(() => WalletLedgerEntry.create(props)).toThrow(InvalidLedgerEntryError);
  });

  it('rejects an unknown direction', () => {
    const props = creditProps({ direction: 'TRANSFER' as LedgerDirection });

    expect(() => WalletLedgerEntry.create(props)).toThrow(InvalidLedgerEntryError);
  });

  it.each([
    ['0', 0],
    ['-1', -1],
    ['a fraction', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['an unsafe integer', Number.MAX_SAFE_INTEGER + 1],
  ])('rejects walletVersion %s: it must be an integer of at least 1', (_case, walletVersion) => {
    expect(() => WalletLedgerEntry.create(creditProps({ walletVersion }))).toThrow(
      InvalidLedgerEntryError,
    );
  });

  it('reports violations as a DomainError with a stable code', () => {
    const error = failureOf(() => WalletLedgerEntry.create(creditProps({ id: '' })));

    expect(error).toBeInstanceOf(DomainError);
    expect(error).toMatchObject({ name: 'InvalidLedgerEntryError', code: 'INVALID_LEDGER_ENTRY' });
  });
});

describe('WalletLedgerEntry immutability', () => {
  it('is frozen: assigning a field throws and changes nothing', () => {
    const entry = WalletLedgerEntry.create(creditProps());

    expect(Object.isFrozen(entry)).toBe(true);
    expect(() => {
      (entry as { balanceAfter: Money }).balanceAfter = brl('1000000.00');
    }).toThrow(TypeError);
    expect(() => {
      (entry as { walletVersion: number }).walletVersion = 99;
    }).toThrow(TypeError);
    expect(entry.balanceAfter.toJSON().amount).toBe('125.00');
    expect(entry.walletVersion).toBe(2);
  });

  it('does not change when the props object it was created from is mutated', () => {
    const props = creditProps();
    const entry = WalletLedgerEntry.create(props);

    props.balanceAfter = brl('0.00');

    expect(entry.balanceAfter.toJSON().amount).toBe('125.00');
  });
});

describe('WalletLedgerEntry.rehydrate', () => {
  it('restores the persisted fields as they are', () => {
    const entry = WalletLedgerEntry.rehydrate(debitProps({ walletVersion: 42 }));

    expect(entry.direction).toBe(LedgerDirection.Debit);
    expect(entry.balanceBefore.toJSON().amount).toBe('100.00');
    expect(entry.balanceAfter.toJSON().amount).toBe('75.00');
    expect(entry.walletVersion).toBe(42);
    expect(entry.isBalanced()).toBe(true);
    expect(Object.isFrozen(entry)).toBe(true);
  });

  it('does not validate the persisted state', () => {
    const state = creditProps({ id: '', balanceAfter: brl('1.00'), walletVersion: 0 });

    const entry = WalletLedgerEntry.rehydrate(state);

    expect(entry.id).toBe('');
    expect(entry.walletVersion).toBe(0);
    expect(entry.isBalanced()).toBe(false);
  });

  it('reports mixed currencies as unbalanced instead of throwing', () => {
    const entry = WalletLedgerEntry.rehydrate(creditProps({ balanceAfter: usd('125.00') }));

    expect(entry.isBalanced()).toBe(false);
  });
});

describe('WalletLedgerEntry dates', () => {
  it.each([
    ['create', WalletLedgerEntry.create],
    ['rehydrate', WalletLedgerEntry.rehydrate],
  ])('%s keeps its own copy of the date passed in', (_name, build) => {
    const date = new Date(createdAt);
    const entry = build(creditProps({ createdAt: date }));

    date.setTime(0);

    expect(entry.createdAt).toEqual(createdAt);
  });

  it('returns a copy of createdAt, so changing it does not change the entry', () => {
    const entry = WalletLedgerEntry.create(creditProps());

    entry.createdAt.setTime(0);

    expect(entry.createdAt).toEqual(createdAt);
    expect(entry.createdAt).not.toBe(entry.createdAt);
  });
});
