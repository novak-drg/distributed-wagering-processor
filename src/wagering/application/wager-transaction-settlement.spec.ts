import { describe, expect, it } from 'bun:test';
import { Money } from '../../shared/money.ts';
import { LedgerDirection } from '../../wallet/domain/ledger-direction.ts';
import { SystemAccount } from '../../wallet/domain/system-account.ts';
import { SystemLedgerEntry } from '../../wallet/domain/system-ledger-entry.ts';
import { Wallet } from '../../wallet/domain/wallet.ts';
import { WalletLedgerEntry } from '../../wallet/domain/wallet-ledger-entry.ts';
import { FailureCode } from '../domain/failure-code.ts';
import {
  NO_SETTLEMENTS,
  type ReversalState,
  type UnreversedSettlements,
} from '../domain/reference-policy.ts';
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

interface ReferenceReads {
  /** What findUnreversedSettlements answers. */
  readonly settlements?: UnreversedSettlements;
  /** The ids findUnreversedSettlements was asked about, in order. */
  readonly settlementLookups?: string[];
  /** What findReversalState answers; NONE by default. */
  readonly reversal?: ReversalState;
  /** The ids findReversalState was asked about, in order. */
  readonly reversalLookups?: string[];
}

/** Answers the reads settle makes; every other method fails the test. */
function transactions(
  found: WagerTransaction | undefined,
  reads: ReferenceReads = {},
): WagerTransactionRepository {
  const unexpected = () => Promise.reject(new Error('settle wrote or read something else'));
  return {
    insert: unexpected,
    update: unexpected,
    findById: unexpected,
    findByIdempotencyKey: unexpected,
    findDuePendingReferences: unexpected,
    claimPendingReference: unexpected,
    findByProviderAndExternalId: async () => found,
    findReversalState: async (referenceTransactionId) => {
      reads.reversalLookups?.push(referenceTransactionId);
      return reads.reversal ?? 'NONE';
    },
    findUnreversedSettlements: async (betTransactionId) => {
      reads.settlementLookups?.push(betTransactionId);
      return reads.settlements ?? NO_SETTLEMENTS;
    },
  };
}

