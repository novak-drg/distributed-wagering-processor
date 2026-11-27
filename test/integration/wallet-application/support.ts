import type { OutboxRepository } from '../../../src/messaging/domain/outbox-repository.ts';
import { MikroOrmOutboxRepository } from '../../../src/messaging/infrastructure/persistence/mikro-orm-outbox.repository.ts';
import { InMemoryMetrics } from '../../../src/platform/in-memory-metrics.ts';
import { UuidV7IdGenerator } from '../../../src/platform/uuid-v7-id-generator.ts';
import type { ApplicationLogger, LogFields } from '../../../src/shared/application-logger.ts';
import type { Clock } from '../../../src/shared/clock.ts';
import { Money } from '../../../src/shared/money.ts';
import type { TransactionRunner } from '../../../src/shared/transaction-runner.ts';
import type { WagerTransactionRepository } from '../../../src/wagering/domain/wager-transaction-repository.ts';
import { MikroOrmWagerTransactionRepository } from '../../../src/wagering/infrastructure/persistence/mikro-orm-wager-transaction.repository.ts';
import { OpenWalletUseCase } from '../../../src/wallet/application/open-wallet.use-case.ts';
import { ReconcileWalletUseCase } from '../../../src/wallet/application/reconcile-wallet.use-case.ts';
import { WalletQueriesService } from '../../../src/wallet/application/wallet-queries.service.ts';
import type { LedgerReader } from '../../../src/wallet/domain/ledger-reader.ts';
import type { WalletRepository } from '../../../src/wallet/domain/wallet-repository.ts';
import { MikroOrmLedgerReader } from '../../../src/wallet/infrastructure/persistence/mikro-orm-ledger-reader.ts';
import { MikroOrmWalletRepository } from '../../../src/wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts';
import type { TestDatabase } from '../support/database.ts';
import { markGeneratedAmounts } from '../support/fixtures.ts';
import { recordHarnessLine } from '../wagering-application/support.ts';

// The wallet use cases built by hand over the real repositories, as the module wiring does, with
// a recording logger, in-memory metrics and a fixed clock.

export const CURRENCY = 'BRL';

export function brl(amount: string): Money {
  markGeneratedAmounts(amount);
  return Money.from({ amount, currency: CURRENCY });
}

export interface LogLine {
  level: 'debug' | 'info' | 'warn' | 'error';
  fields: Record<string, unknown>;
  message: string;
}

/** Keeps every line in memory, fields copied as they were when logged, and for the log sweep. */
export class RecordingLogger implements ApplicationLogger {
  readonly lines: LogLine[] = [];

  debug(fields: LogFields, message: string): void {
    this.record('debug', fields, message);
  }

  info(fields: LogFields, message: string): void {
    this.record('info', fields, message);
  }

  warn(fields: LogFields, message: string): void {
    this.record('warn', fields, message);
  }

  error(fields: LogFields, message: string): void {
    this.record('error', fields, message);
  }

  /** Every line as JSON, to search for values that must never be logged. */
  serialized(): string {
    return JSON.stringify(this.lines);
  }

  private record(level: LogLine['level'], fields: LogFields, message: string): void {
    this.lines.push({ level, fields: structuredClone({ ...fields }), message });
    recordHarnessLine(level, message, fields);
  }
}

/** The real runner, counting how many transactions were started through it. */
export class CountingRunner implements TransactionRunner {
  runs = 0;

  constructor(private readonly inner: TransactionRunner) {}

  run<T>(work: () => Promise<T>): Promise<T> {
    this.runs += 1;
    return this.inner.run(work);
  }
}

export class FixedClock implements Clock {
  // Milliseconds only: the timestamp columns keep 3 decimal places.
  constructor(private readonly at: Date = new Date()) {}

  now(): Date {
    return new Date(this.at);
  }
}

export interface WalletApplicationOverrides {
  wallets?: WalletRepository;
  ledger?: LedgerReader;
  transactions?: WagerTransactionRepository;
  outbox?: OutboxRepository;
}

export interface WalletApplication {
  runner: CountingRunner;
  logger: RecordingLogger;
  metrics: InMemoryMetrics;
  clock: FixedClock;
  /** The real repositories, for assertions; the use cases get the overrides when given. */
  wallets: MikroOrmWalletRepository;
  ledger: MikroOrmLedgerReader;
  transactions: MikroOrmWagerTransactionRepository;
  outbox: MikroOrmOutboxRepository;
  open: OpenWalletUseCase;
  queries: WalletQueriesService;
  reconcile: ReconcileWalletUseCase;
}

