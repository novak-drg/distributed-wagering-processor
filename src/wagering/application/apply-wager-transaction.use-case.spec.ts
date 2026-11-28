import { describe, expect, it } from 'bun:test';
import { InboxMessage } from '../../messaging/domain/inbox-message.ts';
import type { InboxRepository } from '../../messaging/domain/inbox-repository.ts';
import type { OutboxRepository } from '../../messaging/domain/outbox-repository.ts';
import type { ApplicationLogger, LogFields } from '../../shared/application-logger.ts';
import {
  ConcurrentModificationError,
  InvalidCommandError,
  TransientFailureError,
} from '../../shared/errors.ts';
import type { HistogramName, Metrics } from '../../shared/metrics.ts';
import { Money } from '../../shared/money.ts';
import type { TransactionRunner } from '../../shared/transaction-runner.ts';
import type { WalletRepository } from '../../wallet/domain/wallet-repository.ts';
import { WagerTransaction } from '../domain/wager-transaction.ts';
import { WagerTransactionKind } from '../domain/wager-transaction-kind.ts';
import type { WagerTransactionRepository } from '../domain/wager-transaction-repository.ts';
import type {
  ApplyContext,
  SubmitWagerTransactionCommand,
} from './apply-wager-transaction.contract.ts';
import { ApplyWagerTransactionUseCase } from './apply-wager-transaction.use-case.ts';
import { computePayloadHash } from './payload-hash.ts';
import type { WalletAdmissionOptions } from './wallet-admission.ts';

// Commands refused before any I/O: the ports below record every call and fail it, so a refused
// command must throw InvalidCommandError without touching any of them. Metrics and the logger only
// record.

const SECRET = 'secret-value-7731';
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

