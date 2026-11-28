import { describe, expect, it } from 'bun:test';
import { DomainError, InvalidLedgerEntryError } from '../../shared/errors.ts';
import { Money } from '../../shared/money.ts';
import { LedgerDirection } from './ledger-direction.ts';
import { SystemAccount } from './system-account.ts';
import { SystemLedgerEntry } from './system-ledger-entry.ts';
import { type CreateLedgerEntryProps, WalletLedgerEntry } from './wallet-ledger-entry.ts';

const createdAt = new Date('2026-11-27T12:00:00.000Z');

function brl(amount: string): Money {
  return Money.from({ amount, currency: 'BRL' });
}

// A DEBIT of 25.00 from 100.00 to 75.00 at version 2.
function debit(overrides: Partial<CreateLedgerEntryProps> = {}): WalletLedgerEntry {
  return WalletLedgerEntry.create({
    id: 'entry-1',
    walletId: 'wallet-1',
    transactionId: 'transaction-1',
    direction: LedgerDirection.Debit,
    money: brl('25.00'),
    balanceBefore: brl('100.00'),
    balanceAfter: brl('75.00'),
    walletVersion: 2,
    createdAt,
    ...overrides,
  });
}

// A CREDIT of 25.00 from 100.00 to 125.00 at version 2.
function credit(overrides: Partial<CreateLedgerEntryProps> = {}): WalletLedgerEntry {
  return debit({ direction: LedgerDirection.Credit, balanceAfter: brl('125.00'), ...overrides });
}

describe('SystemLedgerEntry construction', () => {
  it('is built only through counterpartOf: the private constructor is checked by the compiler, not at run time', () => {
    // Never called: `bun run typecheck` fails when the constructor stops being private.
    const construct = () =>
      // @ts-expect-error the constructor is private, so only counterpartOf builds one
      new SystemLedgerEntry({
        walletEntryId: 'entry-1',
        transactionId: 'transaction-1',
        account: SystemAccount.Stakes,
        direction: LedgerDirection.Credit,
        money: brl('25.00'),
        createdAt,
      });
    void construct;
  });
});

describe('SystemLedgerEntry.counterpartOf', () => {
  it.each([
    ['a DEBIT', debit, LedgerDirection.Credit],
    ['a CREDIT', credit, LedgerDirection.Debit],
  ] as const)('mirrors %s in the opposite direction', (_label, entryOf, direction) => {
    const entry = entryOf();

    const counterpart = SystemLedgerEntry.counterpartOf(entry, SystemAccount.Stakes);

    expect(counterpart.direction).toBe(direction);
    expect(counterpart.walletEntryId).toBe(entry.id);
    expect(counterpart.transactionId).toBe(entry.transactionId);
    expect(counterpart.money.toJSON()).toEqual({ amount: '25.00', currency: 'BRL' });
    expect(counterpart.account).toBe(SystemAccount.Stakes);
    expect(counterpart.createdAt.toISOString()).toBe(createdAt.toISOString());
  });

  it.each(Object.values(SystemAccount))('keeps the account %p', (account) => {
    expect(SystemLedgerEntry.counterpartOf(debit(), account).account).toBe(account);
  });

  it('keeps a copy of the instant, not the entry Date', () => {
    const counterpart = SystemLedgerEntry.counterpartOf(debit(), SystemAccount.Stakes);

    const read = counterpart.createdAt;
    read.setUTCFullYear(2000);

    expect(counterpart.createdAt.toISOString()).toBe(createdAt.toISOString());
    expect(counterpart.createdAt).not.toBe(counterpart.createdAt);
  });

  it('is frozen: no field can be reassigned', () => {
    const counterpart = SystemLedgerEntry.counterpartOf(debit(), SystemAccount.Stakes);

    expect(Object.isFrozen(counterpart)).toBe(true);
    expect(() => {
      (counterpart as { account: string }).account = SystemAccount.Payouts;
    }).toThrow(TypeError);
    expect(counterpart.account).toBe(SystemAccount.Stakes);
  });

  it.each(['REFUNDS', 'stakes', ''])('refuses the unknown account %p', (account) => {
    let error: unknown;
    try {
      SystemLedgerEntry.counterpartOf(debit(), account as SystemAccount);
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(InvalidLedgerEntryError);
    expect(error).toBeInstanceOf(DomainError);
  });

  it('refuses an entry whose direction is neither DEBIT nor CREDIT', () => {
    const entry = WalletLedgerEntry.rehydrate({
      id: 'entry-1',
      walletId: 'wallet-1',
      transactionId: 'transaction-1',
      direction: 'SIDEWAYS' as LedgerDirection,
      money: brl('25.00'),
      balanceBefore: brl('100.00'),
      balanceAfter: brl('75.00'),
      walletVersion: 2,
      createdAt,
    });

    expect(() => SystemLedgerEntry.counterpartOf(entry, SystemAccount.Stakes)).toThrow(
      InvalidLedgerEntryError,
    );
  });
});

describe('SystemLedgerEntry.isCounterpartOf', () => {
  const entry = debit();
  const counterpart = SystemLedgerEntry.counterpartOf(entry, SystemAccount.Stakes);

  it('is true for the entry it mirrors', () => {
    expect(counterpart.isCounterpartOf(entry)).toBe(true);
  });

  it.each([
    ['another entry id', debit({ id: 'entry-2' })],
    ['another transaction', debit({ transactionId: 'transaction-2' })],
    ['another amount', debit({ money: brl('25.01'), balanceAfter: brl('74.99') })],
    [
      'another currency',
      debit({
        money: Money.from({ amount: '25.00', currency: 'USD' }),
        balanceBefore: Money.from({ amount: '100.00', currency: 'USD' }),
        balanceAfter: Money.from({ amount: '75.00', currency: 'USD' }),
      }),
    ],
    ['the same direction', credit()],
  ] as const)('is false for an entry with %s', (_label, other) => {
    expect(counterpart.isCounterpartOf(other)).toBe(false);
  });

  it('does not look at the account: it is a classification, not part of the balance', () => {
    for (const account of Object.values(SystemAccount)) {
      expect(SystemLedgerEntry.counterpartOf(entry, account).isCounterpartOf(entry)).toBe(true);
    }
  });
});
