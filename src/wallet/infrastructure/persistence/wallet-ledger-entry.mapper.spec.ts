import { describe, expect, it } from 'bun:test';
import { InvalidMoneyError } from '../../../shared/errors.ts';
import { Money } from '../../../shared/money.ts';
import { LedgerDirection } from '../../domain/ledger-direction.ts';
import { WalletLedgerEntry } from '../../domain/wallet-ledger-entry.ts';
import { ledgerEntryFromRow, ledgerEntryToRow } from './wallet-ledger-entry.mapper.ts';
import type { WalletLedgerEntryRow } from './wallet-ledger-entry.record.ts';

const MAX = '99999999999999999.99';
const createdAt = new Date('2026-11-26T10:11:12.345Z');

// A DEBIT of 25.00 that took the wallet from 100.00 to 75.00 at version 4.
function entryRow(overrides: Partial<WalletLedgerEntryRow> = {}): WalletLedgerEntryRow {
  return {
    id: '0196f1c2-7a3b-7c4d-8e5f-0a1b2c3d4e5f',
    walletId: '0196f1c2-7a3b-7c4d-8e5f-1a1b2c3d4e5f',
    transactionId: '0196f1c2-7a3b-7c4d-8e5f-2a1b2c3d4e5f',
    direction: 'DEBIT',
    amount: '25.00',
    currency: 'BRL',
    balanceBefore: '100.00',
    balanceAfter: '75.00',
    walletVersion: 4,
    createdAt: new Date(createdAt),
    ...overrides,
  };
}

function brl(amount: string): Money {
  return Money.from({ amount, currency: 'BRL' });
}

describe('ledgerEntryFromRow', () => {
  it('rebuilds every field of the entry', () => {
    const row = entryRow();

    const entry = ledgerEntryFromRow(row);

    expect(entry).toBeInstanceOf(WalletLedgerEntry);
    expect(entry.id).toBe(row.id);
    expect(entry.walletId).toBe(row.walletId);
    expect(entry.transactionId).toBe(row.transactionId);
    expect(entry.direction).toBe(LedgerDirection.Debit);
    expect(entry.money.toJSON()).toEqual({ amount: '25.00', currency: 'BRL' });
    expect(entry.balanceBefore.toJSON()).toEqual({ amount: '100.00', currency: 'BRL' });
    expect(entry.balanceAfter.toJSON()).toEqual({ amount: '75.00', currency: 'BRL' });
    expect(entry.walletVersion).toBe(4);
    expect(entry.createdAt.toISOString()).toBe('2026-11-26T10:11:12.345Z');
  });

  it('reads CREDIT', () => {
    const entry = ledgerEntryFromRow(
      entryRow({ direction: 'CREDIT', balanceBefore: '75.00', balanceAfter: '100.00' }),
    );

    expect(entry.direction).toBe(LedgerDirection.Credit);
  });

  it('gives the three amounts the currency column', () => {
    const entry = ledgerEntryFromRow(entryRow({ currency: 'USD' }));

    expect([entry.money, entry.balanceBefore, entry.balanceAfter].map((m) => m.currency)).toEqual([
      'USD',
      'USD',
      'USD',
    ]);
  });

  it('reads the extremes of numeric(19,2): zero balances and the largest value', () => {
    const entry = ledgerEntryFromRow(
      entryRow({ direction: 'CREDIT', amount: MAX, balanceBefore: '0.00', balanceAfter: MAX }),
    );

    expect(entry.money.toJSON().amount).toBe(MAX);
    expect(entry.balanceBefore.toJSON().amount).toBe('0.00');
    expect(entry.balanceAfter.toJSON().amount).toBe(MAX);
  });

  it('trusts the stored state instead of revalidating it', () => {
    // Unbalanced arithmetic would be refused by WalletLedgerEntry.create.
    const entry = ledgerEntryFromRow(entryRow({ balanceAfter: '1.00' }));

    expect(entry.isBalanced()).toBe(false);
    expect(entry.balanceAfter.toJSON().amount).toBe('1.00');
  });

  it.each(['debit', 'Credit', '', 'REFUND'])(
    'fails loudly on the unknown direction %p',
    (direction) => {
      expect(() => ledgerEntryFromRow(entryRow({ direction }))).toThrow(
        'wallet_ledger_entries.direction holds an unknown value',
      );
    },
  );

  it('fails loudly on an amount that is not a valid stored value', () => {
    expect(() => ledgerEntryFromRow(entryRow({ amount: '1e3' }))).toThrow(InvalidMoneyError);
  });
});

describe('ledgerEntryToRow', () => {
  it('writes every column of an entry built by the domain', () => {
    const entry = WalletLedgerEntry.create({
      id: 'entry-1',
      walletId: 'wallet-1',
      transactionId: 'transaction-1',
      direction: LedgerDirection.Credit,
      money: brl('0.50'),
      balanceBefore: brl('10.00'),
      balanceAfter: brl('10.50'),
      walletVersion: 2,
      createdAt,
    });

    expect(ledgerEntryToRow(entry)).toEqual({
      id: 'entry-1',
      walletId: 'wallet-1',
      transactionId: 'transaction-1',
      direction: 'CREDIT',
      amount: '0.50',
      currency: 'BRL',
      balanceBefore: '10.00',
      balanceAfter: '10.50',
      walletVersion: 2,
      createdAt,
    });
  });

  it.each([
    ['a DEBIT', entryRow()],
    [
      'a CREDIT',
      entryRow({ direction: 'CREDIT', balanceBefore: '100.00', balanceAfter: '125.00' }),
    ],
    [
      'a debit down to zero',
      entryRow({ amount: '0.01', balanceBefore: '0.01', balanceAfter: '0.00' }),
    ],
    [
      'the largest numeric(19,2) values',
      entryRow({ direction: 'CREDIT', amount: MAX, balanceBefore: '0.00', balanceAfter: MAX }),
    ],
    ['another currency', entryRow({ currency: 'USD' })],
  ])('round-trips %s unchanged', (_label, row) => {
    expect(ledgerEntryToRow(ledgerEntryFromRow(row))).toEqual(row);
  });

  it('refuses an entry whose amounts do not share one currency', () => {
    const entry = WalletLedgerEntry.rehydrate({
      id: 'entry-1',
      walletId: 'wallet-1',
      transactionId: 'transaction-1',
      direction: LedgerDirection.Credit,
      money: brl('1.00'),
      balanceBefore: Money.from({ amount: '0.00', currency: 'USD' }),
      balanceAfter: brl('1.00'),
      walletVersion: 1,
      createdAt,
    });

    expect(() => ledgerEntryToRow(entry)).toThrow('ledger entry amounts do not share one currency');
  });
});
