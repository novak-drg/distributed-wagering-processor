import { describe, expect, it } from 'bun:test';
import { decodeLedgerCursor } from '../../http/ledger-cursor.ts';
import { Money } from '../../shared/money.ts';
import { MoneySum } from '../../shared/money-sum.ts';
import { LedgerDirection } from '../domain/ledger-direction.ts';
import { Wallet } from '../domain/wallet.ts';
import { WalletLedgerEntry } from '../domain/wallet-ledger-entry.ts';
import {
  presentLedgerPage,
  presentOpenOutcome,
  presentReconciliation,
  presentWallet,
} from './wallet.presenter.ts';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });
const sum = (amount: string) => MoneySum.from({ amount, currency: 'BRL' });
const WALLET_ID = '0192f291-27dd-7d3f-8071-5f8685deef37';
const AT = new Date('2026-11-27T10:00:00.000Z');

const wallet = Wallet.rehydrate({
  id: WALLET_ID,
  playerId: 'player-1',
  currency: 'BRL',
  balance: brl('975.00'),
  version: 2,
  createdAt: AT,
  updatedAt: AT,
});

function entry(walletVersion: number): WalletLedgerEntry {
  return WalletLedgerEntry.rehydrate({
    id: `entry-${walletVersion}`,
    walletId: WALLET_ID,
    transactionId: `tx-${walletVersion}`,
    direction: LedgerDirection.Credit,
    money: brl('1.00'),
    balanceBefore: brl('0.00'),
    balanceAfter: brl('1.00'),
    walletVersion,
    createdAt: AT,
  });
}

const notFound = () => ({
  status: 404,
  body: { code: 'WALLET_NOT_FOUND', message: 'the wallet does not exist' },
});

const walletJson = {
  id: WALLET_ID,
  playerId: 'player-1',
  balance: { amount: '975.00', currency: 'BRL' },
  version: 2,
};

describe('presentOpenOutcome', () => {
  it('answers 201 with id, playerId, balance and version', () => {
    expect(presentOpenOutcome({ type: 'OPENED', wallet })).toEqual({
      status: 201,
      body: walletJson,
    });
  });

  it('answers a duplicate with 409 WALLET_ALREADY_EXISTS', () => {
    const result = presentOpenOutcome({ type: 'ALREADY_EXISTS' });
    expect(result).toEqual({
      status: 409,
      body: {
        code: 'WALLET_ALREADY_EXISTS',
        message: 'a wallet for this player and currency already exists',
      },
    });
  });
});

describe('presentWallet', () => {
  it('answers 200 with the wallet', () => {
    expect(presentWallet(wallet)).toEqual({ status: 200, body: walletJson });
  });

  it('answers 404 WALLET_NOT_FOUND for no wallet', () => {
    expect(presentWallet(undefined)).toEqual(notFound());
  });
});

describe('presentLedgerPage', () => {
  it('lists the entries and points the cursor after the last one when there is more', () => {
    const result = presentLedgerPage({
      type: 'PAGE',
      walletId: WALLET_ID,
      entries: [entry(1), entry(2)],
      hasMore: true,
    });
    expect(result.status).toBe(200);
    const body = result.body as { walletId: string; items: unknown[]; nextCursor: string };
    expect(body.walletId).toBe(WALLET_ID);
    expect(body.items).toEqual([
      {
        id: 'entry-1',
        transactionId: 'tx-1',
        direction: 'CREDIT',
        money: { amount: '1.00', currency: 'BRL' },
        balanceBefore: { amount: '0.00', currency: 'BRL' },
        balanceAfter: { amount: '1.00', currency: 'BRL' },
        walletVersion: 1,
        createdAt: '2026-11-27T10:00:00.000Z',
      },
      expect.objectContaining({ id: 'entry-2', walletVersion: 2 }),
    ]);
    expect(decodeLedgerCursor(body.nextCursor, WALLET_ID)).toBe(2);
    expect(() => decodeLedgerCursor(body.nextCursor, 'another-wallet')).toThrow(Error);
  });

  it('answers null as the cursor of the last page', () => {
    const result = presentLedgerPage({
      type: 'PAGE',
      walletId: WALLET_ID,
      entries: [entry(3)],
      hasMore: false,
    });
    expect(result.body).toMatchObject({ nextCursor: null });
  });

  it('answers an empty last page', () => {
    expect(
      presentLedgerPage({ type: 'PAGE', walletId: WALLET_ID, entries: [], hasMore: false }),
    ).toEqual({ status: 200, body: { walletId: WALLET_ID, items: [], nextCursor: null } });
  });

  it('refuses an empty page that claims more entries', () => {
    expect(() =>
      presentLedgerPage({ type: 'PAGE', walletId: WALLET_ID, entries: [], hasMore: true }),
    ).toThrow(Error);
  });

  it('answers 404 WALLET_NOT_FOUND for no wallet', () => {
    expect(presentLedgerPage({ type: 'WALLET_NOT_FOUND' })).toEqual(notFound());
  });
});

