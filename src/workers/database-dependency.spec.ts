import { describe, expect, it } from 'bun:test';
import type { TransientFailureReason } from '../shared/errors.ts';
import type { TransactionRunner } from '../shared/transaction-runner.ts';
import { databaseDependency } from './database-dependency.ts';

describe('databaseDependency', () => {
  const runner: TransactionRunner = { run: (work) => work() };

  it('calls the database down on every transient reason that is not a lock conflict', () => {
    const { isDown } = databaseDependency(runner);
    const down: TransientFailureReason[] = [
      'STATEMENT_TIMEOUT',
      'IDLE_IN_TRANSACTION_TIMEOUT',
      'CONNECTION',
      'DATABASE_UNAVAILABLE',
      'TOO_MANY_CONNECTIONS',
      'POOL_EXHAUSTED',
    ];

    expect(down.filter(isDown)).toEqual(down);
  });

  it('leaves lock conflicts, a handler bug and the other retries to the message', () => {
    const { isDown } = databaseDependency(runner);

    for (const reason of [
      'LOCK_TIMEOUT',
      'DEADLOCK',
      'SERIALIZATION_FAILURE',
      'UNEXPECTED_ERROR',
      'PERSISTENCE_ERROR',
      'DEAD_LETTER_SEND_FAILED',
      'IDENTITY_PROVIDER_UNAVAILABLE',
    ]) {
      expect(isDown(reason)).toBe(false);
    }
  });

  it('probes with an empty transaction of the runner, and fails as the runner fails', async () => {
    const runs: string[] = [];
    let failure: Error | undefined;
    const { probe } = databaseDependency({
      run: async (work) => {
        runs.push('run');
        if (failure !== undefined) {
          throw failure;
        }
        return work();
      },
    });

    await probe();
    failure = new Error('down');

    expect(runs).toEqual(['run']);
    await expect(probe()).rejects.toBe(failure);
  });
});