/** `untouchable`, except for the methods given, which record their call and run as written. */
function stub<T extends object>(name: string, calls: string[], methods: Partial<T>): T {
  const fallback = untouchable<T>(name, calls);
  return new Proxy(
    {},
    {
      get: (_target, property) => {
        const method: unknown = Reflect.get(methods, property);
        if (typeof method !== 'function') {
          return Reflect.get(fallback, property);
        }
        return (...args: unknown[]) => {
          calls.push(`${name}.${String(property)}`);
          return method(...args);
        };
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

interface LoggedLine {
  level: string;
  message: string;
  fields: LogFields;
}

/** A logger that records each call by level and never throws, as the real one. */
function recordingLogger(calls: string[], lines: LoggedLine[]): ApplicationLogger {
  const at =
    (level: string) =>
    (fields: LogFields, message: string): void => {
      calls.push(`logger.${level}`);
      lines.push({ level, message, fields });
    };
  return { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}

interface Ports {
  runner?: TransactionRunner;
  wallets?: WalletRepository;
  transactions?: WagerTransactionRepository;
  inbox?: InboxRepository;
  observed?: [HistogramName, number][];
  lines?: LoggedLine[];
  admission?: WalletAdmissionOptions;
}

function useCase(calls: string[], ports: Ports = {}): ApplyWagerTransactionUseCase {
  let sequence = 0;
  return new ApplyWagerTransactionUseCase({
    runner: ports.runner ?? untouchable<TransactionRunner>('runner', calls),
    wallets: ports.wallets ?? untouchable<WalletRepository>('wallets', calls),
    transactions:
      ports.transactions ?? untouchable<WagerTransactionRepository>('transactions', calls),
    inbox: ports.inbox ?? untouchable<InboxRepository>('inbox', calls),
    outbox: untouchable<OutboxRepository>('outbox', calls),
    clock: { now: () => new Date(NOW) },
    ids: {
      next: () => {
        sequence += 1;
        return `id-${sequence}`;
      },
    },
    metrics: recordingMetrics(calls, ports.observed),
    logger: recordingLogger(calls, ports.lines ?? []),
    admission: ports.admission ?? { slotsPerWallet: 4, waitTimeoutMs: 5_000 },
  });
}

/** A runner that records its call and runs the work, as one SQL transaction would. */
function passingRunner(calls: string[]): TransactionRunner {
  return {
    run: async (work) => {
      calls.push('runner.run');
      return work();
    },
  };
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
      // The runner fails here, so the run ends with its failure line.
      expect(calls).toEqual(['runner.run', 'logger.warn', 'metrics.observe']);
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

  it('refuses a transaction that references itself, touching no port', async () => {
    const { error, calls } = await refusal({
      kind: WagerTransactionKind.Refund,
      referenceExternalTransactionId: 'transaction-123',
    });

    expect(error).toBeInstanceOf(InvalidCommandError);
    expect((error as Error).message).toBe('a transaction cannot reference itself');
    expect(calls).toEqual([]);
  });

  it('lets a valid command through to the runner', async () => {
    const { error, calls } = await refusal({});

    expect(error).not.toBeInstanceOf(InvalidCommandError);
    expect(calls).toEqual(['runner.run', 'logger.warn', 'metrics.observe']);
  });
});

/** Fields a log line never carries: input values and the free text of an error. */
const FORBIDDEN_FIELDS = [
  'playerId',
  'money',
  'amount',
  'balance',
  'idempotencyKey',
  'payloadHash',
  'message',
  'detail',
  'cause',
];

async function failure(
  thrown: unknown,
  context: ApplyContext = { correlationId: 'correlation-1' },
): Promise<{
  error: unknown;
  calls: string[];
  lines: LoggedLine[];
  observed: [HistogramName, number][];
}> {
  const calls: string[] = [];
  const lines: LoggedLine[] = [];
  const observed: [HistogramName, number][] = [];
  const runner: TransactionRunner = {
    run: async () => {
      calls.push('runner.run');
      throw thrown;
    },
  };
  const error = await useCase(calls, { runner, observed, lines })
    .execute(command(), context)
    .then(
      () => undefined,
      (caught: unknown) => caught,
    );
  return { error, calls, lines, observed };
}

describe('ApplyWagerTransactionUseCase when the run fails', () => {
  it('observes the processing time of a run that ends in an error, and counts nothing', async () => {
    const lockTimeout = new TransientFailureError('LOCK_TIMEOUT', 'LOCK_TIMEOUT');

    const { error, calls, observed } = await failure(lockTimeout);

    expect(error).toBe(lockTimeout);
    expect(calls).toEqual(['runner.run', 'logger.warn', 'metrics.observe']);
    expect(observed).toHaveLength(1);
    expect(observed[0]?.[0]).toBe('wager_transaction_processing_seconds');
    expect(observed[0]?.[1]).toBeGreaterThanOrEqual(0);
  });

  it('writes one failure line naming the wallet and the provider, and rethrows the same error', async () => {
    const lockTimeout = new TransientFailureError('LOCK_TIMEOUT', '55P03');
    const cmd = command();

    const { error, lines, observed } = await failure(lockTimeout);

    expect(error).toBe(lockTimeout);
    expect(lines).toHaveLength(1);
    const [line] = lines;
    expect(line?.level).toBe('warn');
    expect(line?.message).toBe('wager transaction failed');
    expect(line?.fields).toEqual({
      walletId: cmd.walletId,
      providerId: cmd.providerId,
      externalTransactionId: cmd.externalTransactionId,
      kind: cmd.kind,
      durationMs: expect.any(Number),
      errorName: 'TransientFailureError',
      code: '55P03',
      reason: 'LOCK_TIMEOUT',
      stack: expect.any(String),
    });
    // The same duration the histogram observed.
    expect((line?.fields.durationMs as number) / 1000).toBe(observed[0]?.[1] as number);
    for (const field of FORBIDDEN_FIELDS) {
      expect(line?.fields).not.toHaveProperty(field);
    }
    const written = JSON.stringify(line);
    expect(written).not.toContain(cmd.playerId);
    expect(written).not.toContain(cmd.idempotencyKey);
    expect(written).not.toContain('25.00');
    expect(written).not.toContain(lockTimeout.message);
  });

  it('adds the messageId of a queue delivery', async () => {
    const { lines } = await failure(new TransientFailureError('LOCK_TIMEOUT', '55P03'), {
      correlationId: 'correlation-1',
      inbox: { consumerName: 'wager-transactions-consumer', messageId: 'message-1' },
    });

    expect(lines).toHaveLength(1);
    expect(lines[0]?.fields.messageId).toBe('message-1');
  });

  it('logs the error recover throws in place of the one of the run', async () => {
    const { error, lines } = await failure(new ConcurrentModificationError('guard matched no row'));

    expect(error).toBeInstanceOf(TransientFailureError);
    expect(lines.map((line) => line.message)).toEqual(['wager transaction failed']);
    expect(lines[0]?.fields).toMatchObject({
      errorName: 'TransientFailureError',
      reason: 'SERIALIZATION_FAILURE',
      code: 'CONCURRENT_MODIFICATION',
    });
  });
});

/** A transaction already stored under this provider pair, with the key and payload hash given. */
function stored(
  cmd: SubmitWagerTransactionCommand,
  idempotencyKey: string,
  payloadHash: string,
): WagerTransaction {
  return WagerTransaction.create({
    id: 'stored-1',
    providerId: cmd.providerId,
    externalTransactionId: cmd.externalTransactionId,
    idempotencyKey,
    payloadHash,
    walletId: '0192f291-27dd-7d3f-8071-5f8685deef99',
    playerId: 'player-2',
    roundId: cmd.roundId,
    gameId: cmd.gameId,
    kind: cmd.kind,
    money: cmd.money,
    createdAt: NOW,
  });
}

/**
 * Runs a command whose lookups find `byKey` and `byProvider`. The wallet is not read on these
 * paths: every outcome here is decided before it.
 */
async function lookups(
  cmd: SubmitWagerTransactionCommand,
  found: { byKey?: WagerTransaction; byProvider?: WagerTransaction },
  context: ApplyContext = { correlationId: 'correlation-1' },
): Promise<{
  outcome: unknown;
  calls: string[];
  lines: LoggedLine[];
  processed: (Date | undefined)[];
}> {
  const calls: string[] = [];
  const lines: LoggedLine[] = [];
  const processed: (Date | undefined)[] = [];
  const outcome = await useCase(calls, {
    runner: passingRunner(calls),
    lines,
    wallets: stub<WalletRepository>('wallets', calls, { lockById: async () => undefined }),
    transactions: stub<WagerTransactionRepository>('transactions', calls, {
      findByIdempotencyKey: async () => found.byKey,
      findByProviderAndExternalId: async () => found.byProvider,
    }),
    inbox: stub<InboxRepository>('inbox', calls, {
      insertIfAbsent: async () => true,
      markProcessed: async (message: InboxMessage) => {
        processed.push(message.processedAt);
      },
    }),
  }).execute(cmd, context);
  return { outcome, calls, lines, processed };
}

describe('ApplyWagerTransactionUseCase when only the lookup by provider pair finds the request', () => {
  // Another request on another wallet under the same key may commit between the two lookups.

  it('is IDEMPOTENCY_CONFLICT when the row has this key and another payload', async () => {
    const cmd = command();

    const { outcome, calls } = await lookups(cmd, {
      byProvider: stored(cmd, cmd.idempotencyKey, 'f'.repeat(64)),
    });

    expect(outcome).toEqual({ type: 'IDEMPOTENCY_CONFLICT' });
    expect(calls).toContain('metrics.increment:idempotency_conflicts_total');
  });

  it('is a replay when the row has this key and this payload', async () => {
    const cmd = command();
    const row = stored(cmd, cmd.idempotencyKey, computePayloadHash(cmd));

    const { outcome } = await lookups(cmd, { byProvider: row });

    expect(outcome).toEqual({ type: 'RESULT', transaction: row, idempotentReplay: true });
  });

  it('is EXTERNAL_TRANSACTION_CONFLICT when the row has another key', async () => {
    const cmd = command();

    const { outcome } = await lookups(cmd, {
      byProvider: stored(cmd, 'provider-a:another-key', computePayloadHash(cmd)),
    });

    expect(outcome).toEqual({ type: 'EXTERNAL_TRANSACTION_CONFLICT' });
  });

  it('marks a queue delivery processed exactly as a replay found by key does', async () => {
    const cmd = command();
    const row = stored(cmd, cmd.idempotencyKey, computePayloadHash(cmd));
    const queue: ApplyContext = {
      correlationId: 'correlation-1',
      inbox: { consumerName: 'wager-transactions-consumer', messageId: 'message-1' },
    };

    const byKey = await lookups(cmd, { byKey: row }, queue);
    const byProvider = await lookups(cmd, { byProvider: row }, queue);

    expect(byProvider.outcome).toEqual(byKey.outcome);
    expect(byProvider.processed).toEqual([NOW]);
    expect(byKey.processed).toEqual([NOW]);
    // The same calls, but the lock and the two lookups under it that only the second one makes.
    const answered = [
      'inbox.markProcessed',
      'metrics.increment:wager_transactions_total',
      'logger.info',
      'metrics.observe',
    ];
    expect(byKey.calls).toEqual([
      'runner.run',
      'inbox.insertIfAbsent',
      'transactions.findByIdempotencyKey',
      ...answered,
    ]);
    expect(byProvider.calls).toEqual([
      'runner.run',
      'inbox.insertIfAbsent',
      'transactions.findByIdempotencyKey',
      'wallets.lockById',
      'transactions.findByIdempotencyKey',
      'transactions.findByProviderAndExternalId',
      ...answered,
    ]);
  });

  it('writes no failure line on an outcome', async () => {
    const cmd = command();

    const { lines } = await lookups(cmd, {
      byProvider: stored(cmd, cmd.idempotencyKey, computePayloadHash(cmd)),
    });

    expect(lines.map((line) => [line.level, line.message])).toEqual([
      ['info', 'wager transaction handled'],
    ]);
  });
});

describe('ApplyWagerTransactionUseCase and the wallet lock', () => {
  it('answers a replay found by key before the lock, without taking it', async () => {
    const cmd = command();
    const row = stored(cmd, cmd.idempotencyKey, computePayloadHash(cmd));

    const { outcome, calls } = await lookups(cmd, { byKey: row });

    expect(outcome).toEqual({ type: 'RESULT', transaction: row, idempotentReplay: true });
    expect(calls).toEqual([
      'runner.run',
      'transactions.findByIdempotencyKey',
      'metrics.increment:wager_transactions_total',
      'logger.info',
      'metrics.observe',
    ]);
  });

  it('answers a key used with another payload as a conflict before the lock, without taking it', async () => {
    const cmd = command();

    const { outcome, calls } = await lookups(cmd, {
      byKey: stored(cmd, cmd.idempotencyKey, 'f'.repeat(64)),
    });

    expect(outcome).toEqual({ type: 'IDEMPOTENCY_CONFLICT' });
    expect(calls).toEqual([
      'runner.run',
      'transactions.findByIdempotencyKey',
      'metrics.increment:idempotency_conflicts_total',
      'logger.info',
      'metrics.observe',
    ]);
  });

  it('reads the key again under the lock when the read before it finds nothing', async () => {
    const cmd = command();
    const row = stored(cmd, cmd.idempotencyKey, computePayloadHash(cmd));
    // The original commits while this request waits for the lock.
    const reads = [undefined, row];
    const calls: string[] = [];

    const outcome = await useCase(calls, {
      runner: passingRunner(calls),
      wallets: stub<WalletRepository>('wallets', calls, { lockById: async () => undefined }),
      transactions: stub<WagerTransactionRepository>('transactions', calls, {
        findByIdempotencyKey: async () => reads.shift(),
      }),
    }).execute(cmd, { correlationId: 'correlation-1' });

    expect(outcome).toEqual({ type: 'RESULT', transaction: row, idempotentReplay: true });
    expect(calls).toEqual([
      'runner.run',
      'transactions.findByIdempotencyKey',
      'wallets.lockById',
      'transactions.findByIdempotencyKey',
      'metrics.increment:wager_transactions_total',
      'logger.info',
      'metrics.observe',
    ]);
  });

  it('reads the key only under the lock for a delivery evaluated again', async () => {
    const cmd = command();
    const row = stored(cmd, cmd.idempotencyKey, computePayloadHash(cmd));
    const calls: string[] = [];
    // An earlier delivery of this message ended without effect.
    const unprocessed = InboxMessage.rehydrate({
      messageId: 'message-1',
      consumerName: 'wager-transactions-consumer',
      payloadHash: computePayloadHash(cmd),
      receivedAt: NOW,
    });

    const outcome = await useCase(calls, {
      runner: passingRunner(calls),
      wallets: stub<WalletRepository>('wallets', calls, { lockById: async () => undefined }),
      transactions: stub<WagerTransactionRepository>('transactions', calls, {
        findByIdempotencyKey: async () => row,
      }),
      inbox: stub<InboxRepository>('inbox', calls, {
        insertIfAbsent: async () => false,
        find: async () => unprocessed,
        markProcessed: async () => {},
      }),
    }).execute(cmd, {
      correlationId: 'correlation-1',
      inbox: { consumerName: 'wager-transactions-consumer', messageId: 'message-1' },
    });

    expect(outcome).toEqual({ type: 'RESULT', transaction: row, idempotentReplay: true });
    // Copies of it meet on the lock, where the inbox row is read again before the key.
    expect(calls).toEqual([
      'runner.run',
      'inbox.insertIfAbsent',
      'inbox.find',
      'wallets.lockById',
      'inbox.find',
      'transactions.findByIdempotencyKey',
      'inbox.markProcessed',
      'metrics.increment:wager_transactions_total',
      'logger.info',
      'metrics.observe',
    ]);
  });
});

describe('ApplyWagerTransactionUseCase and the wallet admission', () => {
  const API: ApplyContext = { correlationId: 'correlation-1' };
  const QUEUE: ApplyContext = {
    correlationId: 'correlation-2',
    inbox: { consumerName: 'wager-transactions-consumer', messageId: 'message-1' },
  };

  /** Lets pending immediates and promise jobs run until `done` holds. */
  async function until(done: () => boolean): Promise<void> {
    for (let turn = 0; turn < 100 && !done(); turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(done()).toBe(true);
  }

  /**
   * One slot per wallet, held by a first request whose lockById waits until release() is called.
   * The key lookups find `found.byKey` and the inbox lookups `found.inboxRow`, set by the test once
   * the slot is held.
   */
  async function slotHeld(waitTimeoutMs = 60_000) {
    const calls: string[] = [];
    const observed: [HistogramName, number][] = [];
    const lines: LoggedLine[] = [];
    const found: { byKey?: WagerTransaction; inboxRow?: InboxMessage } = {};
    let held: () => void = () => {};
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locks = 0;
    const subject = useCase(calls, {
      runner: passingRunner(calls),
      observed,
      lines,
      wallets: stub<WalletRepository>('wallets', calls, {
        lockById: async () => {
          locks += 1;
          if (locks === 1) {
            held();
            await released;
          }
          return undefined;
        },
      }),
      transactions: stub<WagerTransactionRepository>('transactions', calls, {
        findByIdempotencyKey: async () => found.byKey,
        findByProviderAndExternalId: async () => undefined,
      }),
      inbox: stub<InboxRepository>('inbox', calls, {
        insertIfAbsent: async () => found.inboxRow === undefined,
        find: async () => found.inboxRow,
        markProcessed: async () => {},
      }),
      admission: { slotsPerWallet: 1, waitTimeoutMs },
    });
    const first = subject.execute(
      command({ idempotencyKey: 'provider-a:first', externalTransactionId: 'first' }),
      API,
    );
    await holding;
    return { subject, calls, observed, lines, found, release, first, start: calls.length };
  }

  it('answers a request from the API already decided from a read of its own, without joining the line', async () => {
    const cmd = command();
    const row = stored(cmd, cmd.idempotencyKey, computePayloadHash(cmd));
    const held = await slotHeld();
    held.found.byKey = row;

    const outcome = await held.subject.execute(cmd, API);

    expect(outcome).toEqual({ type: 'RESULT', transaction: row, idempotentReplay: true });
    expect(held.calls.slice(held.start)).toEqual([
      'runner.run',
      'transactions.findByIdempotencyKey',
      'metrics.increment:wager_transactions_total',
      'logger.info',
      'metrics.observe',
    ]);
    held.release();
    await held.first;
  });

  it('lets a request from the API not decided yet wait in line, and runs it once the slot is free', async () => {
    const held = await slotHeld();

    const second = held.subject.execute(command(), API);
    await until(() => held.calls.includes('metrics.increment:wallet_lock_contentions_total'));

    expect(held.calls.slice(held.start)).toEqual([
      'runner.run',
      'transactions.findByIdempotencyKey',
      'metrics.increment:wallet_lock_contentions_total',
    ]);
    const waitsBefore = held.observed.filter(([name]) => name === 'wallet_lock_wait_seconds');
    expect(waitsBefore).toEqual([]);

    held.release();
    await held.first;
    expect(await second).toEqual({ type: 'WALLET_NOT_FOUND' });
    const waits = held.observed.filter(([name]) => name === 'wallet_lock_wait_seconds');
    expect(waits).toHaveLength(1);
    expect(waits[0]?.[1]).toBeGreaterThanOrEqual(0);
  });

  /** The inbox row of message-1 for `cmd`, as an earlier delivery left it. */
  function inboxRowOf(
    cmd: SubmitWagerTransactionCommand,
    row: { payloadHash?: string; processed: boolean },
  ): InboxMessage {
    return InboxMessage.rehydrate({
      messageId: 'message-1',
      consumerName: 'wager-transactions-consumer',
      payloadHash: row.payloadHash ?? computePayloadHash(cmd),
      receivedAt: NOW,
      ...(row.processed ? { processedAt: NOW } : {}),
    });
  }

  it.each([
    [
      'processed',
      { processed: true },
      { type: 'DUPLICATE_DELIVERY' } as const,
      ['metrics.increment:duplicate_deliveries_total'],
    ],
    [
      'holding another payload',
      { payloadHash: 'f'.repeat(64), processed: false },
      { type: 'MESSAGE_ID_CONFLICT' } as const,
      [],
    ],
  ])(
    'answers a queue delivery whose inbox row is %s from a read of its own, without joining the line',
    async (_label, row, expected, counted) => {
      const cmd = command();
      const held = await slotHeld();
      held.found.inboxRow = inboxRowOf(cmd, row);

      const outcome = await held.subject.execute(cmd, QUEUE);

      expect(outcome).toEqual(expected);
      expect(held.calls.slice(held.start)).toEqual([
        'runner.run',
        'inbox.find',
        ...counted,
        'logger.info',
        'metrics.observe',
      ]);
      expect(held.observed.filter(([name]) => name === 'wallet_lock_wait_seconds')).toEqual([]);
      held.release();
      await held.first;
    },
  );

  it.each([
    ['no inbox row', undefined],
    ['an inbox row not processed', { processed: false }],
  ])(
    'lets a queue delivery with %s wait in line, where its inbox row is the first write of its transaction',
    async (_label, row) => {
      const cmd = command();
      const held = await slotHeld();
      held.found.inboxRow = row === undefined ? undefined : inboxRowOf(cmd, row);

      const delivery = held.subject.execute(cmd, QUEUE);
      await until(() => held.calls.includes('metrics.increment:wallet_lock_contentions_total'));

      expect(held.calls.slice(held.start)).toEqual([
        'runner.run',
        'inbox.find',
        'metrics.increment:wallet_lock_contentions_total',
      ]);
      held.release();
      await held.first;
      expect(await delivery).toEqual({ type: 'WALLET_NOT_FOUND' });
      const lineRead = held.calls.indexOf('runner.run', held.start);
      const afterLine = held.calls.slice(held.calls.indexOf('runner.run', lineRead + 1));
      expect(afterLine.slice(0, 2)).toEqual(['runner.run', 'inbox.insertIfAbsent']);
    },
  );

  it('fails a request that waited in line past the timeout as LOCK_TIMEOUT, through the failure path of a lock timeout', async () => {
    const held = await slotHeld(20);

    const error = await held.subject.execute(command(), API).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(TransientFailureError);
    expect(error).toMatchObject({ reason: 'LOCK_TIMEOUT', code: '55P03' });
    expect(held.lines.map((line) => line.message)).toEqual(['wager transaction failed']);
    expect(held.lines[0]?.fields).toMatchObject({ reason: 'LOCK_TIMEOUT', code: '55P03' });
    const waits = held.observed.filter(([name]) => name === 'wallet_lock_wait_seconds');
    expect(waits).toHaveLength(1);
    expect(waits[0]?.[1]).toBeGreaterThanOrEqual(0.015);
    held.release();
    await held.first;
  });
});
