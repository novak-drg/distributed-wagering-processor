import { describe, expect, it } from 'bun:test';
import { InvalidMoneyError } from '../../../shared/errors.ts';
import { Money } from '../../../shared/money.ts';
import { FailureCode } from '../../domain/failure-code.ts';
import {
  type CreateWagerTransactionProps,
  INTERNAL_PROVIDER_ID,
  WagerTransaction,
} from '../../domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../domain/wager-transaction-kind.ts';
import { WagerTransactionStatus } from '../../domain/wager-transaction-status.ts';
import { wagerTransactionFromRow, wagerTransactionToRow } from './wager-transaction.mapper.ts';
import type { WagerTransactionRow } from './wager-transaction.record.ts';

// Millisecond precision on purpose: timestamptz(3) keeps exactly this much.
const CREATED_AT = new Date('2026-11-26T12:00:00.123Z');
const DECIDED_AT = new Date('2026-11-26T12:00:05.456Z');
const RETRIED_AT = new Date('2026-11-26T12:00:09.789Z');

const TRANSACTION_ID = '0192f298-345e-7e38-af88-e43f851a819d';
const WALLET_ID = '0192f291-27dd-7d3f-8071-5f8685deef37';
const BET_ID = '0192f298-0000-7e38-af88-e43f851a8100';
const HASH = 'a'.repeat(64);

function brl(amount: string): Money {
  return Money.from({ amount, currency: 'BRL' });
}

function create(
  kind: WagerTransactionKind,
  overrides: Partial<CreateWagerTransactionProps> = {},
): WagerTransaction {
  const needsReference =
    kind === WagerTransactionKind.Refund || kind === WagerTransactionKind.Rollback;
  return WagerTransaction.create({
    id: TRANSACTION_ID,
    providerId: 'provider-a',
    externalTransactionId: 'transaction-123',
    idempotencyKey: 'provider-a:transaction-123',
    payloadHash: HASH,
    walletId: WALLET_ID,
    playerId: 'player-1',
    roundId: 'round-987',
    gameId: 'fortune-chimp',
    kind,
    money: brl('25.00'),
    createdAt: CREATED_AT,
    ...(needsReference ? { referenceExternalTransactionId: 'bet-123' } : {}),
    ...overrides,
  });
}

/** Every observable field of a transaction, in plain values. */
function snapshot(transaction: WagerTransaction) {
  return {
    id: transaction.id,
    providerId: transaction.providerId,
    externalTransactionId: transaction.externalTransactionId,
    idempotencyKey: transaction.idempotencyKey,
    payloadHash: transaction.payloadHash,
    walletId: transaction.walletId,
    playerId: transaction.playerId,
    roundId: transaction.roundId,
    gameId: transaction.gameId,
    kind: transaction.kind,
    money: transaction.money.toJSON(),
    referenceExternalTransactionId: transaction.referenceExternalTransactionId,
    correlationId: transaction.correlationId,
    createdAt: transaction.createdAt.toISOString(),
    status: transaction.status,
    referenceTransactionId: transaction.referenceTransactionId,
    failureCode: transaction.failureCode,
    processedAt: transaction.processedAt?.toISOString(),
    observedBalance: transaction.observedBalance?.toJSON(),
    attempts: transaction.attempts,
    nextAttemptAt: transaction.nextAttemptAt?.toISOString(),
  };
}

function roundTrip(transaction: WagerTransaction): WagerTransaction {
  return wagerTransactionFromRow(wagerTransactionToRow(transaction));
}

const STATES: ReadonlyArray<readonly [string, () => WagerTransaction]> = [
  ['PENDING', () => create(WagerTransactionKind.Bet)],
  [
    'PENDING_REFERENCE',
    () => {
      const refund = create(WagerTransactionKind.Refund, { correlationId: 'request-1' });
      refund.markPendingReference(DECIDED_AT);
      return refund;
    },
  ],
  [
    'PENDING_REFERENCE after a scheduled retry',
    () => {
      const rollback = create(WagerTransactionKind.Rollback);
      rollback.markPendingReference(DECIDED_AT);
      rollback.scheduleReferenceRetry(RETRIED_AT);
      return rollback;
    },
  ],
  [
    'PROCESSED without a reference',
    () => {
      const bet = create(WagerTransactionKind.Bet);
      bet.markProcessed(undefined, brl('75.00'), DECIDED_AT);
      return bet;
    },
  ],
  [
    'PROCESSED with a resolved reference',
    () => {
      const refund = create(WagerTransactionKind.Refund);
      refund.markProcessed(BET_ID, brl('125.00'), DECIDED_AT);
      return refund;
    },
  ],
  [
    'REJECTED with an observed balance',
    () => {
      const bet = create(WagerTransactionKind.Bet);
      bet.reject(FailureCode.InsufficientFunds, brl('10.00'), DECIDED_AT);
      return bet;
    },
  ],
  [
    'REJECTED without an observed balance',
    () => {
      const win = create(WagerTransactionKind.Win, { referenceExternalTransactionId: 'bet-123' });
      win.markPendingReference(CREATED_AT);
      win.reject(FailureCode.ReferenceNotFound, undefined, DECIDED_AT);
      return win;
    },
  ],
  [
    'FAILED',
    () => {
      const loss = create(WagerTransactionKind.Loss);
      loss.fail(FailureCode.InfrastructureFailure, DECIDED_AT);
      return loss;
    },
  ],
  [
    'OPENING from createOpening',
    () =>
      WagerTransaction.createOpening({
        id: TRANSACTION_ID,
        walletId: WALLET_ID,
        playerId: 'player-1',
        money: brl('100.00'),
        payloadHash: HASH,
        at: CREATED_AT,
      }),
  ],
];