function settlement(found?: WagerTransaction, reads?: ReferenceReads): WagerTransactionSettlement {
  let sequence = 0;
  return new WagerTransactionSettlement(transactions(found, reads), {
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

const WON: UnreversedSettlements = { win: true, loss: false };
const LOST: UnreversedSettlements = { win: false, loss: true };

describe('WagerTransactionSettlement.settle: a reversal of a settled BET', () => {
  it.each([
    ['a REFUND after a WIN', WagerTransactionKind.Refund, WON],
    ['a REFUND after a LOSS', WagerTransactionKind.Refund, LOST],
  ] as const)(
    '%s is rejected as REFERENCE_ALREADY_SETTLED, with neither entry nor counterpart',
    async (_label, kind, settlements) => {
      const tx = transaction(kind, true);
      const settlementLookups: string[] = [];

      const result = await settlement(reference(WagerTransactionKind.Bet), {
        settlements,
        settlementLookups,
      }).settle(tx, wallet(), NOW);

      expect(result).toEqual({ type: 'DECIDED' });
      expect(tx.status).toBe(WagerTransactionStatus.Rejected);
      expect(tx.failureCode).toBe(FailureCode.ReferenceAlreadySettled);
      expect(tx.observedBalance?.toJSON()).toEqual({ amount: '100.00', currency: 'BRL' });
      expect(settlementLookups).toEqual(['reference-1']);
    },
  );

  it('a REFUND of a BET not settled credits the stake back, after one lookup of the BET', async () => {
    const tx = transaction(WagerTransactionKind.Refund, true);
    const settlementLookups: string[] = [];

    const result = await settlement(reference(WagerTransactionKind.Bet), {
      settlements: NO_SETTLEMENTS,
      settlementLookups,
    }).settle(tx, wallet(), NOW);

    expect(tx.status).toBe(WagerTransactionStatus.Processed);
    expect(settledMovement(result)?.entry.direction).toBe(LedgerDirection.Credit);
    expect(settlementLookups).toEqual(['reference-1']);
  });

  it.each([
    ['not settled', NO_SETTLEMENTS],
    ['after a WIN', WON],
    ['after a LOSS', LOST],
  ] as const)(
    'a ROLLBACK of the BET %s credits the stake back without looking the settlements up',
    async (_label, settlements) => {
      const tx = transaction(WagerTransactionKind.Rollback, true);
      const settlementLookups: string[] = [];

      const result = await settlement(reference(WagerTransactionKind.Bet), {
        settlements,
        settlementLookups,
      }).settle(tx, wallet(), NOW);

      expect(tx.status).toBe(WagerTransactionStatus.Processed);
      expect(settledMovement(result)?.entry.direction).toBe(LedgerDirection.Credit);
      expect(settledMovement(result)?.counterpart.account).toBe(SystemAccount.Stakes);
      expect(settlementLookups).toEqual([]);
    },
  );

  it.each([
    [
      'a WIN of a BET',
      WagerTransactionKind.Win,
      WagerTransactionKind.Bet,
      WagerTransactionStatus.Processed,
    ],
    [
      'a LOSS of a BET',
      WagerTransactionKind.Loss,
      WagerTransactionKind.Bet,
      WagerTransactionStatus.Processed,
    ],
    [
      'a ROLLBACK of a WIN',
      WagerTransactionKind.Rollback,
      WagerTransactionKind.Win,
      WagerTransactionStatus.Processed,
    ],
    [
      'a ROLLBACK of a REFUND',
      WagerTransactionKind.Rollback,
      WagerTransactionKind.Refund,
      WagerTransactionStatus.Processed,
    ],
    [
      'a REFUND of a WIN',
      WagerTransactionKind.Refund,
      WagerTransactionKind.Win,
      WagerTransactionStatus.Rejected,
    ],
  ] as const)('%s never looks the settlements up', async (_label, kind, referenceKind, status) => {
    const tx = transaction(kind, true);
    const settlementLookups: string[] = [];

    await settlement(reference(referenceKind), {
      settlements: { win: true, loss: true },
      settlementLookups,
    }).settle(tx, wallet(), NOW);

    expect(tx.status).toBe(status);
    expect(settlementLookups).toEqual([]);
  });

  it.each([
    ['a WIN without a reference', WagerTransactionKind.Win, false],
    ['a REFUND whose BET is not stored yet', WagerTransactionKind.Refund, true],
    ['a ROLLBACK whose BET is not stored yet', WagerTransactionKind.Rollback, true],
  ] as const)('%s never looks the settlements up', async (_label, kind, withReference) => {
    const settlementLookups: string[] = [];

    await settlement(undefined, { settlements: WON, settlementLookups }).settle(
      transaction(kind, withReference),
      wallet(),
      NOW,
    );

    expect(settlementLookups).toEqual([]);
  });
});

describe('WagerTransactionSettlement.settle: the reversal of the reference', () => {
  it('a WIN of a BET whose REFUND a ROLLBACK undid is credited, after one lookup of the BET', async () => {
    const tx = transaction(WagerTransactionKind.Win, true);
    const reversalLookups: string[] = [];

    const result = await settlement(reference(WagerTransactionKind.Bet), {
      reversal: 'UNDONE',
      reversalLookups,
    }).settle(tx, wallet(), NOW);
    const movement = settledMovement(result);

    expect(tx.status).toBe(WagerTransactionStatus.Processed);
    expect(tx.referenceTransactionId).toBe('reference-1');
    expect(tx.observedBalance?.toJSON()).toEqual({ amount: '125.00', currency: 'BRL' });
    expect(movement?.entry.direction).toBe(LedgerDirection.Credit);
    expect(movement?.counterpart.account).toBe(SystemAccount.Payouts);
    expect(reversalLookups).toEqual(['reference-1']);
  });

  it('a LOSS of a BET whose REFUND a ROLLBACK undid is processed without moving', async () => {
    const tx = transaction(WagerTransactionKind.Loss, true);

    const result = await settlement(reference(WagerTransactionKind.Bet), {
      reversal: 'UNDONE',
    }).settle(tx, wallet(), NOW);

    expect(result).toEqual({ type: 'DECIDED' });
    expect(tx.status).toBe(WagerTransactionStatus.Processed);
    expect(tx.observedBalance?.toJSON()).toEqual({ amount: '100.00', currency: 'BRL' });
  });

  it.each([
    ['a REFUND', WagerTransactionKind.Refund, 'UNDONE'],
    ['a ROLLBACK', WagerTransactionKind.Rollback, 'UNDONE'],
    ['a WIN', WagerTransactionKind.Win, 'STANDING'],
    ['a LOSS', WagerTransactionKind.Loss, 'STANDING'],
    ['a REFUND', WagerTransactionKind.Refund, 'STANDING'],
  ] as const)(
    '%s of a BET whose reversal is %s is rejected as REFERENCE_ALREADY_REVERSED, moving nothing',
    async (_label, kind, reversal) => {
      const tx = transaction(kind, true);

      const result = await settlement(reference(WagerTransactionKind.Bet), { reversal }).settle(
        tx,
        wallet(),
        NOW,
      );

      expect(result).toEqual({ type: 'DECIDED' });
      expect(tx.status).toBe(WagerTransactionStatus.Rejected);
      expect(tx.failureCode).toBe(FailureCode.ReferenceAlreadyReversed);
      expect(tx.observedBalance?.toJSON()).toEqual({ amount: '100.00', currency: 'BRL' });
    },
  );

  it.each([
    ['a WIN without a reference', WagerTransactionKind.Win, false],
    ['a WIN whose BET is not stored yet', WagerTransactionKind.Win, true],
  ] as const)('%s never looks the reversal up', async (_label, kind, withReference) => {
    const reversalLookups: string[] = [];

    await settlement(undefined, { reversal: 'STANDING', reversalLookups }).settle(
      transaction(kind, withReference),
      wallet(),
      NOW,
    );

    expect(reversalLookups).toEqual([]);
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
