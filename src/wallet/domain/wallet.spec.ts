import { describe, expect, it } from 'bun:test';
import {
  BalanceLimitExceededError,
  CurrencyMismatchError,
  InsufficientFundsError,
  InvalidLedgerEntryError,
  InvalidWalletError,
} from '../../shared/errors.ts';
import { Money } from '../../shared/money.ts';
import { LedgerDirection } from './ledger-direction.ts';
import { type OpenWalletProps, Wallet, type WalletMovementProps } from './wallet.ts';
import type { WalletLedgerEntry } from './wallet-ledger-entry.ts';

const MAX = '99999999999999999.99';
const openedAt = new Date('2026-11-26T10:00:00.000Z');

function brl(amount: string): Money {
  return Money.from({ amount, currency: 'BRL' });
}

function usd(amount: string): Money {
  return Money.from({ amount, currency: 'USD' });
}

function openProps(
  initialBalance: Money,
  overrides: Partial<OpenWalletProps> = {},
): OpenWalletProps {
  return {
    id: 'wallet-1',
    playerId: 'player-1',
    initialBalance,
    at: openedAt,
    openingTransactionId: 'opening-transaction',
    openingEntryId: 'opening-entry',
    ...overrides,
  };
}

function openWallet(initialBalance = brl('100.00')): Wallet {
  return Wallet.open(openProps(initialBalance)).wallet;
}

// Each step gets its own ids and a later timestamp.
function movement(money: Money, step = 1): WalletMovementProps {
  return {
    money,
    transactionId: `transaction-${step}`,
    entryId: `entry-${step}`,
    at: new Date(openedAt.getTime() + step * 60_000),
  };
}

function snapshot(wallet: Wallet) {
  return {
    balance: wallet.balance.toJSON(),
    version: wallet.version,
    updatedAt: wallet.updatedAt.toISOString(),
  };
}

describe('Wallet construction', () => {
  it('is built only through its factories: the private constructor is checked by the compiler, not at run time', () => {
    // Never called: `bun run typecheck` fails when the constructor stops being private.
    const construct = () =>
      // @ts-expect-error the constructor is private, so only open and rehydrate build one
      new Wallet('wallet-1', 'player-1', 'BRL', brl('1.00'), 0, openedAt, openedAt);
    void construct;
  });
});

