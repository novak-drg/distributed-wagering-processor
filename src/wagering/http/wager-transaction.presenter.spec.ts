import { describe, expect, it } from 'bun:test';
import { Money } from '../../shared/money.ts';
import { FailureCode } from '../domain/failure-code.ts';
import { WagerTransaction, type WagerTransactionState } from '../domain/wager-transaction.ts';
import { WagerTransactionKind } from '../domain/wager-transaction-kind.ts';
import { WagerTransactionStatus } from '../domain/wager-transaction-status.ts';
import { presentApplyOutcome, presentTransaction } from './wager-transaction.presenter.ts';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });
const CREATED_AT = new Date('2026-11-27T10:00:00.000Z');
const PROCESSED_AT = new Date('2026-11-27T10:00:01.000Z');

function transaction(overrides: Partial<WagerTransactionState> = {}): WagerTransaction {
  return WagerTransaction.rehydrate({
    id: '0192f298-345e-7e38-af88-e43f851a819d',
    providerId: 'provider-a',
    externalTransactionId: 'transaction-123',
    idempotencyKey: 'provider-a:transaction-123',
    payloadHash: 'hash',
    walletId: '0192f291-27dd-7d3f-8071-5f8685deef37',
    playerId: 'player-1',
    roundId: 'round-987',
    gameId: 'fortune-chimp',
    kind: WagerTransactionKind.Bet,
    money: brl('25.00'),
    createdAt: CREATED_AT,
    status: WagerTransactionStatus.Processed,
    observedBalance: brl('975.00'),
    processedAt: PROCESSED_AT,
    attempts: 0,
    ...overrides,
  });
}

const processed = () => transaction();
const rejected = () =>
  transaction({
    status: WagerTransactionStatus.Rejected,
    failureCode: FailureCode.InsufficientFunds,
    observedBalance: brl('10.00'),
  });
const playerMismatch = () =>
  transaction({
    status: WagerTransactionStatus.Rejected,
    failureCode: FailureCode.PlayerMismatch,
    observedBalance: undefined,
  });
const pendingReference = () =>
  transaction({
    kind: WagerTransactionKind.Refund,
    referenceExternalTransactionId: 'transaction-100',
    status: WagerTransactionStatus.PendingReference,
    observedBalance: undefined,
    processedAt: undefined,
    nextAttemptAt: new Date('2026-11-27T10:00:02.000Z'),
  });
const failed = () =>
  transaction({
    status: WagerTransactionStatus.Failed,
    failureCode: FailureCode.InfrastructureFailure,
    observedBalance: undefined,
  });

