import { describe, expect, it } from 'bun:test';
import {
  BalanceLimitExceededError,
  InvalidCommandError,
  PersistenceError,
  TransientFailureError,
  type TransientFailureReason,
} from '../../shared/errors.ts';
import { Money } from '../../shared/money.ts';
import type { ApplyWagerTransactionOutcome } from '../application/apply-wager-transaction.contract.ts';
import { FailureCode } from '../domain/failure-code.ts';
import { WagerTransaction } from '../domain/wager-transaction.ts';
import { WagerTransactionKind } from '../domain/wager-transaction-kind.ts';
import { WagerTransactionStatus } from '../domain/wager-transaction-status.ts';
import { dispositionForError, dispositionForOutcome } from './message-disposition.ts';

const MESSAGE_ID = 'msg-123';
const AT = new Date('2026-11-27T12:00:00.000Z');

function transaction(status: WagerTransactionStatus, failureCode?: FailureCode): WagerTransaction {
  return WagerTransaction.rehydrate({
    id: '0192f291-0000-7000-8000-000000000001',
    providerId: 'provider-a',
    externalTransactionId: 'transaction-123',
    idempotencyKey: 'provider-a:transaction-123',
    payloadHash: 'a'.repeat(64),
    walletId: '0192f291-27dd-7d3f-8071-5f8685deef37',
    playerId: 'player-1',
    roundId: 'round-987',
    gameId: 'fortune-chimp',
    kind: WagerTransactionKind.Bet,
    money: Money.from({ amount: '25.00', currency: 'BRL' }),
    createdAt: AT,
    status,
    failureCode,
    attempts: 0,
  });
}

function result(tx: WagerTransaction, idempotentReplay = false): ApplyWagerTransactionOutcome {
  return { type: 'RESULT', transaction: tx, idempotentReplay };
}

describe('dispositionForOutcome', () => {
  it('acks a processed transaction, new or replayed', () => {
    for (const replay of [false, true]) {
      expect(
        dispositionForOutcome(
          result(transaction(WagerTransactionStatus.Processed), replay),
          MESSAGE_ID,
        ),
      ).toEqual({ action: 'ACK', reason: 'PROCESSED', messageId: MESSAGE_ID });
    }
  });

  it('acks a rejected transaction whatever its failure code', () => {
    for (const code of [
      FailureCode.InsufficientFunds,
      FailureCode.BalanceLimitExceeded,
      FailureCode.ReferenceMismatch,
    ]) {
      expect(
        dispositionForOutcome(
          result(transaction(WagerTransactionStatus.Rejected, code)),
          MESSAGE_ID,
        ),
      ).toEqual({ action: 'ACK', reason: 'REJECTED', messageId: MESSAGE_ID });
    }
  });

  it('acks a transaction waiting for its reference', () => {
    expect(
      dispositionForOutcome(
        result(transaction(WagerTransactionStatus.PendingReference)),
        MESSAGE_ID,
      ),
    ).toEqual({ action: 'ACK', reason: 'PENDING_REFERENCE', messageId: MESSAGE_ID });
  });

  it('acks a replayed FAILED transaction', () => {
    const failed = transaction(WagerTransactionStatus.Failed, FailureCode.InfrastructureFailure);

    expect(dispositionForOutcome(result(failed, true), MESSAGE_ID)).toEqual({
      action: 'ACK',
      reason: 'FAILED',
      messageId: MESSAGE_ID,
    });
  });

  it('acks a duplicate delivery', () => {
    expect(dispositionForOutcome({ type: 'DUPLICATE_DELIVERY' }, MESSAGE_ID)).toEqual({
      action: 'ACK',
      reason: 'DUPLICATE_DELIVERY',
      messageId: MESSAGE_ID,
    });
  });

  it('dead-letters the conflicts, the missing wallet and a reused messageId', () => {
    for (const type of [
      'IDEMPOTENCY_CONFLICT',
      'EXTERNAL_TRANSACTION_CONFLICT',
      'WALLET_NOT_FOUND',
      'MESSAGE_ID_CONFLICT',
    ] as const) {
      expect(dispositionForOutcome({ type }, MESSAGE_ID)).toEqual({
        action: 'DEAD_LETTER',
        reason: type,
        messageId: MESSAGE_ID,
      });
    }
  });
});

describe('dispositionForError', () => {
  it('dead-letters an invalid command with the domain message as detail', () => {
    expect(
      dispositionForError(new InvalidCommandError('BET does not take a reference'), MESSAGE_ID),
    ).toEqual({
      action: 'DEAD_LETTER',
      reason: 'INVALID_COMMAND',
      detail: 'BET does not take a reference',
      messageId: MESSAGE_ID,
    });
  });

  it('retries a transient failure with its reason and no detail', () => {
    const reasons: TransientFailureReason[] = [
      'LOCK_TIMEOUT',
      'CONNECTION',
      'SERIALIZATION_FAILURE',
      'DEADLOCK',
      'POOL_EXHAUSTED',
    ];
    for (const reason of reasons) {
      expect(dispositionForError(new TransientFailureError(reason, 'X0000'), MESSAGE_ID)).toEqual({
        action: 'RETRY',
        reason,
        messageId: MESSAGE_ID,
      });
    }
  });

  it('dead-letters a data or integrity error with its code and constraint', () => {
    expect(
      dispositionForError(
        new PersistenceError({ code: '23514', constraint: 'wallets_balance_check', table: 'w' }),
        MESSAGE_ID,
      ),
    ).toEqual({
      action: 'DEAD_LETTER',
      reason: 'PERSISTENCE_ERROR',
      detail: 'code 23514, constraint wallets_balance_check',
      messageId: MESSAGE_ID,
    });
    expect(dispositionForError(new PersistenceError({ code: '22003' }), MESSAGE_ID)).toEqual({
      action: 'DEAD_LETTER',
      reason: 'PERSISTENCE_ERROR',
      detail: 'code 22003',
      messageId: MESSAGE_ID,
    });
  });

  it('retries a database error of any other class', () => {
    for (const code of ['53100', '42P01', 'UNKNOWN', 'ECONNRESET']) {
      expect(dispositionForError(new PersistenceError({ code }), MESSAGE_ID)).toEqual({
        action: 'RETRY',
        reason: 'PERSISTENCE_ERROR',
        detail: `code ${code}`,
        messageId: MESSAGE_ID,
      });
    }
  });

  it('retries anything else as unexpected, naming only the error', () => {
    const cases: [unknown, string][] = [
      [new TypeError('secret-value'), 'TypeError'],
      [new BalanceLimitExceededError('secret-value'), 'BalanceLimitExceededError'],
      [new Error('secret-value'), 'Error'],
      ['secret-value', 'string'],
    ];
    for (const [error, name] of cases) {
      const disposition = dispositionForError(error, MESSAGE_ID);

      expect(disposition).toEqual({
        action: 'RETRY',
        reason: 'UNEXPECTED_ERROR',
        detail: name,
        messageId: MESSAGE_ID,
      });
      expect(JSON.stringify(disposition)).not.toContain('secret-value');
    }
  });
});