describe('wager transaction mapper', () => {
  it('covers each of the five statuses', () => {
    const statuses = new Set(STATES.map(([, build]) => build().status));

    expect([...statuses].sort()).toEqual([...Object.values(WagerTransactionStatus)].sort());
  });

  it.each(STATES)('round-trips a %s transaction field by field', (_, build) => {
    const transaction = build();

    const read = roundTrip(transaction);

    expect(read).toBeInstanceOf(WagerTransaction);
    expect(snapshot(read)).toStrictEqual(snapshot(transaction));
  });

  it.each(Object.values(FailureCode))('round-trips the failure code %s', (code) => {
    const transaction = create(WagerTransactionKind.Win);
    if (code === FailureCode.InfrastructureFailure) {
      transaction.fail(code, DECIDED_AT);
    } else {
      transaction.reject(code, brl('99999999999999999.99'), DECIDED_AT);
    }

    const row = wagerTransactionToRow(transaction);

    expect(row.failureCode).toBe(code);
    expect(roundTrip(transaction).failureCode).toBe(code);
  });

  it('writes every optional field of a PENDING transaction as NULL', () => {
    expect(wagerTransactionToRow(create(WagerTransactionKind.Bet))).toStrictEqual({
      id: TRANSACTION_ID,
      providerId: 'provider-a',
      externalTransactionId: 'transaction-123',
      idempotencyKey: 'provider-a:transaction-123',
      payloadHash: HASH,
      walletId: WALLET_ID,
      playerId: 'player-1',
      roundId: 'round-987',
      gameId: 'fortune-chimp',
      kind: 'BET',
      amount: '25.00',
      currency: 'BRL',
      referenceExternalTransactionId: null,
      status: 'PENDING',
      referenceTransactionId: null,
      failureCode: null,
      observedBalanceAmount: null,
      observedBalanceCurrency: null,
      attempts: 0,
      nextAttemptAt: null,
      createdAt: CREATED_AT,
      processedAt: null,
      correlationId: null,
    });
  });

  it('writes every optional field that is present', () => {
    const refund = create(WagerTransactionKind.Refund, {
      money: brl('7.50'),
      correlationId: 'request-1',
    });
    refund.markProcessed(BET_ID, brl('107.50'), DECIDED_AT);

    expect(wagerTransactionToRow(refund)).toMatchObject({
      correlationId: 'request-1',
      kind: 'REFUND',
      amount: '7.50',
      currency: 'BRL',
      referenceExternalTransactionId: 'bet-123',
      status: 'PROCESSED',
      referenceTransactionId: BET_ID,
      failureCode: null,
      observedBalanceAmount: '107.50',
      observedBalanceCurrency: 'BRL',
      nextAttemptAt: null,
      processedAt: DECIDED_AT,
    });

    const pending = create(WagerTransactionKind.Rollback);
    pending.markPendingReference(DECIDED_AT);
    pending.scheduleReferenceRetry(RETRIED_AT);

    expect(wagerTransactionToRow(pending)).toMatchObject({
      status: 'PENDING_REFERENCE',
      attempts: 1,
      nextAttemptAt: pending.nextAttemptAt,
      processedAt: null,
    });
  });

  it('reads NULL columns back as undefined', () => {
    const read = wagerTransactionFromRow(wagerTransactionToRow(create(WagerTransactionKind.Bet)));

    expect(read.referenceExternalTransactionId).toBeUndefined();
    expect(read.referenceTransactionId).toBeUndefined();
    expect(read.failureCode).toBeUndefined();
    expect(read.observedBalance).toBeUndefined();
    expect(read.nextAttemptAt).toBeUndefined();
    expect(read.processedAt).toBeUndefined();
    expect(read.correlationId).toBeUndefined();
  });

  it('keeps an observed balance in another currency than the transaction', () => {
    const bet = create(WagerTransactionKind.Bet);
    bet.reject(
      FailureCode.CurrencyMismatch,
      Money.from({ amount: '50.00', currency: 'USD' }),
      DECIDED_AT,
    );

    const row = wagerTransactionToRow(bet);
    const read = wagerTransactionFromRow(row);

    expect(row.currency).toBe('BRL');
    expect(row.observedBalanceAmount).toBe('50.00');
    expect(row.observedBalanceCurrency).toBe('USD');
    expect(read.money.toJSON()).toEqual({ amount: '25.00', currency: 'BRL' });
    expect(read.observedBalance?.toJSON()).toEqual({ amount: '50.00', currency: 'USD' });
  });

  it('rebuilds an OPENING with the internal provider without revalidating it', () => {
    const opening = roundTrip(
      WagerTransaction.createOpening({
        id: TRANSACTION_ID,
        walletId: WALLET_ID,
        playerId: 'player-1',
        money: brl('100.00'),
        payloadHash: HASH,
        at: CREATED_AT,
      }),
    );

    // create() refuses both of these; rehydrate must not.
    expect(opening.kind).toBe(WagerTransactionKind.Opening);
    expect(opening.providerId).toBe(INTERNAL_PROVIDER_ID);
    expect(opening.status).toBe(WagerTransactionStatus.Processed);
  });

  describe.each([
    ['providerId', 'wager_transactions.provider_id'],
    ['externalTransactionId', 'wager_transactions.external_transaction_id'],
    ['idempotencyKey', 'wager_transactions.idempotency_key'],
    ['playerId', 'wager_transactions.player_id'],
    ['roundId', 'wager_transactions.round_id'],
    ['gameId', 'wager_transactions.game_id'],
    ['referenceExternalTransactionId', 'wager_transactions.reference_external_transaction_id'],
  ] as const)('a %s the column would not keep', (field, column) => {
    it.each([
      ['a NUL', 'secret-text\u0000x'],
      ['a lone high surrogate', 'secret-text\uD800x'],
      ['a lone low surrogate', 'secret-text\uDC00x'],
    ])('is refused when it has %s, without repeating it', (_label, text) => {
      // rehydrate does not validate, so it can hold what create would never be given.
      const stored = wagerTransactionToRow(create(WagerTransactionKind.Refund));
      const transaction = wagerTransactionFromRow({ ...stored, [field]: text });

      let thrown: unknown;
      try {
        wagerTransactionToRow(transaction);
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain(column);
      expect((thrown as Error).message).not.toContain('secret-text');
    });
  });

  it('writes provider texts with valid surrogate pairs unchanged', () => {
    const transaction = create(WagerTransactionKind.Bet, {
      providerId: 'provider-🐒',
      externalTransactionId: 'ext-👩‍💻',
      idempotencyKey: 'provider-🐒:ext-👩‍💻',
    });

    expect(wagerTransactionToRow(transaction)).toMatchObject({
      providerId: 'provider-🐒',
      externalTransactionId: 'ext-👩‍💻',
      idempotencyKey: 'provider-🐒:ext-👩‍💻',
    });
  });

  describe('corrupted rows fail loudly', () => {
    function row(overrides: Partial<WagerTransactionRow>): WagerTransactionRow {
      const bet = create(WagerTransactionKind.Bet);
      bet.reject(FailureCode.InsufficientFunds, brl('10.00'), DECIDED_AT);
      return { ...wagerTransactionToRow(bet), ...overrides };
    }

    it.each([
      ['kind', { kind: 'JACKPOT' }],
      ['kind in another case', { kind: 'bet' }],
      ['status', { status: 'DONE' }],
      ['failure_code', { failureCode: 'SOMETHING_ELSE' }],
    ] as const)('throws on an unknown %s', (_, overrides) => {
      expect(() => wagerTransactionFromRow(row(overrides))).toThrow(/unknown/);
    });

    it.each([
      ['amount without currency', { observedBalanceCurrency: null }],
      ['currency without amount', { observedBalanceAmount: null }],
    ] as const)('throws on an observed balance with %s', (_, overrides) => {
      expect(() => wagerTransactionFromRow(row(overrides))).toThrow(/half of an observed balance/);
    });

    it('throws on an amount that is not a valid money value', () => {
      expect(() => wagerTransactionFromRow(row({ amount: '1e3' }))).toThrow(InvalidMoneyError);
    });
  });
});