describe('presentApplyOutcome', () => {
  it.each([false, true])('answers PROCESSED with 200 and the balance (replay %p)', (replay) => {
    expect(
      presentApplyOutcome({ type: 'RESULT', transaction: processed(), idempotentReplay: replay }),
    ).toEqual({
      status: 200,
      body: {
        transactionId: '0192f298-345e-7e38-af88-e43f851a819d',
        status: 'PROCESSED',
        balance: { amount: '975.00', currency: 'BRL' },
        idempotentReplay: replay,
      },
    });
  });

  it.each([false, true])(
    'answers REJECTED with 422, failureCode and balance (replay %p)',
    (replay) => {
      expect(
        presentApplyOutcome({ type: 'RESULT', transaction: rejected(), idempotentReplay: replay }),
      ).toEqual({
        status: 422,
        body: {
          transactionId: '0192f298-345e-7e38-af88-e43f851a819d',
          status: 'REJECTED',
          failureCode: 'INSUFFICIENT_FUNDS',
          balance: { amount: '10.00', currency: 'BRL' },
          idempotentReplay: replay,
        },
      });
    },
  );

  it('omits the balance of a PLAYER_MISMATCH rejection', () => {
    const result = presentApplyOutcome({
      type: 'RESULT',
      transaction: playerMismatch(),
      idempotentReplay: false,
    });
    expect(result.status).toBe(422);
    expect(result.body).toEqual({
      transactionId: '0192f298-345e-7e38-af88-e43f851a819d',
      status: 'REJECTED',
      failureCode: 'PLAYER_MISMATCH',
      idempotentReplay: false,
    });
  });

  it.each([false, true])(
    'answers PENDING_REFERENCE with 202 and no balance (replay %p)',
    (replay) => {
      expect(
        presentApplyOutcome({
          type: 'RESULT',
          transaction: pendingReference(),
          idempotentReplay: replay,
        }),
      ).toEqual({
        status: 202,
        body: {
          transactionId: '0192f298-345e-7e38-af88-e43f851a819d',
          status: 'PENDING_REFERENCE',
          idempotentReplay: replay,
        },
      });
    },
  );

  it('answers a FAILED replay with 422 and INFRASTRUCTURE_FAILURE, without balance', () => {
    expect(
      presentApplyOutcome({ type: 'RESULT', transaction: failed(), idempotentReplay: true }),
    ).toEqual({
      status: 422,
      body: {
        transactionId: '0192f298-345e-7e38-af88-e43f851a819d',
        status: 'FAILED',
        failureCode: 'INFRASTRUCTURE_FAILURE',
        idempotentReplay: true,
      },
    });
  });

  it('answers every recorded result below 500: a 5xx means no outcome was reached', () => {
    for (const build of [processed, rejected, playerMismatch, pendingReference, failed]) {
      const { status } = presentApplyOutcome({
        type: 'RESULT',
        transaction: build(),
        idempotentReplay: false,
      });
      expect(status).toBeLessThan(500);
    }
  });

  it('keeps the same status and body for a replay, except idempotentReplay', () => {
    for (const build of [processed, rejected, pendingReference, failed]) {
      const original = presentApplyOutcome({
        type: 'RESULT',
        transaction: build(),
        idempotentReplay: false,
      });
      const replay = presentApplyOutcome({
        type: 'RESULT',
        transaction: build(),
        idempotentReplay: true,
      });
      expect(replay.status).toBe(original.status);
      expect(replay.body).toEqual({
        ...(original.body as Record<string, unknown>),
        idempotentReplay: true,
      });
    }
  });

  it('refuses to present a PENDING transaction', () => {
    const pending = transaction({
      status: WagerTransactionStatus.Pending,
      observedBalance: undefined,
      processedAt: undefined,
    });
    expect(() =>
      presentApplyOutcome({ type: 'RESULT', transaction: pending, idempotentReplay: false }),
    ).toThrow(Error);
  });

  it.each([
    ['IDEMPOTENCY_CONFLICT', 409, 'IDEMPOTENCY_KEY_CONFLICT'],
    ['EXTERNAL_TRANSACTION_CONFLICT', 409, 'EXTERNAL_TRANSACTION_ID_CONFLICT'],
    ['WALLET_NOT_FOUND', 404, 'WALLET_NOT_FOUND'],
  ] as const)('answers %s with %p %s', (type, status, code) => {
    const result = presentApplyOutcome({ type });
    expect(result.status).toBe(status);
    expect(result.body).toEqual({
      code,
      message: expect.any(String),
    });
  });

  it.each(['DUPLICATE_DELIVERY', 'MESSAGE_ID_CONFLICT'] as const)(
    'treats %s, a queue-only outcome, as a programming error',
    (type) => {
      expect(() => presentApplyOutcome({ type })).toThrow(
        `${type} only happens on queue delivery, never over HTTP`,
      );
    },
  );
});

describe('presentTransaction', () => {
  it('answers 404 TRANSACTION_NOT_FOUND for no transaction', () => {
    const result = presentTransaction(undefined);
    expect(result).toEqual({
      status: 404,
      body: {
        code: 'TRANSACTION_NOT_FOUND',
        message: 'the transaction does not exist',
      },
    });
  });

  it('shows every field of a processed transaction, without key and hash', () => {
    const settled = transaction({
      kind: WagerTransactionKind.Win,
      referenceExternalTransactionId: 'transaction-100',
      referenceTransactionId: '0192f298-0000-7000-8000-000000000001',
    });
    const result = presentTransaction(settled);
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      transactionId: '0192f298-345e-7e38-af88-e43f851a819d',
      providerId: 'provider-a',
      externalTransactionId: 'transaction-123',
      playerId: 'player-1',
      walletId: '0192f291-27dd-7d3f-8071-5f8685deef37',
      roundId: 'round-987',
      gameId: 'fortune-chimp',
      kind: 'WIN',
      money: { amount: '25.00', currency: 'BRL' },
      referenceExternalTransactionId: 'transaction-100',
      referenceTransactionId: '0192f298-0000-7000-8000-000000000001',
      status: 'PROCESSED',
      balance: { amount: '975.00', currency: 'BRL' },
      attempts: 0,
      createdAt: '2026-11-27T10:00:00.000Z',
      processedAt: '2026-11-27T10:00:01.000Z',
    });
    const text = JSON.stringify(result.body);
    expect(text).not.toContain('idempotencyKey');
    expect(text).not.toContain('payloadHash');
  });

  it('omits absent fields instead of sending null', () => {
    const result = presentTransaction(pendingReference());
    const body = result.body as Record<string, unknown>;
    expect(body).toMatchObject({
      status: 'PENDING_REFERENCE',
      attempts: 0,
      nextAttemptAt: '2026-11-27T10:00:02.000Z',
    });
    for (const absent of ['referenceTransactionId', 'failureCode', 'balance', 'processedAt']) {
      expect(absent in body).toBe(false);
    }
    expect(Object.values(body)).not.toContain(null);
    expect(Object.values(body)).not.toContain(undefined);
  });

  it('shows money as strings, never as numbers', () => {
    const body = presentTransaction(processed()).body as Record<string, { amount: unknown }>;
    expect(typeof body.money?.amount).toBe('string');
    expect(typeof body.balance?.amount).toBe('string');
  });
});
