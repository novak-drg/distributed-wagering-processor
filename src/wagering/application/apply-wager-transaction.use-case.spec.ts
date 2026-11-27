import { describe, expect, it } from 'bun:test';
import type { InboxRepository } from '../../messaging/domain/inbox-repository.ts';
import type { OutboxRepository } from '../../messaging/domain/outbox-repository.ts';
import type { ApplicationLogger } from '../../shared/application-logger.ts';
import { InvalidCommandError, TransientFailureError } from '../../shared/errors.ts';
import type { HistogramName, Metrics } from '../../shared/metrics.ts';
import { Money } from '../../shared/money.ts';
import type { TransactionRunner } from '../../shared/transaction-runner.ts';
import type { WalletRepository } from '../../wallet/domain/wallet-repository.ts';
import { WagerTransactionKind } from '../domain/wager-transaction-kind.ts';
import type { WagerTransactionRepository } from '../domain/wager-transaction-repository.ts';
import type { SubmitWagerTransactionCommand } from './apply-wager-transaction.contract.ts';
import { ApplyWagerTransactionUseCase } from './apply-wager-transaction.use-case.ts';

// Commands refused before any I/O: the ports below record every call and fail it, so a refused
// command must throw InvalidCommandError without touching any of them. Metrics only record.

const SECRET = 'secret-value-7731';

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

/** Metrics that record each call by name and never throw, as the real ones. */
function recordingMetrics(calls: string[], observed: [HistogramName, number][] = []): Metrics {
  return {
    increment: (name) => {
      calls.push(`metrics.increment:${name}`);
    },
    observe: (name, value) => {
      calls.push('metrics.observe');
      observed.push([name, value]);
    },
  };
}

function useCase(
  calls: string[],
  runner: TransactionRunner = untouchable<TransactionRunner>('runner', calls),
  observed: [HistogramName, number][] = [],
): ApplyWagerTransactionUseCase {
  let sequence = 0;
  return new ApplyWagerTransactionUseCase(
    runner,
    untouchable<WalletRepository>('wallets', calls),
    untouchable<WagerTransactionRepository>('transactions', calls),
    untouchable<InboxRepository>('inbox', calls),
    untouchable<OutboxRepository>('outbox', calls),
    { now: () => new Date('2026-11-27T12:00:00.000Z') },
    {
      next: () => {
        sequence += 1;
        return `id-${sequence}`;
      },
    },
    recordingMetrics(calls, observed),
    untouchable<ApplicationLogger>('logger', calls),
  );
}

function command(overrides: Record<string, unknown> = {}): SubmitWagerTransactionCommand {
  return {
    idempotencyKey: 'provider-a:transaction-123',
    providerId: 'provider-a',
    externalTransactionId: 'transaction-123',
    playerId: 'player-1',
    walletId: '0192f291-27dd-7d3f-8071-5f8685deef37',
    roundId: 'round-987',
    gameId: 'fortune-chimp',
    kind: WagerTransactionKind.Bet,
    money: Money.from({ amount: '25.00', currency: 'BRL' }),
    ...overrides,
  } as SubmitWagerTransactionCommand;
}

async function refusal(overrides: Record<string, unknown>): Promise<{
  error: unknown;
  calls: string[];
}> {
  const calls: string[] = [];
  const error = await useCase(calls)
    .execute(command(overrides), { correlationId: 'correlation-1' })
    .then(
      () => undefined,
      (caught: unknown) => caught,
    );
  return { error, calls };
}

const TEXT_FIELDS = [
  'idempotencyKey',
  'providerId',
  'externalTransactionId',
  'playerId',
  'walletId',
  'roundId',
  'gameId',
  'referenceExternalTransactionId',
] as const;

