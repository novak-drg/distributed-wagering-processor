import { describe, expect, it } from 'bun:test';
import type { OutboxRepository } from '../../messaging/domain/outbox-repository.ts';
import type { ApplicationLogger, LogFields } from '../../shared/application-logger.ts';
import { PersistenceError, TransientFailureError } from '../../shared/errors.ts';
import type { IdGenerator } from '../../shared/id-generator.ts';
import type { CounterName, HistogramName, MetricLabels, Metrics } from '../../shared/metrics.ts';
import { Money } from '../../shared/money.ts';
import type { TransactionRunner } from '../../shared/transaction-runner.ts';
import { Wallet } from '../../wallet/domain/wallet.ts';
import type { WalletRepository } from '../../wallet/domain/wallet-repository.ts';
import { WagerTransaction } from '../domain/wager-transaction.ts';
import { WagerTransactionKind } from '../domain/wager-transaction-kind.ts';
import type {
  DuePendingReferencesFilter,
  WagerTransactionRepository,
} from '../domain/wager-transaction-repository.ts';
import {
  PendingReferencesStalledError,
  type RetryPendingReferencesOptions,
} from './retry-pending-references.contract.ts';
import {
  LOCKED_WALLET_WINDOW_MS,
  RetryPendingReferencesUseCase,
} from './retry-pending-references.use-case.ts';

const NOW = new Date('2026-11-27T12:00:00.000Z');
const WALLET_A = '0192f291-27dd-7d3f-8071-5f8685deef37';
const WALLET_B = '0192f291-27dd-7d3f-8071-5f8685deef38';

/** A REFUND waiting for its reference since a minute before NOW, so it is due. */
function waiting(id: string, walletId = WALLET_A): WagerTransaction {
  const tx = WagerTransaction.create({
    id,
    providerId: 'provider-a',
    externalTransactionId: `refund-${id}`,
    idempotencyKey: `provider-a:refund-${id}`,
    payloadHash: 'a'.repeat(64),
    walletId,
    playerId: 'player-1',
    roundId: 'round-1',
    gameId: 'game-1',
    kind: WagerTransactionKind.Refund,
    money: Money.from({ amount: '1.00', currency: 'BRL' }),
    referenceExternalTransactionId: `bet-${id}`,
    createdAt: new Date(NOW.getTime() - 60_000),
  });
  tx.markPendingReference(new Date(NOW.getTime() - 60_000));
  return tx;
}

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
  const useCase = new RetryPendingReferencesUseCase({
    runner,
    wallets: untouchable<WalletRepository>('wallets', calls),
    transactions,
    outbox: untouchable<OutboxRepository>('outbox', calls),
    clock: { now: () => new Date(NOW) },
    ids: untouchable<IdGenerator>('ids', calls),
    metrics,
    logger: untouchable<ApplicationLogger>('logger', calls),
    options,
  });
  return { useCase, calls, metrics };
}

interface Pass {
  useCase: RetryPendingReferencesUseCase;
  /** `level:message:transactionId:step:reason` of every log line, in order. */
  lines: string[];
  metrics: RecordingMetrics;
  /** The port calls of the pass, in order: `claim:<id>`, `lock:<A|B>`, `reread:<id>`, `update:<id>`. */
  calls: string[];
}

/** The due REFUNDs of buildPass: tx-1 and tx-3 of wallet A, tx-2 of wallet B, in that order. */
const PASS_WALLETS: Readonly<Record<string, string>> = {
  'tx-1': WALLET_A,
  'tx-2': WALLET_B,
  'tx-3': WALLET_A,
};

/**
 * A pass over three due REFUNDs whose references never arrived (PASS_WALLETS). The wallet lock fails
 * with `lockFailures`, one per call, then succeeds; the claim succeeds except for `heldIds`, or as
 * `claim` answers.
 */