describe('Wallet.open', () => {
  it('opens with a zero balance at version 1 and returns no ledger entry', () => {
    const { wallet, openingEntry } = Wallet.open({
      id: 'wallet-1',
      playerId: 'player-1',
      initialBalance: Money.zero('BRL'),
      at: openedAt,
    });

    expect(openingEntry).toBeUndefined();
    expect(wallet.id).toBe('wallet-1');
    expect(wallet.playerId).toBe('player-1');
    expect(wallet.currency).toBe('BRL');
    expect(wallet.balance.toJSON()).toEqual({ amount: '0.00', currency: 'BRL' });
    expect(wallet.version).toBe(1);
    expect(wallet.createdAt).toEqual(openedAt);
    expect(wallet.updatedAt).toEqual(openedAt);
  });

  it('returns no ledger entry for a zero balance even when opening ids are given', () => {
    expect(Wallet.open(openProps(Money.zero('BRL'))).openingEntry).toBeUndefined();
  });

  it('opens with a positive balance and returns the OPENING credit without bumping the version (section 9)', () => {
    const { wallet, openingEntry } = Wallet.open(openProps(brl('1000.00')));

    expect(wallet.balance.toJSON()).toEqual({ amount: '1000.00', currency: 'BRL' });
    expect(wallet.version).toBe(1);
    expect(openingEntry).toBeDefined();
    expect(openingEntry?.id).toBe('opening-entry');
    expect(openingEntry?.walletId).toBe('wallet-1');
    expect(openingEntry?.transactionId).toBe('opening-transaction');
    expect(openingEntry?.direction).toBe(LedgerDirection.Credit);
    expect(openingEntry?.money.toJSON()).toEqual({ amount: '1000.00', currency: 'BRL' });
    expect(openingEntry?.balanceBefore.toJSON()).toEqual({ amount: '0.00', currency: 'BRL' });
    expect(openingEntry?.balanceAfter.toJSON()).toEqual({ amount: '1000.00', currency: 'BRL' });
    expect(openingEntry?.walletVersion).toBe(1);
    expect(openingEntry?.createdAt).toEqual(openedAt);
    expect(openingEntry?.isBalanced()).toBe(true);
  });

  it('takes the wallet currency from the initial balance', () => {
    const wallet = openWallet(usd('50.00'));

    expect(wallet.currency).toBe('USD');
    expect(wallet.balance.toJSON()).toEqual({ amount: '50.00', currency: 'USD' });
  });

  it('rejects a negative initial balance', () => {
    expect(() => Wallet.open(openProps(brl('0.01').negate()))).toThrow(InvalidWalletError);
  });

  it.each([
    ['openingTransactionId', { openingTransactionId: undefined }],
    ['openingEntryId', { openingEntryId: undefined }],
    ['both opening ids', { openingTransactionId: undefined, openingEntryId: undefined }],
  ])('rejects a positive initial balance without %s', (_case, overrides) => {
    expect(() => Wallet.open(openProps(brl('1000.00'), overrides))).toThrow(InvalidWalletError);
  });

  it.each([
    ['an empty openingEntryId', { openingEntryId: '' }],
    ['a whitespace openingEntryId', { openingEntryId: '  ' }],
    ['an empty openingTransactionId', { openingTransactionId: '' }],
    ['a whitespace openingTransactionId', { openingTransactionId: ' \t' }],
  ])('rejects a positive initial balance with %s', (_case, overrides) => {
    expect(() => Wallet.open(openProps(brl('1000.00'), overrides))).toThrow(InvalidWalletError);
  });

  it('ignores blank opening ids when the initial balance is zero', () => {
    const { wallet, openingEntry } = Wallet.open(
      openProps(Money.zero('BRL'), { openingEntryId: '', openingTransactionId: '' }),
    );

    expect(wallet.version).toBe(1);
    expect(openingEntry).toBeUndefined();
  });

  it('does not change when the date passed in is changed afterwards', () => {
    const at = new Date(openedAt);
    const { wallet, openingEntry } = Wallet.open(openProps(brl('1000.00'), { at }));

    at.setTime(0);

    expect(wallet.createdAt).toEqual(openedAt);
    expect(wallet.updatedAt).toEqual(openedAt);
    expect(openingEntry?.createdAt).toEqual(openedAt);
  });

  it('does not change when a returned date is changed', () => {
    const wallet = openWallet();

    wallet.createdAt.setTime(0);
    wallet.updatedAt.setTime(0);

    expect(wallet.createdAt).toEqual(openedAt);
    expect(wallet.updatedAt).toEqual(openedAt);
  });

  it('shares no date between the wallet and its opening entry', () => {
    const { wallet, openingEntry } = Wallet.open(openProps(brl('1000.00')));

    expect(wallet.createdAt).not.toBe(openingEntry?.createdAt);
    expect(wallet.updatedAt).not.toBe(openingEntry?.createdAt);
    openingEntry?.createdAt.setTime(0);
    expect(wallet.createdAt).toEqual(openedAt);
    expect(wallet.updatedAt).toEqual(openedAt);
    expect(openingEntry?.createdAt).toEqual(openedAt);
  });

  it.each([
    ['an empty id', { id: '' }],
    ['a whitespace id', { id: '  ' }],
    ['an empty playerId', { playerId: '' }],
    ['a whitespace playerId', { playerId: '  ' }],
  ])('rejects %s', (_case, overrides) => {
    expect(() => Wallet.open(openProps(Money.zero('BRL'), overrides))).toThrow(InvalidWalletError);
  });
});

describe('Wallet dates', () => {
  it('keeps updatedAt and the entry date when the movement date is changed afterwards', () => {
    const wallet = openWallet();
    const debit = movement(brl('10.00'));
    const expected = new Date(debit.at);

    const entry = wallet.debit(debit);
    debit.at.setTime(0);

    expect(wallet.updatedAt).toEqual(expected);
    expect(entry.createdAt).toEqual(expected);
  });

  it('keeps the wallet when the date of the persisted state is changed afterwards', () => {
    const createdAt = new Date('2026-01-01T00:00:00.000Z');
    const updatedAt = new Date('2026-11-01T00:00:00.000Z');
    const wallet = Wallet.rehydrate({
      id: 'wallet-1',
      playerId: 'player-1',
      currency: 'BRL',
      balance: brl('975.00'),
      version: 7,
      createdAt,
      updatedAt,
    });

    createdAt.setTime(0);
    updatedAt.setTime(0);

    expect(wallet.createdAt).toEqual(new Date('2026-01-01T00:00:00.000Z'));
    expect(wallet.updatedAt).toEqual(new Date('2026-11-01T00:00:00.000Z'));
  });
});

