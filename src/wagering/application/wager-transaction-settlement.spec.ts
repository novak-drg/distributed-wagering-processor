import { describe, expect, it } from 'bun:test';
import { Money } from '../../shared/money.ts';
import { LedgerDirection } from '../../wallet/domain/ledger-direction.ts';
import { SystemAccount } from '../../wallet/domain/system-account.ts';
import { SystemLedgerEntry } from '../../wallet/domain/system-ledger-entry.ts';
import { Wallet } from '../../wallet/domain/wallet.ts';
import { WalletLedgerEntry } from '../../wallet/domain/wallet-ledger-entry.ts';
import { WagerTransaction } from '../domain/wager-transaction.ts';
import { WagerTransactionKind } from '../domain/wager-transaction-kind.ts';
import type { WagerTransactionRepository } from '../domain/wager-transaction-repository.ts';
import { WagerTransactionStatus } from '../domain/wager-transaction-status.ts';
import {
  type Settlement,
  settledMovement,
  WagerTransactionSettlement,
} from './wager-transaction-settlement.ts';

const NOW = new Date('2026-11-27T12:00:00.000Z');
const HASH = 'a'.repeat(64);
const REFERENCE_EXTERNAL_ID = 'reference-ext-1';

function brl(amount: string): Money {
  return Money.from({ amount, currency: 'BRL' });
}

function wallet(balance = '100.00'): Wallet {
  return Wallet.rehydrate({
    id: 'wallet-1',
    playerId: 'player-1',
    currency: 'BRL',
    balance: brl(balance),
    version: 3,
    createdAt: NOW,
    updatedAt: NOW,
  });
}

function transaction(kind: WagerTransactionKind, withReference: boolean): WagerTransaction {
  return WagerTransaction.create({
    id: 'tx-1',
    providerId: 'provider-a',
    externalTransactionId: 'ext-1',
    idempotencyKey: 'provider-a:ext-1',
    payloadHash: HASH,
    walletId: 'wallet-1',
    playerId: 'player-1',
    roundId: 'round-1',
    gameId: 'game-1',
    kind,
    money: brl('25.00'),
    referenceExternalTransactionId: withReference ? REFERENCE_EXTERNAL_ID : undefined,
    createdAt: NOW,
  });
}

/** A PROCESSED transaction of `kind` that every rule accepts as the reference of tx-1. */
function reference(kind: WagerTransactionKind): WagerTransaction {
  return WagerTransaction.rehydrate({
    id: 'reference-1',
    providerId: 'provider-a',
    externalTransactionId: REFERENCE_EXTERNAL_ID,
    idempotencyKey: `provider-a:${REFERENCE_EXTERNAL_ID}`,
    payloadHash: HASH,
    walletId: 'wallet-1',
    playerId: 'player-1',
    roundId: 'round-1',
    gameId: 'game-1',
    kind,
    money: brl('25.00'),
    createdAt: NOW,
    status: WagerTransactionStatus.Processed,
    processedAt: NOW,
    observedBalance: brl('100.00'),
    attempts: 0,
  });
}

/** Answers the two reads settle makes; every other method fails the test. */
function transactions(found: WagerTransaction | undefined): WagerTransactionRepository {
  const unexpected = () => Promise.reject(new Error('settle wrote or read something else'));
  return {
    insert: unexpected,
    update: unexpected,
    findById: unexpected,
    findByIdempotencyKey: unexpected,
    findDuePendingReferences: unexpected,
    findByProviderAndExternalId: async () => found,
    hasProcessedReversal: async () => false,
  };
}

function settlement(found?: WagerTransaction): WagerTransactionSettlement {
  let sequence = 0;
  return new WagerTransactionSettlement(transactions(found), {
    next: () => {
      sequence += 1;
      return `id-${sequence}`;
    },
  });
}

