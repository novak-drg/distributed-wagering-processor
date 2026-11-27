import { describe, expect, it } from 'bun:test';
import { Money } from '../../../shared/money.ts';
import { LedgerDirection } from '../../domain/ledger-direction.ts';
import { SystemAccount } from '../../domain/system-account.ts';
import { SystemLedgerEntry } from '../../domain/system-ledger-entry.ts';
import { WalletLedgerEntry } from '../../domain/wallet-ledger-entry.ts';
import { systemLedgerEntryToRow } from './system-ledger-entry.mapper.ts';

const MAX = '99999999999999999.99';
const createdAt = new Date('2026-11-27T10:11:12.345Z');

function credit(amount: string, currency = 'BRL'): WalletLedgerEntry {
  const money = (value: string) => Money.from({ amount: value, currency });
  return WalletLedgerEntry.create({
    id: 'entry-1',
    walletId: 'wallet-1',
    transactionId: 'transaction-1',
    direction: LedgerDirection.Credit,
    money: money(amount),
    balanceBefore: money('0.00'),
    balanceAfter: money(amount),
    walletVersion: 1,
    createdAt,
  });
}

describe('systemLedgerEntryToRow', () => {
  it('writes every column of the counterpart', () => {
    const counterpart = SystemLedgerEntry.counterpartOf(credit('100.50'), SystemAccount.Funding);

    expect(systemLedgerEntryToRow(counterpart)).toEqual({
      walletEntryId: 'entry-1',
      transactionId: 'transaction-1',
      account: 'FUNDING',
      direction: 'DEBIT',
      amount: '100.50',
      currency: 'BRL',
      createdAt,
    });
  });

  // Above 2^53 a float would lose the last digits: the column gets the decimal string as is.
  it.each(['0.01', '7.50', '10.00', MAX])(
    'writes the amount %p as a decimal string with two places',
    (amount) => {
      const counterpart = SystemLedgerEntry.counterpartOf(credit(amount), SystemAccount.Funding);
      const column = systemLedgerEntryToRow(counterpart).amount;

      expect(typeof column).toBe('string');
      expect(column).toBe(amount);
      expect(column).toMatch(/^\d+\.\d{2}$/);
    },
  );

  it('writes the currency of the money and the account as stored text', () => {
    const counterpart = SystemLedgerEntry.counterpartOf(
      credit('1.00', 'USD'),
      SystemAccount.Payouts,
    );
    const row = systemLedgerEntryToRow(counterpart);

    expect([row.currency, row.account, row.direction]).toEqual(['USD', 'PAYOUTS', 'DEBIT']);
  });

  it('writes a copy of the instant, not the entry Date', () => {
    const counterpart = SystemLedgerEntry.counterpartOf(credit('1.00'), SystemAccount.Funding);
    const row = systemLedgerEntryToRow(counterpart);

    row.createdAt.setUTCFullYear(2000);

    expect(counterpart.createdAt.toISOString()).toBe(createdAt.toISOString());
  });
});