describe('Wallet.debit', () => {
  it('subtracts the amount, bumps the version and returns the matching DEBIT entry', () => {
    const wallet = openWallet(brl('100.00'));
    const debit = movement(brl('25.00'));

    const entry = wallet.debit(debit);

    expect(wallet.balance.toJSON()).toEqual({ amount: '75.00', currency: 'BRL' });
    expect(wallet.version).toBe(2);
    expect(wallet.updatedAt).toEqual(debit.at);
    expect(wallet.createdAt).toEqual(openedAt);
    expect(entry.id).toBe('entry-1');
    expect(entry.walletId).toBe('wallet-1');
    expect(entry.transactionId).toBe('transaction-1');
    expect(entry.direction).toBe(LedgerDirection.Debit);
    expect(entry.money.toJSON()).toEqual({ amount: '25.00', currency: 'BRL' });
    expect(entry.balanceBefore.toJSON()).toEqual({ amount: '100.00', currency: 'BRL' });
    expect(entry.balanceAfter.toJSON()).toEqual({ amount: '75.00', currency: 'BRL' });
    expect(entry.walletVersion).toBe(wallet.version);
    expect(entry.createdAt).toEqual(debit.at);
    expect(entry.isBalanced()).toBe(true);
  });

  it('allows debiting exactly the whole balance, leaving 0.00', () => {
    const wallet = openWallet(brl('100.00'));

    const entry = wallet.debit(movement(brl('100.00')));

    expect(wallet.balance.toJSON()).toEqual({ amount: '0.00', currency: 'BRL' });
    expect(entry.balanceAfter.isZero()).toBe(true);
    expect(wallet.version).toBe(2);
  });
});

describe('Wallet.credit', () => {
  it('adds the amount, bumps the version and returns the matching CREDIT entry', () => {
    const wallet = openWallet(brl('100.00'));
    const credit = movement(brl('40.50'));

    const entry = wallet.credit(credit);

    expect(wallet.balance.toJSON()).toEqual({ amount: '140.50', currency: 'BRL' });
    expect(wallet.version).toBe(2);
    expect(wallet.updatedAt).toEqual(credit.at);
    expect(entry.direction).toBe(LedgerDirection.Credit);
    expect(entry.money.toJSON()).toEqual({ amount: '40.50', currency: 'BRL' });
    expect(entry.balanceBefore.toJSON()).toEqual({ amount: '100.00', currency: 'BRL' });
    expect(entry.balanceAfter.toJSON()).toEqual({ amount: '140.50', currency: 'BRL' });
    expect(entry.walletVersion).toBe(wallet.version);
    expect(entry.createdAt).toEqual(credit.at);
    expect(entry.isBalanced()).toBe(true);
  });

  it('credits a wallet opened with a zero balance', () => {
    const wallet = openWallet(Money.zero('BRL'));

    const entry = wallet.credit(movement(brl('10.00')));

    expect(entry.balanceBefore.toJSON().amount).toBe('0.00');
    expect(wallet.balance.toJSON().amount).toBe('10.00');
    expect(wallet.version).toBe(2);
  });
});

describe('invariant: version starts at 1 and increments only when the balance changes', () => {
  it('increments by exactly one per movement and stamps it on the entry', () => {
    const wallet = openWallet(brl('100.00'));

    const entries = [
      wallet.debit(movement(brl('10.00'), 1)),
      wallet.credit(movement(brl('5.00'), 2)),
      wallet.debit(movement(brl('1.00'), 3)),
      wallet.credit(movement(brl('0.01'), 4)),
    ];

    expect(entries.map((entry) => entry.walletVersion)).toEqual([2, 3, 4, 5]);
    expect(wallet.version).toBe(5);
  });

  it('does not consume a version on a failed operation', () => {
    const wallet = openWallet(brl('100.00'));

    expect(() => wallet.debit(movement(brl('500.00'), 1))).toThrow(InsufficientFundsError);
    expect(() => wallet.credit(movement(usd('1.00'), 2))).toThrow(CurrencyMismatchError);
    expect(() => wallet.credit(movement(brl('0.00'), 3))).toThrow(InvalidWalletError);
    const entry = wallet.credit(movement(brl('1.00'), 4));

    expect(entry.walletVersion).toBe(2);
    expect(wallet.version).toBe(2);
  });
});