export function walletApplication(
  db: TestDatabase,
  overrides: WalletApplicationOverrides = {},
): WalletApplication {
  const runner = new CountingRunner(db.runner);
  const logger = new RecordingLogger();
  const metrics = new InMemoryMetrics();
  const clock = new FixedClock();
  const ids = new UuidV7IdGenerator();
  const wallets = new MikroOrmWalletRepository(db.runner);
  const ledger = new MikroOrmLedgerReader(db.runner);
  const transactions = new MikroOrmWagerTransactionRepository(db.runner);
  const outbox = new MikroOrmOutboxRepository(db.runner);
  const walletPort = overrides.wallets ?? wallets;
  const ledgerPort = overrides.ledger ?? ledger;
  return {
    runner,
    logger,
    metrics,
    clock,
    wallets,
    ledger,
    transactions,
    outbox,
    open: new OpenWalletUseCase(
      runner,
      walletPort,
      overrides.transactions ?? transactions,
      overrides.outbox ?? outbox,
      clock,
      ids,
      logger,
    ),
    queries: new WalletQueriesService(runner, walletPort, ledgerPort),
    reconcile: new ReconcileWalletUseCase(runner, walletPort, ledgerPort, metrics, logger),
  };
}

/** `target` with some methods replaced; every other member is the target's own. */
export function intercept<T extends object>(target: T, overrides: Partial<T>): T {
  return new Proxy(target, {
    get(object, property, receiver) {
      return Object.hasOwn(overrides, property)
        ? overrides[property as keyof T]
        : Reflect.get(object, property, receiver);
    },
  });
}

export interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

export function deferred<T = void>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** The error `work` rejects with. Fails the test when it resolves. */
export async function failureOf(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  throw new Error('expected this to fail');
}

/** Backend pid of the current runner transaction's connection. */
export async function backendPid(db: TestDatabase): Promise<number> {
  const [row] = await db.runner
    .transactionalEntityManager()
    .execute<{ pid: number }[]>('SELECT pg_backend_pid() AS pid');
  if (row === undefined) {
    throw new Error('pg_backend_pid() returned no row');
  }
  return row.pid;
}

// ---- database state ----------------------------------------------------------------------

export const TABLES = [
  'inbox_messages',
  'wager_transactions',
  'wallets',
  'wallet_ledger_entries',
  'system_ledger_entries',
  'outbox_messages',
] as const;
export type Table = (typeof TABLES)[number];

export interface TableState {
  rows: number;
  /** md5 of every row as text, in a fixed order: equal digests mean identical content. */
  digest: string;
}

export type DatabaseState = Record<Table, TableState>;

type Query = (sql: string) => Promise<TableState[]>;

async function stateWith(query: Query): Promise<DatabaseState> {
  const state = {} as DatabaseState;
  // One statement at a time: inside a transaction they share one connection.
  for (const table of TABLES) {
    const [row] = await query(
      `SELECT count(*)::integer AS rows,
              md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) AS digest
         FROM ${table} t`,
    );
    if (row === undefined) {
      throw new Error(`no state row for ${table}`);
    }
    state[table] = row;
  }
  return state;
}

/** The six tables as committed, seen from outside any transaction. */
export function databaseState(db: TestDatabase): Promise<DatabaseState> {
  return stateWith((sql) => db.sql<TableState>(sql));
}

/** The six tables as the current runner transaction sees them, uncommitted writes included. */
export function stateInsideTransaction(db: TestDatabase): Promise<DatabaseState> {
  return stateWith((sql) => db.runner.transactionalEntityManager().execute<TableState[]>(sql));
}

export function rowCounts(state: DatabaseState): Record<Table, number> {
  const counts = {} as Record<Table, number>;
  for (const table of TABLES) {
    counts[table] = state[table].rows;
  }
  return counts;
}

export function plus(
  counts: Record<Table, number>,
  added: Partial<Record<Table, number>>,
): Record<Table, number> {
  const result = { ...counts };
  for (const table of TABLES) {
    result[table] += added[table] ?? 0;
  }
  return result;
}