describe('WagerTransactionSettlement.settle: the house side of every movement', () => {
  it.each([
    ['BET', WagerTransactionKind.Bet, undefined, LedgerDirection.Debit, SystemAccount.Stakes],
    ['WIN', WagerTransactionKind.Win, undefined, LedgerDirection.Credit, SystemAccount.Payouts],
    [
      'WIN of a BET',
      WagerTransactionKind.Win,
      WagerTransactionKind.Bet,
      LedgerDirection.Credit,
      SystemAccount.Payouts,
    ],
    [
      'REFUND of a BET',
      WagerTransactionKind.Refund,
      WagerTransactionKind.Bet,
      LedgerDirection.Credit,
      SystemAccount.Stakes,
    ],
    [
      'ROLLBACK of a BET',
      WagerTransactionKind.Rollback,
      WagerTransactionKind.Bet,
      LedgerDirection.Credit,
      SystemAccount.Stakes,
    ],
    [
      'ROLLBACK of a REFUND',
      WagerTransactionKind.Rollback,
      WagerTransactionKind.Refund,
      LedgerDirection.Debit,
      SystemAccount.Stakes,
    ],
    [
      'ROLLBACK of a WIN',
      WagerTransactionKind.Rollback,
      WagerTransactionKind.Win,
      LedgerDirection.Debit,
      SystemAccount.Payouts,
    ],
  ] as const)(
    '%s: the wallet moves %s and the counterpart goes the other way on %s',
    async (_label, kind, referenceKind, direction, account) => {
      const tx = transaction(kind, referenceKind !== undefined);
      const found = referenceKind === undefined ? undefined : reference(referenceKind);

      const result = await settlement(found).settle(tx, wallet(), NOW);
      const movement = settledMovement(result);

      expect(tx.status).toBe(WagerTransactionStatus.Processed);
      expect(movement?.entry.direction).toBe(direction);
      expect(movement?.counterpart.account).toBe(account);
      expect(movement?.counterpart.direction).not.toBe(direction);
      expect(movement?.counterpart.isCounterpartOf(movement.entry)).toBe(true);
      expect(movement?.counterpart.createdAt.toISOString()).toBe(NOW.toISOString());
      // The rule of the transaction, not a choice of settle.
      expect(tx.systemAccountFor(found)).toBe(account);
    },
  );

  it('OPENING: the counterpart of the opening credit is a debit of FUNDING', () => {
    const opening = WagerTransaction.createOpening({
      id: 'opening-1',
      walletId: 'wallet-1',
      playerId: 'player-1',
      money: brl('100.00'),
      payloadHash: HASH,
      at: NOW,
    });
    const { openingEntry } = Wallet.open({
      id: 'wallet-1',
      playerId: 'player-1',
      initialBalance: brl('100.00'),
      at: NOW,
      openingTransactionId: opening.id,
      openingEntryId: 'entry-1',
    });
    if (openingEntry === undefined) {
      throw new Error('a positive balance opens with an entry');
    }

    const counterpart = SystemLedgerEntry.counterpartOf(openingEntry, opening.systemAccountFor());

    expect(openingEntry.direction).toBe(opening.ledgerDirectionFor());
    expect(counterpart.account).toBe(SystemAccount.Funding);
    expect(counterpart.direction).toBe(LedgerDirection.Debit);
    expect(counterpart.isCounterpartOf(openingEntry)).toBe(true);
  });

  it.each([
    ['a LOSS', () => transaction(WagerTransactionKind.Loss, false), undefined, '100.00'],
    [
      'a BET without balance',
      () => transaction(WagerTransactionKind.Bet, false),
      undefined,
      '1.00',
    ],
  ] as const)(
    '%s is decided with neither entry nor counterpart',
    async (_label, build, found, balance) => {
      const result = await settlement(found).settle(build(), wallet(balance), NOW);

      expect(result).toEqual({ type: 'DECIDED' });
      expect(settledMovement(result)).toBeUndefined();
    },
  );

  it('a reference not stored yet waits, with neither entry nor counterpart', async () => {
    const result = await settlement(undefined).settle(
      transaction(WagerTransactionKind.Refund, true),
      wallet(),
      NOW,
    );

    expect(result).toEqual({ type: 'WAIT' });
    expect(settledMovement(result)).toBeUndefined();
  });
});

describe('settledMovement', () => {
  const entry = WalletLedgerEntry.create({
    id: 'entry-1',
    walletId: 'wallet-1',
    transactionId: 'tx-1',
    direction: LedgerDirection.Debit,
    money: brl('25.00'),
    balanceBefore: brl('100.00'),
    balanceAfter: brl('75.00'),
    walletVersion: 4,
    createdAt: NOW,
  });
  const counterpart = SystemLedgerEntry.counterpartOf(entry, SystemAccount.Stakes);

  it('returns the entry and its counterpart together', () => {
    expect(settledMovement({ type: 'DECIDED', entry, counterpart })).toEqual({
      entry,
      counterpart,
    });
  });

  it.each<[string, Settlement]>([
    ['an entry without its counterpart', { type: 'DECIDED', entry }],
    ['a counterpart without its entry', { type: 'DECIDED', counterpart }],
  ])('treats %s as a programming error', (_label, broken) => {
    expect(() => settledMovement(broken)).toThrow(
      'a settled ledger entry and its counterpart must come together',
    );
  });
});