describe('invariant: every balance change has a ledger entry', () => {
  it('chains entries so that the ledger replays to the wallet balance', () => {
    const { wallet, openingEntry } = Wallet.open(openProps(brl('100.00')));
    if (openingEntry === undefined) {
      throw new Error('expected an opening entry');
    }
    const entries: WalletLedgerEntry[] = [
      openingEntry,
      wallet.debit(movement(brl('25.00'), 1)),
      wallet.credit(movement(brl('40.00'), 2)),
      wallet.debit(movement(brl('115.00'), 3)),
      wallet.credit(movement(brl('0.01'), 4)),
    ];

    entries.forEach((entry, index) => {
      expect(entry.isBalanced()).toBe(true);
      expect(entry.walletVersion).toBe(index + 1);
      const previous = entries[index - 1];
      if (previous !== undefined) {
        expect(entry.balanceBefore.equals(previous.balanceAfter)).toBe(true);
      }
    });
    expect(entries.at(-1)?.balanceAfter.equals(wallet.balance)).toBe(true);
    expect(wallet.version).toBe(entries.length);

    const replayed = entries.reduce(
      (balance, entry) =>
        entry.direction === LedgerDirection.Credit
          ? balance.add(entry.money)
          : balance.subtract(entry.money),
      Money.zero('BRL'),
    );
    expect(replayed.toJSON()).toEqual({ amount: '0.01', currency: 'BRL' });
    expect(replayed.equals(wallet.balance)).toBe(true);
  });
});

describe('invariant: balance never negative', () => {
  it('rejects a debit above the balance with InsufficientFundsError and changes nothing', () => {
    const wallet = openWallet(brl('100.00'));
    const before = snapshot(wallet);

    expect(() => wallet.debit(movement(brl('100.01')))).toThrow(InsufficientFundsError);
    expect(snapshot(wallet)).toEqual(before);
  });

  it('rejects any debit on an empty wallet', () => {
    const wallet = openWallet(Money.zero('BRL'));

    expect(() => wallet.debit(movement(brl('0.01')))).toThrow(InsufficientFundsError);
    expect(wallet.balance.isZero()).toBe(true);
    expect(wallet.version).toBe(1);
  });
});

describe('invariant: operation currency equals the wallet currency (currency conflict)', () => {
  it.each([
    ['debit', (wallet: Wallet, money: Money) => wallet.debit(movement(money))],
    ['credit', (wallet: Wallet, money: Money) => wallet.credit(movement(money))],
  ])(
    '%s in another currency throws CurrencyMismatchError and changes nothing',
    (_name, operate) => {
      const wallet = openWallet(brl('100.00'));
      const before = snapshot(wallet);

      expect(() => operate(wallet, usd('10.00'))).toThrow(CurrencyMismatchError);
      expect(snapshot(wallet)).toEqual(before);
    },
  );

  it('checks the currency before the amount and the funds', () => {
    const wallet = openWallet(brl('100.00'));

    expect(() => wallet.debit(movement(usd('0.00')))).toThrow(CurrencyMismatchError);
    expect(() => wallet.debit(movement(usd('1000.00')))).toThrow(CurrencyMismatchError);
  });
});

describe('invariant: movement amount is strictly positive', () => {
  it.each([
    ['a zero debit', (wallet: Wallet) => wallet.debit(movement(brl('0.00')))],
    ['a negative debit', (wallet: Wallet) => wallet.debit(movement(brl('10.00').negate()))],
    ['a zero credit', (wallet: Wallet) => wallet.credit(movement(brl('0.00')))],
    ['a negative credit', (wallet: Wallet) => wallet.credit(movement(brl('10.00').negate()))],
  ])('rejects %s with InvalidWalletError and changes nothing', (_case, operate) => {
    const wallet = openWallet(brl('100.00'));
    const before = snapshot(wallet);

    expect(() => operate(wallet)).toThrow(InvalidWalletError);
    expect(snapshot(wallet)).toEqual(before);
  });
});