describe('presentReconciliation', () => {
  it('answers a consistent report with 200', () => {
    const result = presentReconciliation({
      type: 'RECONCILED',
      report: {
        walletId: WALLET_ID,
        storedBalance: brl('975.00'),
        calculatedBalance: sum('975.00'),
        difference: sum('0.00'),
        consistent: true,
        checkedEntries: 42,
        unbalancedEntries: 0,
      },
    });
    expect(result).toEqual({
      status: 200,
      body: {
        walletId: WALLET_ID,
        storedBalance: { amount: '975.00', currency: 'BRL' },
        calculatedBalance: { amount: '975.00', currency: 'BRL' },
        difference: { amount: '0.00', currency: 'BRL' },
        consistent: true,
        checkedEntries: 42,
        unbalancedEntries: 0,
      },
    });
    expect(Object.keys(result.body as object)).toEqual([
      'walletId',
      'storedBalance',
      'calculatedBalance',
      'difference',
      'consistent',
      'checkedEntries',
      'unbalancedEntries',
    ]);
  });

  it('answers a divergent report with 200 too, negative values as signed strings', () => {
    const result = presentReconciliation({
      type: 'RECONCILED',
      report: {
        walletId: WALLET_ID,
        storedBalance: brl('10.00'),
        calculatedBalance: sum('15.00'),
        difference: sum('10.00').subtract(sum('15.00')),
        consistent: false,
        checkedEntries: 3,
        unbalancedEntries: 0,
      },
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      difference: { amount: '-5.00', currency: 'BRL' },
      consistent: false,
      unbalancedEntries: 0,
    });
  });

  it('answers a report with unbalanced entries and a zero difference as it is', () => {
    const result = presentReconciliation({
      type: 'RECONCILED',
      report: {
        walletId: WALLET_ID,
        storedBalance: brl('975.00'),
        calculatedBalance: sum('975.00'),
        difference: sum('0.00'),
        consistent: false,
        checkedEntries: 42,
        unbalancedEntries: 2,
      },
    });
    expect(result).toEqual({
      status: 200,
      body: {
        walletId: WALLET_ID,
        storedBalance: { amount: '975.00', currency: 'BRL' },
        calculatedBalance: { amount: '975.00', currency: 'BRL' },
        difference: { amount: '0.00', currency: 'BRL' },
        consistent: false,
        checkedEntries: 42,
        unbalancedEntries: 2,
      },
    });
  });

  it('answers a divergence beyond the range of Money in the same shape, amounts as text', () => {
    const max = '99999999999999999.99';
    const result = presentReconciliation({
      type: 'RECONCILED',
      report: {
        walletId: WALLET_ID,
        storedBalance: brl(max),
        calculatedBalance: sum(`-${max}`),
        difference: sum('199999999999999999.98'),
        consistent: false,
        checkedEntries: 3,
        unbalancedEntries: 0,
      },
    });

    expect(result).toEqual({
      status: 200,
      body: {
        walletId: WALLET_ID,
        storedBalance: { amount: max, currency: 'BRL' },
        calculatedBalance: { amount: `-${max}`, currency: 'BRL' },
        difference: { amount: '199999999999999999.98', currency: 'BRL' },
        consistent: false,
        checkedEntries: 3,
        unbalancedEntries: 0,
      },
    });
  });

  it('answers 404 WALLET_NOT_FOUND for no wallet', () => {
    expect(presentReconciliation({ type: 'WALLET_NOT_FOUND' })).toEqual(notFound());
  });
});