describe('ApplyWagerTransactionUseCase before any I/O', () => {
  describe.each(TEXT_FIELDS)('text field %s', (field) => {
    // A reference needs a kind that takes one, so every case below fails on the field only.
    const base =
      field === 'referenceExternalTransactionId' ? { kind: WagerTransactionKind.Win } : {};

    it.each([
      ['empty', '', 'must not be blank'],
      ['blank', '   ', 'must not be blank'],
      ['not a string', 42, 'must not be blank'],
      [
        'a NUL character',
        `${SECRET}\u0000`,
        'must not contain a NUL character or a lone surrogate',
      ],
      [
        'a lone surrogate',
        `${SECRET}\uD800`,
        'must not contain a NUL character or a lone surrogate',
      ],
    ])('refuses %s as InvalidCommandError, touching no port', async (_label, value, rule) => {
      const { error, calls } = await refusal({ ...base, [field]: value });

      expect(error).toBeInstanceOf(InvalidCommandError);
      expect((error as Error).message).toBe(`${field} ${rule}`);
      expect((error as Error).message).not.toContain(SECRET);
      expect(calls).toEqual([]);
    });
  });

  // The column limits: 255 for the key, 100 for every other text field.
  const LIMITS = TEXT_FIELDS.map((field): [(typeof TEXT_FIELDS)[number], number] => [
    field,
    field === 'idempotencyKey' ? 255 : 100,
  ]);

  describe.each(LIMITS)('length of %s (at most %d)', (field, maxLength) => {
    const base =
      field === 'referenceExternalTransactionId' ? { kind: WagerTransactionKind.Win } : {};
    const ofLength = (length: number): string => `${SECRET}${'x'.repeat(length - SECRET.length)}`;

    it('lets a value at the limit through to the runner', async () => {
      const { error, calls } = await refusal({ ...base, [field]: ofLength(maxLength) });

      expect(error).not.toBeInstanceOf(InvalidCommandError);
      expect(calls).toEqual(['runner.run', 'metrics.observe']);
    });

    it('refuses one character more as InvalidCommandError, touching no port', async () => {
      const { error, calls } = await refusal({ ...base, [field]: ofLength(maxLength + 1) });

      expect(error).toBeInstanceOf(InvalidCommandError);
      expect((error as Error).message).toBe(`${field} must have at most ${maxLength} characters`);
      expect((error as Error).message).not.toContain(SECRET);
      expect(calls).toEqual([]);
    });
  });

  it('refuses a missing required field the same way', async () => {
    const { error, calls } = await refusal({ walletId: undefined });

    expect(error).toBeInstanceOf(InvalidCommandError);
    expect((error as Error).message).toBe('walletId must not be blank');
    expect(calls).toEqual([]);
  });

  it.each(['', 'BONUS', undefined])('refuses the kind %p, touching no port', async (kind) => {
    const { error, calls } = await refusal({ kind });

    expect(error).toBeInstanceOf(InvalidCommandError);
    expect((error as Error).message).toBe('kind is not a known transaction kind');
    expect(calls).toEqual([]);
  });

  it('lets a valid command through to the runner', async () => {
    const { error, calls } = await refusal({});

    expect(error).not.toBeInstanceOf(InvalidCommandError);
    expect(calls).toEqual(['runner.run', 'metrics.observe']);
  });
});

describe('ApplyWagerTransactionUseCase when the run fails', () => {
  it('observes the processing time of a run that ends in an error, and counts or logs nothing', async () => {
    const calls: string[] = [];
    const observed: [HistogramName, number][] = [];
    const lockTimeout = new TransientFailureError('LOCK_TIMEOUT', 'LOCK_TIMEOUT');
    const runner: TransactionRunner = {
      run: async () => {
        calls.push('runner.run');
        throw lockTimeout;
      },
    };

    const error = await useCase(calls, runner, observed)
      .execute(command(), { correlationId: 'correlation-1' })
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );

    expect(error).toBe(lockTimeout);
    expect(calls).toEqual(['runner.run', 'metrics.observe']);
    expect(observed).toHaveLength(1);
    expect(observed[0]?.[0]).toBe('wager_transaction_processing_seconds');
    expect(observed[0]?.[1]).toBeGreaterThanOrEqual(0);
  });
});