describe('invariant: a failed operation leaves the wallet exactly as it was', () => {
  it('a credit past the Money maximum throws BalanceLimitExceededError and changes nothing', () => {
    const wallet = openWallet(brl(MAX));
    const before = snapshot(wallet);

    expect(() => wallet.credit(movement(brl('0.01')))).toThrow(BalanceLimitExceededError);
    expect(() => wallet.credit(movement(brl(MAX)))).toThrow(BalanceLimitExceededError);
    expect(snapshot(wallet)).toEqual(before);
  });

  it('a credit that lands exactly on the Money maximum is applied', () => {
    const wallet = openWallet(brl('99999999999999999.98'));

    const entry = wallet.credit(movement(brl('0.01')));

    expect(entry.balanceAfter.toJSON().amount).toBe(MAX);
    expect(snapshot(wallet)).toMatchObject({ balance: brl(MAX).toJSON(), version: 2 });
    expect(() => wallet.credit(movement(brl('0.01'), 2))).toThrow(BalanceLimitExceededError);
    expect(wallet.version).toBe(2);
  });

  it('the limit error repeats no amount', () => {
    const wallet = openWallet(brl(MAX));

    let caught: unknown;
    try {
      wallet.credit(movement(brl('12.34')));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(BalanceLimitExceededError);
    expect((caught as BalanceLimitExceededError).code).toBe('BALANCE_LIMIT_EXCEEDED');
    expect((caught as Error).message).not.toContain('12.34');
    expect((caught as Error).message).not.toContain('99999');
  });

  it.each([
    [
      'debit with a blank entryId',
      (w: Wallet) => w.debit({ ...movement(brl('1.00')), entryId: '' }),
    ],
    [
      'debit with a blank transactionId',
      (w: Wallet) => w.debit({ ...movement(brl('1.00')), transactionId: ' ' }),
    ],
    [
      'credit with a blank entryId',
      (w: Wallet) => w.credit({ ...movement(brl('1.00')), entryId: '' }),
    ],
    [
      'credit with a blank transactionId',
      (w: Wallet) => w.credit({ ...movement(brl('1.00')), transactionId: ' ' }),
    ],
  ])('a %s throws InvalidLedgerEntryError and changes nothing', (_case, operate) => {
    const wallet = openWallet(brl('100.00'));
    const before = snapshot(wallet);

    expect(() => operate(wallet)).toThrow(InvalidLedgerEntryError);
    expect(snapshot(wallet)).toEqual(before);
  });
});

describe('Wallet.rehydrate', () => {
  it('restores the persisted state and continues from the persisted version', () => {
    const createdAt = new Date('2026-01-01T00:00:00.000Z');
    const updatedAt = new Date('2026-11-01T00:00:00.000Z');
    const wallet = Wallet.rehydrate({
      id: 'wallet-1',
      playerId: 'player-1',
      currency: 'BRL',
      balance: brl('975.00'),
      version: 7,
      createdAt,
      updatedAt,
    });

    expect(wallet.balance.toJSON()).toEqual({ amount: '975.00', currency: 'BRL' });
    expect(wallet.version).toBe(7);
    expect(wallet.createdAt).toEqual(createdAt);
    expect(wallet.updatedAt).toEqual(updatedAt);

    const entry = wallet.debit(movement(brl('25.00')));

    expect(entry.balanceBefore.toJSON().amount).toBe('975.00');
    expect(entry.walletVersion).toBe(8);
    expect(wallet.version).toBe(8);
  });

  it('trusts the persisted state and does not revalidate it', () => {
    const wallet = Wallet.rehydrate({
      id: 'wallet-1',
      playerId: '',
      currency: 'BRL',
      balance: brl('5.00').negate(),
      version: 3,
      createdAt: openedAt,
      updatedAt: openedAt,
    });

    expect(wallet.playerId).toBe('');
    expect(wallet.balance.toJSON().amount).toBe('-5.00');
  });
});
