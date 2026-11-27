import { describe, expect, it } from 'bun:test';
import { InvalidWalletError } from '../../../shared/errors.ts';
import { type EventContext, IntegrationEvent } from '../../../shared/integration-event.ts';
import { Money } from '../../../shared/money.ts';
import { LedgerDirection } from '../ledger-direction.ts';
import { Wallet, type WalletMovementProps } from '../wallet.ts';
import { WalletBalanceChanged } from './wallet-balance-changed.ts';

const openedAt = new Date('2026-11-26T10:00:00.000Z');

const context: EventContext = {
  eventId: 'event-1',
  correlationId: 'correlation-1',
  causationId: 'message-1',
  occurredAt: new Date('2026-11-26T12:34:56.789Z'),
};

function brl(amount: string): Money {
  return Money.from({ amount, currency: 'BRL' });
}

function openWallet(id = 'wallet-1') {
  return Wallet.open({
    id,
    playerId: 'player-1',
    initialBalance: brl('1000.00'),
    at: openedAt,
    openingTransactionId: 'opening-transaction',
    openingEntryId: 'opening-entry',
  });
}

function movement(money: Money): WalletMovementProps {
  return { money, transactionId: 'transaction-1', entryId: 'entry-1', at: openedAt };
}

describe('WalletBalanceChanged', () => {
  it('serializes the section 11 envelope for a debit, with money as decimal strings', () => {
    const { wallet } = openWallet();
    const entry = wallet.debit(movement(brl('25.00')));

    // Parsed back from the string so the assertion sees exactly the outbox payload.
    const payload: unknown = JSON.parse(
      JSON.stringify(WalletBalanceChanged.from(wallet, entry, context)),
    );

    expect(payload).toEqual({
      eventId: 'event-1',
      eventType: 'WalletBalanceChanged',
      aggregateId: 'wallet-1',
      correlationId: 'correlation-1',
      causationId: 'message-1',
      occurredAt: '2026-11-26T12:34:56.789Z',
      version: 1,
      data: {
        walletId: 'wallet-1',
        transactionId: 'transaction-1',
        direction: 'DEBIT',
        money: { amount: '25.00', currency: 'BRL' },
        balanceBefore: { amount: '1000.00', currency: 'BRL' },
        balanceAfter: { amount: '975.00', currency: 'BRL' },
        walletVersion: 2,
      },
    });
  });

  it('carries the CREDIT direction for a credit entry', () => {
    const { wallet } = openWallet();
    const entry = wallet.credit(movement(brl('0.50')));

    const { data } = WalletBalanceChanged.from(wallet, entry, context);

    expect(data.direction).toBe(LedgerDirection.Credit);
    expect(data.balanceAfter).toEqual({ amount: '1000.50', currency: 'BRL' });
    expect(data.walletVersion).toBe(2);
  });

  it('describes the opening credit at walletVersion 1', () => {
    const { wallet, openingEntry } = openWallet();
    if (openingEntry === undefined) {
      throw new Error('expected an opening entry');
    }

    const { data } = WalletBalanceChanged.from(wallet, openingEntry, context);

    expect(data).toEqual({
      walletId: 'wallet-1',
      transactionId: 'opening-transaction',
      direction: LedgerDirection.Credit,
      money: { amount: '1000.00', currency: 'BRL' },
      balanceBefore: { amount: '0.00', currency: 'BRL' },
      balanceAfter: { amount: '1000.00', currency: 'BRL' },
      walletVersion: 1,
    });
  });

  it('carries MoneyProps in data, never Money instances', () => {
    const { wallet } = openWallet();
    const event = WalletBalanceChanged.from(wallet, wallet.debit(movement(brl('25.00'))), context);

    for (const value of [event.data.money, event.data.balanceBefore, event.data.balanceAfter]) {
      expect(value).not.toBeInstanceOf(Money);
      expect(typeof value.amount).toBe('string');
    }
    expect(JSON.stringify(event)).toContain('"balanceAfter":{"amount":"975.00","currency":"BRL"}');
  });

  it("carries the version of the entry it is built from, not the wallet's current one", () => {
    const { wallet } = openWallet();
    const first = wallet.debit({ ...movement(brl('10.00')), transactionId: 'transaction-1' });
    wallet.debit({ ...movement(brl('5.00')), transactionId: 'transaction-2', entryId: 'entry-2' });

    const { data } = WalletBalanceChanged.from(wallet, first, context);

    expect(wallet.version).toBe(3);
    expect(data.walletVersion).toBe(2);
    expect(data.balanceAfter).toEqual({ amount: '990.00', currency: 'BRL' });
  });

  it('omits causationId when it is absent', () => {
    const { wallet } = openWallet();
    const { causationId: _omitted, ...withoutCausation } = context;

    const json = WalletBalanceChanged.from(
      wallet,
      wallet.debit(movement(brl('1.00'))),
      withoutCausation,
    ).toJSON();

    expect('causationId' in json).toBe(false);
  });

  it('keeps eventType and version on the type and uses the wallet as the aggregate', () => {
    const { wallet } = openWallet();
    const event = WalletBalanceChanged.from(wallet, wallet.debit(movement(brl('1.00'))), context);

    // Compile-time check: both are literal types, not plain string and number.
    const eventType: 'WalletBalanceChanged' = event.eventType;
    const version: 1 = event.version;

    expect(eventType).toBe('WalletBalanceChanged');
    expect(version).toBe(1);
    expect(event.aggregateId).toBe(wallet.id);
    expect(event).toBeInstanceOf(IntegrationEvent);
  });

  it('rejects an entry that belongs to another wallet with InvalidWalletError', () => {
    const { wallet } = openWallet('wallet-1');
    const { wallet: otherWallet } = openWallet('wallet-2');
    const otherEntry = otherWallet.debit(movement(brl('1.00')));

    expect(() => WalletBalanceChanged.from(wallet, otherEntry, context)).toThrow(
      InvalidWalletError,
    );
  });
});
