import { describe, expect, it } from 'bun:test';
import { Money } from '../shared/money.ts';
import { REFERENCE_RETRY_MAX_ATTEMPTS } from '../wagering/application/retry-pending-references.contract.ts';
import { WagerTransaction } from '../wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../wagering/domain/wager-transaction-kind.ts';
import { DEFAULT_WORKERS_OPTIONS } from './workers.options.ts';

const START = new Date('2026-11-27T12:00:00.000Z');

/**
 * Walks a waiting REFUND through the retry limit, evaluating it at the instant it is due each
 * time. Returns the seconds since the wait started at which each evaluation happens, ending with
 * the evaluation that finds the limit exhausted.
 */
function evaluationInstantsSeconds(maxAttempts: number): number[] {
  const tx = WagerTransaction.create({
    id: 'tx-1',
    providerId: 'provider-a',
    externalTransactionId: 'refund-1',
    idempotencyKey: 'provider-a:refund-1',
    payloadHash: 'a'.repeat(64),
    walletId: 'wallet-1',
    playerId: 'player-1',
    roundId: 'round-1',
    gameId: 'game-1',
    kind: WagerTransactionKind.Refund,
    money: Money.from({ amount: '1.00', currency: 'BRL' }),
    referenceExternalTransactionId: 'bet-1',
    createdAt: START,
  });
  tx.markPendingReference(START);
  const instants: number[] = [];
  for (;;) {
    const dueAt = tx.nextAttemptAt;
    if (dueAt === undefined) {
      throw new Error('a waiting transaction must have a next attempt');
    }
    instants.push((dueAt.getTime() - START.getTime()) / 1000);
    if (tx.hasExhaustedReferenceAttempts(maxAttempts)) {
      return instants;
    }
    tx.scheduleReferenceRetry(dueAt);
  }
}

describe('production limits of the pending reference worker', () => {
  it('retries 10 times, and the worker is configured with that limit', () => {
    expect(REFERENCE_RETRY_MAX_ATTEMPTS).toBe(10);
    expect(DEFAULT_WORKERS_OPTIONS.pendingReferences.maxAttempts).toBe(10);
  });

  it('follows the documented schedule: 11 evaluations over about 18.5 minutes', () => {
    const instants = evaluationInstantsSeconds(
      DEFAULT_WORKERS_OPTIONS.pendingReferences.maxAttempts,
    );
    expect(instants).toEqual([1, 3, 7, 15, 31, 63, 127, 255, 511, 811, 1111]);
    expect((instants.at(-1) ?? 0) / 60).toBeCloseTo(18.5, 1);
  });

  it('caps the wait between evaluations at 300 seconds', () => {
    const instants = evaluationInstantsSeconds(
      DEFAULT_WORKERS_OPTIONS.pendingReferences.maxAttempts,
    );
    const waits = instants.slice(1).map((at, index) => at - (instants[index] ?? 0));
    expect(waits).toEqual([2, 4, 8, 16, 32, 64, 128, 256, 300, 300]);
    expect(Math.max(...waits)).toBe(300);
  });
});