function buildPass(
  lockFailures: unknown[],
  heldIds: readonly string[] = [],
  claim: (id: string) => boolean = (id) => !heldIds.includes(id),
): Pass {
  const walletNames = new Map([
    [WALLET_A, 'A'],
    [WALLET_B, 'B'],
  ]);
  const lines: string[] = [];
  const keep =
    (level: string) =>
    (fields: LogFields, message: string): void => {
      const { transactionId, step, reason } = fields;
      lines.push(`${level}:${message}:${String(transactionId)}:${String(step)}:${String(reason)}`);
    };
  const calls: string[] = [];
  const metrics = new RecordingMetrics();
  const useCase = new RetryPendingReferencesUseCase({
    runner: { run: (work) => work() },
    wallets: {
      lockById: async (id: string) => {
        calls.push(`lock:${walletNames.get(id)}`);
        const failure = lockFailures.shift();
        if (failure !== undefined) {
          throw failure;
        }
        return Wallet.open({ id, playerId: 'player-1', initialBalance: Money.zero('BRL'), at: NOW })
          .wallet;
      },
    } as unknown as WalletRepository,
    transactions: {
      findDuePendingReferences: async () =>
        Object.entries(PASS_WALLETS).map(([id, walletId]) => waiting(id, walletId)),
      claimPendingReference: async (id: string) => {
        calls.push(`claim:${id}`);
        return claim(id);
      },
      findById: async (id: string) => {
        calls.push(`reread:${id}`);
        return waiting(id, PASS_WALLETS[id]);
      },
      findByProviderAndExternalId: async () => undefined,
      update: async (tx: WagerTransaction) => {
        calls.push(`update:${tx.id}`);
      },
    } as unknown as WagerTransactionRepository,
    outbox: untouchable<OutboxRepository>('outbox', calls),
    clock: { now: () => new Date(NOW) },
    ids: { next: () => 'correlation-1' },
    metrics,
    logger: { debug: keep('debug'), info: keep('info'), warn: keep('warn'), error: keep('error') },
    options: { maxAttempts: 10, batchSize: 3 },
  });
  return { useCase, lines, metrics, calls };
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

  it('throws PendingReferencesStalledError when not one due transaction could be recorded', async () => {
    // Two wallets: a transaction not recorded holds the later ones of its own wallet back.
    const due = [waiting('tx-1', WALLET_A), waiting('tx-2', WALLET_B)];
    const lines: string[] = [];
    const logger: ApplicationLogger = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (fields, message) => {
        lines.push(`${message}:${String(fields.transactionId)}:${String(fields.step)}`);
      },
    };
    const metrics = new RecordingMetrics();
    const useCase = new RetryPendingReferencesUseCase({
      runner: { run: (work) => work() },
      wallets: {
        lockById: async () => {
          throw new PersistenceError({ code: 'XX000' });
        },
      } as unknown as WalletRepository,
      transactions: {
        findDuePendingReferences: async () => due,
        claimPendingReference: async () => true,
      } as unknown as WagerTransactionRepository,
      outbox: untouchable<OutboxRepository>('outbox', []),
      clock: { now: () => new Date(NOW) },
      ids: { next: () => 'correlation-1' },
      metrics,
      logger,
      options: { maxAttempts: 10, batchSize: 2 },
    });

    const failure = await useCase.runOnce().then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(PendingReferencesStalledError);
    expect(failure).toMatchObject({
      name: 'PendingReferencesStalledError',
      message: 'no due pending reference could be recorded',
    });
    expect(lines).toEqual([
      'pending reference resolution failed:tx-1:SETTLE',
      'pending reference resolution failed:tx-1:RECOVER',
      'pending reference resolution failed:tx-2:SETTLE',
      'pending reference resolution failed:tx-2:RECOVER',
    ]);
    expect(metrics.recorded).toEqual([]);
  });

  it('returns a pass in which every due transaction was skipped, without PendingReferencesStalledError', async () => {
    const due = [waiting('tx-1'), waiting('tx-2')];
    // Another instance retried both before this one got the wallet lock: no longer due on re-read.
    const rereadOf = (id: string): WagerTransaction => {
      const tx = waiting(id);
      tx.scheduleReferenceRetry(NOW);
      return tx;
    };
    const { wallet } = Wallet.open({
      id: '0192f291-27dd-7d3f-8071-5f8685deef37',
      playerId: 'player-1',
      initialBalance: Money.zero('BRL'),
      at: NOW,
    });
    const lines: string[] = [];
    const keep =
      (level: string) =>
      (fields: LogFields, message: string): void => {
        lines.push(`${level}:${message}:${String(fields.transactionId)}:${String(fields.outcome)}`);
      };
    const logger: ApplicationLogger = {
      debug: keep('debug'),
      info: keep('info'),
      warn: keep('warn'),
      error: keep('error'),
    };
    const metrics = new RecordingMetrics();
    const calls: string[] = [];
    const useCase = new RetryPendingReferencesUseCase({
      runner: { run: (work) => work() },
      wallets: { lockById: async () => wallet } as unknown as WalletRepository,
      transactions: {
        findDuePendingReferences: async () => due,
        claimPendingReference: async () => true,
        findById: async (id: string) => rereadOf(id),
      } as unknown as WagerTransactionRepository,
      outbox: untouchable<OutboxRepository>('outbox', calls),
      clock: { now: () => new Date(NOW) },
      ids: { next: () => 'correlation-1' },
      metrics,
      logger,
      options: { maxAttempts: 10, batchSize: 2 },
    });

    const report = await useCase.runOnce();

    expect(report).toEqual({
      examined: 2,
      processed: 0,
      rejected: 0,
      rescheduled: 0,
      failed: 0,
      skipped: 2,
    });
    expect(lines).toEqual([
      'debug:pending reference handled:tx-1:SKIPPED',
      'debug:pending reference handled:tx-2:SKIPPED',
    ]);
    expect(metrics.recorded).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('skips a transaction another instance holds, without its wallet lock, and leaves the rest of that wallet to the next pass', async () => {
    const { useCase, lines, metrics, calls } = buildPass([], ['tx-1']);

    const report = await useCase.runOnce();

    // tx-3 may reference tx-1, which the other instance may not have resolved yet.
    expect(report).toEqual({
      examined: 2,
      processed: 0,
      rejected: 0,
      rescheduled: 1,
      failed: 0,
      skipped: 1,
    });
    expect(calls).toEqual(['claim:tx-1', 'claim:tx-2', 'lock:B', 'reread:tx-2', 'update:tx-2']);
    expect(lines).toEqual([
      'debug:pending reference handled:tx-1:undefined:undefined',
      'info:pending reference handled:tx-2:undefined:undefined',
    ]);
    expect(metrics.recorded).toEqual([
      { name: 'pending_reference_retries_total', labels: undefined },
    ]);
  });

  it('leaves the rest of the wallet to the next pass when a transaction could not be recorded, and goes on with the other wallets', async () => {
    // Both runs of tx-1 fail with an error a new run would not fix; tx-3 of the same wallet may
    // reference it, tx-2 of the other wallet does not.
    const { useCase, lines, calls } = buildPass([
      new PersistenceError({ code: 'XX000' }),
      new PersistenceError({ code: 'XX000' }),
    ]);

    const report = await useCase.runOnce();

    expect(report).toEqual({
      examined: 2,
      processed: 0,
      rejected: 0,
      rescheduled: 1,
      failed: 0,
      skipped: 0,
    });
    expect(calls).toEqual([
      'claim:tx-1',
      'lock:A',
      'claim:tx-1',
      'lock:A',
      'claim:tx-2',
      'lock:B',
      'reread:tx-2',
      'update:tx-2',
    ]);
    expect(lines).toEqual([
      'error:pending reference resolution failed:tx-1:SETTLE:undefined',
      'error:pending reference resolution failed:tx-1:RECOVER:undefined',
      'info:pending reference handled:tx-2:undefined:undefined',
    ]);
  });

  it('leaves the rest of the wallet to the next pass when the recovery finds the transaction held', async () => {
    const claims = new Map([['tx-1', [true, false]]]);
    const { useCase, lines, calls } = buildPass(
      [new PersistenceError({ code: 'XX000' })],
      [],
      (id) => claims.get(id)?.shift() ?? true,
    );

    const report = await useCase.runOnce();

    expect(report).toMatchObject({ examined: 2, rescheduled: 1, skipped: 1 });
    expect(calls).toEqual([
      'claim:tx-1',
      'lock:A',
      'claim:tx-1',
      'claim:tx-2',
      'lock:B',
      'reread:tx-2',
      'update:tx-2',
    ]);
    expect(lines).toEqual([
      'error:pending reference resolution failed:tx-1:SETTLE:undefined',
      'debug:pending reference handled:tx-1:undefined:undefined',
      'info:pending reference handled:tx-2:undefined:undefined',
    ]);
  });

  it.each(['LOCK_TIMEOUT', 'DEADLOCK', 'SERIALIZATION_FAILURE'] as const)(
    'leaves a transaction whose run meets %s due, unchanged, with the rest of its wallet, and goes on with the other wallets',
    async (reason) => {
      const failure = new TransientFailureError(reason, 'SQLSTATE');
      const { useCase, lines, metrics, calls } = buildPass([failure]);

      const report = await useCase.runOnce();

      expect(report).toEqual({
        examined: 2,
        processed: 0,
        rejected: 0,
        rescheduled: 1,
        failed: 0,
        skipped: 0,
      });
      // One run for the first one: no recovery, nothing written, no attempt counted; tx-3 of the
      // same wallet is not evaluated.
      expect(calls).toEqual([
        'claim:tx-1',
        'lock:A',
        'claim:tx-2',
        'lock:B',
        'reread:tx-2',
        'update:tx-2',
      ]);
      expect(lines).toEqual([
        `warn:pending reference resolution deferred:tx-1:SETTLE:${reason}`,
        'info:pending reference handled:tx-2:undefined:undefined',
      ]);
      expect(metrics.recorded).toEqual([
        { name: 'transient_failures_total', labels: { reason } },
        { name: 'pending_reference_retries_total', labels: undefined },
      ]);
    },
  );

  it('leaves a transaction whose recovery meets a lock timeout due, with the rest of its wallet, and goes on with the other wallets', async () => {
    const lockTimeout = new TransientFailureError('LOCK_TIMEOUT', '55P03');
    const { useCase, lines, metrics, calls } = buildPass([
      new PersistenceError({ code: 'XX000' }),
      lockTimeout,
    ]);

    const report = await useCase.runOnce();

    expect(report).toMatchObject({ examined: 2, rescheduled: 1 });
    expect(calls).toEqual([
      'claim:tx-1',
      'lock:A',
      'claim:tx-1',
      'lock:A',
      'claim:tx-2',
      'lock:B',
      'reread:tx-2',
      'update:tx-2',
    ]);
    expect(lines).toEqual([
      'error:pending reference resolution failed:tx-1:SETTLE:undefined',
      'warn:pending reference resolution deferred:tx-1:RECOVER:LOCK_TIMEOUT',
      'info:pending reference handled:tx-2:undefined:undefined',
    ]);
    expect(metrics.recorded[0]).toEqual({
      name: 'transient_failures_total',
      labels: { reason: 'LOCK_TIMEOUT' },
    });
  });

  it('evaluates no other candidate once the stop is requested, and does not count as stalled', async () => {
    const stop = new AbortController();
    const lockTimeout = new TransientFailureError('LOCK_TIMEOUT', '55P03');
    // The stop arrives while the first candidate is in progress.
    const { useCase, calls } = buildPass([lockTimeout], [], (id) => {
      if (id === 'tx-1') {
        stop.abort();
      }
      return true;
    });

    const report = await useCase.runOnce(stop.signal);

    expect(report).toEqual({
      examined: 1,
      processed: 0,
      rejected: 0,
      rescheduled: 0,
      failed: 0,
      skipped: 0,
    });
    expect(calls).toEqual(['claim:tx-1', 'lock:A']);
  });

  it('throws PendingReferencesStalledError when every candidate it evaluated was put off', async () => {
    const lockTimeout = new TransientFailureError('LOCK_TIMEOUT', '55P03');
    const { useCase, calls } = buildPass([lockTimeout, lockTimeout]);

    await expect(useCase.runOnce()).rejects.toBeInstanceOf(PendingReferencesStalledError);
    expect(calls).toEqual(['claim:tx-1', 'lock:A', 'claim:tx-2', 'lock:B']);
  });

  it.each([
    'CONNECTION',
    'POOL_EXHAUSTED',
    'DATABASE_UNAVAILABLE',
    'TOO_MANY_CONNECTIONS',
    'STATEMENT_TIMEOUT',
    'IDLE_IN_TRANSACTION_TIMEOUT',
  ] as const)(
    'stops the pass at %s with the same error, before the next transaction',
    async (reason) => {
      const failure = new TransientFailureError(reason, 'CODE');
      const { useCase, lines, metrics, calls } = buildPass([failure]);

      await expect(useCase.runOnce()).rejects.toBe(failure);

      expect(calls).toEqual(['claim:tx-1', 'lock:A']);
      expect(lines).toEqual([]);
      expect(metrics.recorded).toEqual([{ name: 'transient_failures_total', labels: { reason } }]);
    },
  );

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

interface LastAttempt {
  useCase: RetryPendingReferencesUseCase;
  /** `status:attempts:failureCode` of every update, in order. */
  updates: string[];
  /** The event types written to the outbox, in order. */
  events: string[];
}

/**
 * A pass over one ROLLBACK at its last attempt (a limit of one retry, already spent) whose reference
 * is the WIN `reference`, or not stored yet without one.
 */
function lastAttempt(reference: WagerTransaction | undefined): LastAttempt {
  const rollbackAtLastAttempt = (): WagerTransaction => {
    const tx = WagerTransaction.create({
      id: 'rollback-1',
      providerId: 'provider-a',
      externalTransactionId: 'rollback-1',
      idempotencyKey: 'provider-a:rollback-1',
      payloadHash: 'a'.repeat(64),
      walletId: WALLET_A,
      playerId: 'player-1',
      roundId: 'round-1',
      gameId: 'game-1',
      kind: WagerTransactionKind.Rollback,
      money: Money.from({ amount: '1.00', currency: 'BRL' }),
      referenceExternalTransactionId: 'win-1',
      createdAt: new Date(NOW.getTime() - 60_000),
    });
    tx.markPendingReference(new Date(NOW.getTime() - 60_000));
    // Due at NOW again: 2 s after this retry.
    tx.scheduleReferenceRetry(new Date(NOW.getTime() - 2_000));
    return tx;
  };
  const updates: string[] = [];
  const events: string[] = [];
  const quiet = (): void => {};
  let sequence = 0;
  const useCase = new RetryPendingReferencesUseCase({
    runner: { run: (work) => work() },
    wallets: {
      lockById: async (id: string) =>
        Wallet.open({ id, playerId: 'player-1', initialBalance: Money.zero('BRL'), at: NOW })
          .wallet,
    } as unknown as WalletRepository,
    transactions: {
      findDuePendingReferences: async () => [rollbackAtLastAttempt()],
      claimPendingReference: async () => true,
      findById: async () => rollbackAtLastAttempt(),
      findByProviderAndExternalId: async () => reference,
      findReversalState: async () => 'NONE',
      update: async (tx: WagerTransaction) => {
        updates.push(`${tx.status}:${tx.attempts}:${String(tx.failureCode)}`);
      },
    } as unknown as WagerTransactionRepository,
    outbox: {
      insertAll: async (messages: readonly { eventType: string }[]) => {
        events.push(...messages.map((message) => message.eventType));
      },
    } as unknown as OutboxRepository,
    clock: { now: () => new Date(NOW) },
    ids: {
      next: () => {
        sequence += 1;
        return `id-${sequence}`;
      },
    },
    metrics: new RecordingMetrics(),
    logger: { debug: quiet, info: quiet, warn: quiet, error: quiet },
    options: { maxAttempts: 1, batchSize: 1 },
  });
  return { useCase, updates, events };
}

describe('RetryPendingReferencesUseCase at the retry limit', () => {
  it('rejects a transaction whose reference is still not stored as REFERENCE_NOT_FOUND', async () => {
    const { useCase, updates, events } = lastAttempt(undefined);

    expect(await useCase.runOnce()).toMatchObject({ examined: 1, rejected: 1 });
    expect(updates).toEqual(['REJECTED:1:REFERENCE_NOT_FOUND']);
    expect(events).toEqual(['WagerTransactionRejected']);
  });

  it('waits again, without an event, for a reference stored and still waiting', async () => {
    const win = WagerTransaction.create({
      id: 'win-tx-1',
      providerId: 'provider-a',
      externalTransactionId: 'win-1',
      idempotencyKey: 'provider-a:win-1',
      payloadHash: 'b'.repeat(64),
      walletId: WALLET_A,
      playerId: 'player-1',
      roundId: 'round-1',
      gameId: 'game-1',
      kind: WagerTransactionKind.Win,
      money: Money.from({ amount: '1.00', currency: 'BRL' }),
      referenceExternalTransactionId: 'bet-1',
      createdAt: new Date(NOW.getTime() - 50_000),
    });
    win.markPendingReference(new Date(NOW.getTime() - 50_000));
    const { useCase, updates, events } = lastAttempt(win);

    expect(await useCase.runOnce()).toMatchObject({ examined: 1, rescheduled: 1, rejected: 0 });
    expect(updates).toEqual(['PENDING_REFERENCE:2:undefined']);
    expect(events).toEqual([]);
  });
});

interface WindowPasses {
  useCase: RetryPendingReferencesUseCase;
  /** The wallets each read was asked to leave out while locked, one entry per pass. */
  reads: (readonly string[] | undefined)[];
  /** Moves the clock. */
  setNow(instant: Date): void;
}

/**
 * Passes over tx-1 of wallet A and tx-2 of wallet B, two due REFUNDs whose references never
 * arrived. The lock of wallet A fails with `lockFailures`, one per call, then succeeds.
 */
function windowPasses(lockFailures: unknown[]): WindowPasses {
  const walletOf: Readonly<Record<string, string>> = { 'tx-1': WALLET_A, 'tx-2': WALLET_B };
  const reads: (readonly string[] | undefined)[] = [];
  let now = NOW;
  const quiet = (): void => {};
  const useCase = new RetryPendingReferencesUseCase({
    runner: { run: (work) => work() },
    wallets: {
      lockById: async (id: string) => {
        const failure = id === WALLET_A ? lockFailures.shift() : undefined;
        if (failure !== undefined) {
          throw failure;
        }
        return Wallet.open({ id, playerId: 'player-1', initialBalance: Money.zero('BRL'), at: NOW })
          .wallet;
      },
    } as unknown as WalletRepository,
    transactions: {
      findDuePendingReferences: async (
        _now: Date,
        _limit: number,
        filter?: DuePendingReferencesFilter,
      ) => {
        reads.push(filter?.skipWhileLocked);
        return Object.entries(walletOf).map(([id, walletId]) => waiting(id, walletId));
      },
      claimPendingReference: async () => true,
      findById: async (id: string) => waiting(id, walletOf[id]),
      findByProviderAndExternalId: async () => undefined,
      update: async () => {},
    } as unknown as WagerTransactionRepository,
    outbox: untouchable<OutboxRepository>('outbox', []),
    clock: { now: () => new Date(now) },
    ids: { next: () => 'correlation-1' },
    metrics: new RecordingMetrics(),
    logger: { debug: quiet, info: quiet, warn: quiet, error: quiet },
    options: { maxAttempts: 10, batchSize: 2 },
  });
  return {
    useCase,
    reads,
    setNow: (instant) => {
      now = instant;
    },
  };
}

describe('RetryPendingReferencesUseCase after a lock wait ran out', () => {
  const lockTimeout = new TransientFailureError('LOCK_TIMEOUT', '55P03');

  it('has the next reads leave the wallet out while it is locked, until its window ends', async () => {
    const { useCase, reads, setNow } = windowPasses([lockTimeout]);

    expect(await useCase.runOnce()).toMatchObject({ examined: 2, rescheduled: 1 });
    // Whether the wallet is still locked is for the read to find out; this one says it is free.
    expect(await useCase.runOnce()).toMatchObject({ examined: 2, rescheduled: 2 });
    setNow(new Date(NOW.getTime() + LOCKED_WALLET_WINDOW_MS - 1));
    await useCase.runOnce();
    setNow(new Date(NOW.getTime() + LOCKED_WALLET_WINDOW_MS));
    await useCase.runOnce();
    await useCase.runOnce();

    expect(reads).toEqual([[], [WALLET_A], [WALLET_A], [], []]);
  });

  it('starts the window again when the wait runs out again after it', async () => {
    const { useCase, reads, setNow } = windowPasses([lockTimeout, lockTimeout]);

    await useCase.runOnce();
    // The window has ended: this read leaves nothing out, and the wait runs out again.
    setNow(new Date(NOW.getTime() + LOCKED_WALLET_WINDOW_MS));
    await useCase.runOnce();
    setNow(new Date(NOW.getTime() + 2 * LOCKED_WALLET_WINDOW_MS - 1));
    await useCase.runOnce();

    expect(reads).toEqual([[], [], [WALLET_A]]);
  });

  it('has the next reads leave the wallet out when the wait of the recovery ran out', async () => {
    const { useCase, reads } = windowPasses([new PersistenceError({ code: 'XX000' }), lockTimeout]);

    await useCase.runOnce();
    await useCase.runOnce();

    expect(reads).toEqual([[], [WALLET_A]]);
  });

  it.each(['DEADLOCK', 'SERIALIZATION_FAILURE'] as const)(
    'leaves out no wallet after %s, which ends no lock wait',
    async (reason) => {
      const { useCase, reads } = windowPasses([new TransientFailureError(reason, 'SQLSTATE')]);

      await useCase.runOnce();
      await useCase.runOnce();

      expect(reads).toEqual([[], []]);
    },
  );
});
