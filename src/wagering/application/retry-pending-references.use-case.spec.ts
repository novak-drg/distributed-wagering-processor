import { describe, expect, it } from 'bun:test';
import type { OutboxRepository } from '../../messaging/domain/outbox-repository.ts';
import type { ApplicationLogger } from '../../shared/application-logger.ts';
import { PersistenceError, TransientFailureError } from '../../shared/errors.ts';
import type { IdGenerator } from '../../shared/id-generator.ts';
import type { CounterName, HistogramName, MetricLabels, Metrics } from '../../shared/metrics.ts';
import type { TransactionRunner } from '../../shared/transaction-runner.ts';
import type { WalletRepository } from '../../wallet/domain/wallet-repository.ts';
import type { WagerTransactionRepository } from '../domain/wager-transaction-repository.ts';
import type { RetryPendingReferencesOptions } from './retry-pending-references.contract.ts';
import { RetryPendingReferencesUseCase } from './retry-pending-references.use-case.ts';

const NOW = new Date('2026-11-27T12:00:00.000Z');

/** An object whose every method records its call and throws. */
function untouchable<T>(name: string, calls: string[]): T {
  return new Proxy(
    {},
    {
      get: (_target, property) => () => {
        calls.push(`${name}.${String(property)}`);
        throw new Error(`${name} was called`);
      },
    },
  ) as T;
}

interface Recorded {
  readonly name: CounterName | HistogramName;
  readonly labels?: MetricLabels;
}

/** Records every metric call, in order. */
class RecordingMetrics implements Metrics {
  readonly recorded: Recorded[] = [];

  increment(name: CounterName, labels?: MetricLabels): void {
    this.recorded.push({ name, labels });
  }

  observe(name: HistogramName, _value: number, labels?: MetricLabels): void {
    this.recorded.push({ name, labels });
  }
}

interface Built {
  useCase: RetryPendingReferencesUseCase;
  calls: string[];
  metrics: RecordingMetrics;
}

/** Only the runner and findDuePendingReferences answer; every other port fails when touched. */
function build(
  findDue: WagerTransactionRepository['findDuePendingReferences'],
  options: RetryPendingReferencesOptions = { maxAttempts: 10, batchSize: 20 },
): Built {
  const calls: string[] = [];
  const metrics = new RecordingMetrics();
  const runner: TransactionRunner = { run: (work) => work() };
  const transactions = new Proxy(untouchable<WagerTransactionRepository>('transactions', calls), {
    get: (target, property, receiver) =>
      property === 'findDuePendingReferences' ? findDue : Reflect.get(target, property, receiver),
  });
  const useCase = new RetryPendingReferencesUseCase(
    runner,
    untouchable<WalletRepository>('wallets', calls),
    transactions,
    untouchable<OutboxRepository>('outbox', calls),
    { now: () => new Date(NOW) },
    untouchable<IdGenerator>('ids', calls),
    metrics,
    untouchable<ApplicationLogger>('logger', calls),
    options,
  );
  return { useCase, calls, metrics };
}

describe('RetryPendingReferencesUseCase options', () => {
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    'refuses maxAttempts %p with RangeError',
    (maxAttempts) => {
      expect(() => build(async () => [], { maxAttempts, batchSize: 20 })).toThrow(
        new RangeError('maxAttempts must be an integer of at least 1'),
      );
    },
  );

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    'refuses batchSize %p with RangeError',
    (batchSize) => {
      expect(() => build(async () => [], { maxAttempts: 10, batchSize })).toThrow(
        new RangeError('batchSize must be an integer of at least 1'),
      );
    },
  );

  it('touches no port when it is built', () => {
    const { calls } = build(async () => []);

    expect(calls).toEqual([]);
  });
});

describe('RetryPendingReferencesUseCase.runOnce', () => {
  it('reads the due transactions at the current instant, at most batchSize of them', async () => {
    const reads: [Date, number][] = [];
    const { useCase, calls, metrics } = build(
      async (now, limit) => {
        reads.push([now, limit]);
        return [];
      },
      { maxAttempts: 2, batchSize: 7 },
    );

    const report = await useCase.runOnce();

    expect(reads).toEqual([[NOW, 7]]);
    expect(report).toEqual({
      examined: 0,
      processed: 0,
      rejected: 0,
      rescheduled: 0,
      failed: 0,
      skipped: 0,
    });
    expect(calls).toEqual([]);
    expect(metrics.recorded).toEqual([]);
  });

  it('counts a transient failure of the read and throws the same error', async () => {
    const failure = new TransientFailureError('CONNECTION', 'ECONNREFUSED');
    const { useCase, calls, metrics } = build(async () => {
      throw failure;
    });

    await expect(useCase.runOnce()).rejects.toBe(failure);
    expect(metrics.recorded).toEqual([
      { name: 'transient_failures_total', labels: { reason: 'CONNECTION' } },
    ]);
    expect(calls).toEqual([]);
  });

  it('throws any other failure of the read as it is, without counting it', async () => {
    const failure = new PersistenceError({ code: '42P01' });
    const { useCase, calls, metrics } = build(async () => {
      throw failure;
    });

    await expect(useCase.runOnce()).rejects.toBe(failure);
    expect(metrics.recorded).toEqual([]);
    expect(calls).toEqual([]);
  });
});
