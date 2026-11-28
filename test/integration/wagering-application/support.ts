import { expect } from 'bun:test';
import { MikroORM } from '@mikro-orm/postgresql';
import {
  buildMikroOrmOptions,
  POOL_MAX_CONNECTIONS,
} from '../../../src/database/mikro-orm.config.ts';
import { DEFAULT_TRANSACTION_RUNNER_OPTIONS } from '../../../src/database/mikro-orm-transaction-runner.ts';
import type { InboxRepository } from '../../../src/messaging/domain/inbox-repository.ts';
import type { OutboxRepository } from '../../../src/messaging/domain/outbox-repository.ts';
import { MikroOrmInboxRepository } from '../../../src/messaging/infrastructure/persistence/mikro-orm-inbox.repository.ts';
import { MikroOrmOutboxRepository } from '../../../src/messaging/infrastructure/persistence/mikro-orm-outbox.repository.ts';
import { InMemoryMetrics } from '../../../src/platform/in-memory-metrics.ts';
import { SystemClock } from '../../../src/platform/system-clock.ts';
import type { ApplicationLogger, LogFields } from '../../../src/shared/application-logger.ts';
import type { Clock } from '../../../src/shared/clock.ts';
import type { IdGenerator } from '../../../src/shared/id-generator.ts';
import { Money } from '../../../src/shared/money.ts';
import type { SubmitWagerTransactionCommand } from '../../../src/wagering/application/apply-wager-transaction.contract.ts';
import { ApplyWagerTransactionUseCase } from '../../../src/wagering/application/apply-wager-transaction.use-case.ts';
import { WagerTransactionQueriesService } from '../../../src/wagering/application/wager-transaction-queries.service.ts';
import { walletSlotsFor } from '../../../src/wagering/application/wallet-admission.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import type { WagerTransactionRepository } from '../../../src/wagering/domain/wager-transaction-repository.ts';
import { MikroOrmWagerTransactionRepository } from '../../../src/wagering/infrastructure/persistence/mikro-orm-wager-transaction.repository.ts';
import type { WalletRepository } from '../../../src/wallet/domain/wallet-repository.ts';
import { MikroOrmWalletRepository } from '../../../src/wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts';
import type { TestDatabase } from '../support/database.ts';
import {
  markGeneratedAmounts,
  markGeneratedTexts,
  newId,
  openWallet,
  walletBalances,
} from '../support/fixtures.ts';
import { recordLogLine } from '../support/log-hygiene.ts';
import { pollUntil } from '../support/poll.ts';

// The use case built from the real repositories over a test database, plus readers of what the
// database holds. Nothing here goes through HTTP or Nest.

export const PROVIDER = 'provider-a';
export const CURRENCY = 'BRL';
export const ROUND = 'round-987';
export const GAME = 'fortune-chimp';
export const CONSUMER = 'wager-transactions-consumer';

export function brl(amount: string): Money {
  markGeneratedAmounts(amount);
  return Money.from({ amount, currency: CURRENCY });
}

// ---- ports ---------------------------------------------------------------------------------

export interface LogLine {
  level: 'debug' | 'info' | 'warn' | 'error';
  fields: LogFields;
  message: string;
}

/** An `Error` as plain fields (JSON would write `{}`), so the sweep sees what it says. */
function errorsAsObjects(_key: string, value: unknown): unknown {
  if (!(value instanceof Error)) {
    return value;
  }
  return {
    name: value.name,
    message: value.message,
    stack: value.stack,
    ...(value.cause === undefined ? {} : { cause: value.cause }),
  };
}

/**
 * A line a harness logger received, as JSON like the application's own, with an `Error` in the
 * fields written out in full: this record is the test's own, never the application's output. A
 * field that cannot be serialized leaves only the level and the message: a test logger never fails
 * an operation.
 */
export function harnessLineOf(level: string, message: string, fields: LogFields): string {
  try {
    return JSON.stringify({ level, msg: message, ...fields }, errorsAsObjects);
  } catch {
    return JSON.stringify({ level, msg: message });
  }
}

/** Keeps a line a harness logger received for the log sweep of the run. */
export function recordHarnessLine(level: string, message: string, fields: LogFields): void {
  recordLogLine('harness', harnessLineOf(level, message, fields));
}

/** Keeps every line in memory, in order, and for the log sweep. */
export class CapturingLogger implements ApplicationLogger {
  readonly lines: LogLine[] = [];

  debug(fields: LogFields, message: string): void {
    this.lines.push({ level: 'debug', fields, message });
    recordHarnessLine('debug', message, fields);
  }

  info(fields: LogFields, message: string): void {
    this.lines.push({ level: 'info', fields, message });
    recordHarnessLine('info', message, fields);
  }

  warn(fields: LogFields, message: string): void {
    this.lines.push({ level: 'warn', fields, message });
    recordHarnessLine('warn', message, fields);
  }

  error(fields: LogFields, message: string): void {
    this.lines.push({ level: 'error', fields, message });
    recordHarnessLine('error', message, fields);
  }
}

/** A new idempotency key, `prefix` and a UUID, that no log line may contain. */
export function newKey(prefix: string): string {
  const key = `${prefix}-${newId()}`;
  markGeneratedTexts(key);
  return key;
}

/** A clock that stays where it is set. */
export class FixedClock implements Clock {
  constructor(private instant: Date) {}

  now(): Date {
    return new Date(this.instant);
  }

  set(instant: Date): void {
    this.instant = new Date(instant);
  }
}

/** A clock that moves 1 ms forward on every reading: no two readings are equal. */
export class SteppingClock implements Clock {
  private next: number;

  constructor(start: Date) {
    this.next = start.getTime();
  }

  now(): Date {
    const instant = new Date(this.next);
    this.next += 1;
    return instant;
  }
}

/** UUIDv7 ids, except that queued ids come out first, in order. */
export class ScriptedIdGenerator implements IdGenerator {
  private readonly queued: string[] = [];

  enqueue(...ids: string[]): void {
    this.queued.push(...ids);
  }

  next(): string {
    return this.queued.shift() ?? Bun.randomUUIDv7();
  }
}

/**
 * The public methods of `target` bound to it, as a plain object, so a test can replace one method
 * of a real repository and keep the others: `{ ...bound(repository), insert: ... }`.
 */
export function bound<T extends object>(target: T): { [K in keyof T]: T[K] } {
  const copy: Record<string, unknown> = {};
  for (const name of Object.getOwnPropertyNames(Object.getPrototypeOf(target))) {
    const value: unknown = Reflect.get(target, name);
    if (name !== 'constructor' && typeof value === 'function') {
      copy[name] = value.bind(target);
    }
  }
  return copy as { [K in keyof T]: T[K] };
}

export interface HarnessOptions {
  clock?: Clock;
  wallets?: WalletRepository;
  transactions?: WagerTransactionRepository;
  inbox?: InboxRepository;
  outbox?: OutboxRepository;
  /** Runs of one wallet that may hold a connection at once; the application's number by default. */
  walletSlots?: number;
}

export interface Harness {
  useCase: ApplyWagerTransactionUseCase;
  queries: WagerTransactionQueriesService;
  ids: ScriptedIdGenerator;
  metrics: InMemoryMetrics;
  logger: CapturingLogger;
  /** The real repositories, whatever the use case was given. */
  real: {
    wallets: MikroOrmWalletRepository;
    transactions: MikroOrmWagerTransactionRepository;
    inbox: MikroOrmInboxRepository;
    outbox: MikroOrmOutboxRepository;
  };
}

export function createHarness(db: TestDatabase, options: HarnessOptions = {}): Harness {
  const real = {
    wallets: new MikroOrmWalletRepository(db.runner),
    transactions: new MikroOrmWagerTransactionRepository(db.runner),
    inbox: new MikroOrmInboxRepository(db.runner),
    outbox: new MikroOrmOutboxRepository(db.runner),
  };
  const ids = new ScriptedIdGenerator();
  const metrics = new InMemoryMetrics();
  const logger = new CapturingLogger();
  const useCase = new ApplyWagerTransactionUseCase({
    runner: db.runner,
    wallets: options.wallets ?? real.wallets,
    transactions: options.transactions ?? real.transactions,
    inbox: options.inbox ?? real.inbox,
    outbox: options.outbox ?? real.outbox,
    clock: options.clock ?? new SystemClock(),
    ids,
    metrics,
    logger,
    admission: {
      slotsPerWallet: options.walletSlots ?? walletSlotsFor(POOL_MAX_CONNECTIONS),
      waitTimeoutMs: DEFAULT_TRANSACTION_RUNNER_OPTIONS.lockTimeoutMs,
    },
  });
  const queries = new WagerTransactionQueriesService(db.runner, real.transactions);
  return { useCase, queries, ids, metrics, logger, real };
}

// ---- requests ------------------------------------------------------------------------------

export interface WalletRef {
  id: string;
  playerId: string;
}

/** Opens a wallet straight through SQL (wallet, OPENING and its entry when positive). */
export async function newWallet(db: TestDatabase, balance = '100.00'): Promise<WalletRef> {
  const { wallet } = await openWallet(db, { balance });
  return { id: wallet.id, playerId: wallet.playerId };
}

/** A BET of 25.00 on `wallet` with a fresh external id and the default key, unless overridden. */
export function command(
  wallet: WalletRef,
  overrides: Partial<SubmitWagerTransactionCommand> = {},
): SubmitWagerTransactionCommand {
  const providerId = overrides.providerId ?? PROVIDER;
  const externalTransactionId = overrides.externalTransactionId ?? `ext-${newId()}`;
  const built: SubmitWagerTransactionCommand = {
    idempotencyKey: `${providerId}:${externalTransactionId}`,
    providerId,
    externalTransactionId,
    playerId: wallet.playerId,
    walletId: wallet.id,
    roundId: ROUND,
    gameId: GAME,
    kind: WagerTransactionKind.Bet,
    money: brl('25.00'),
    ...overrides,
  };
  markGeneratedTexts(built.playerId, built.idempotencyKey);
  markGeneratedAmounts(built.money.toJSON().amount);
  return built;
}

// ---- what the database holds ---------------------------------------------------------------

export interface StoredTransaction {
  id: string;
  kind: string;
  status: string;
  walletId: string;
  amount: string;
  currency: string;
  failureCode: string | null;
  observedBalance: string | null;
  observedCurrency: string | null;
  referenceExternalTransactionId: string | null;
  referenceTransactionId: string | null;
  attempts: number;
  nextAttemptAt: string | null;
  createdAt: string;
  processedAt: string | null;
  idempotencyKey: string;
  payloadHash: string;
}

const TRANSACTION_COLUMNS = `id, kind, status, wallet_id, amount::text AS amount, currency, failure_code,
       observed_balance_amount::text AS observed_balance, observed_balance_currency,
       reference_external_transaction_id, reference_transaction_id, attempts,
       to_json(next_attempt_at) #>> '{}' AS next_attempt_at,
       to_json(created_at) #>> '{}' AS created_at,
       to_json(processed_at) #>> '{}' AS processed_at,
       idempotency_key, payload_hash`;

interface TransactionColumns {
  id: string;
  kind: string;
  status: string;
  wallet_id: string;
  amount: string;
  currency: string;
  failure_code: string | null;
  observed_balance: string | null;
  observed_balance_currency: string | null;
  reference_external_transaction_id: string | null;
  reference_transaction_id: string | null;
  attempts: number;
  next_attempt_at: string | null;
  created_at: string;
  processed_at: string | null;
  idempotency_key: string;
  payload_hash: string;
}

/** A timestamptz rendered by to_json, as an ISO-8601 instant in UTC. */
function isoOf(value: string | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function storedFrom(row: TransactionColumns): StoredTransaction {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    walletId: row.wallet_id,
    amount: row.amount,
    currency: row.currency,
    failureCode: row.failure_code,
    observedBalance: row.observed_balance,
    observedCurrency: row.observed_balance_currency,
    referenceExternalTransactionId: row.reference_external_transaction_id,
    referenceTransactionId: row.reference_transaction_id,
    attempts: row.attempts,
    nextAttemptAt: isoOf(row.next_attempt_at),
    createdAt: isoOf(row.created_at) ?? '',
    processedAt: isoOf(row.processed_at),
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
  };
}

export async function storedTransaction(
  db: TestDatabase,
  id: string,
): Promise<StoredTransaction | undefined> {
  const rows = await db.sql<TransactionColumns>(
    `SELECT ${TRANSACTION_COLUMNS} FROM wager_transactions WHERE id = ?`,
    [id],
  );
  const row = rows[0];
  return row === undefined ? undefined : storedFrom(row);
}

/** The provider transactions of a wallet (OPENING left out), oldest first. */
export async function transactionsOf(
  db: TestDatabase,
  walletId: string,
): Promise<StoredTransaction[]> {
  const rows = await db.sql<TransactionColumns>(
    `SELECT ${TRANSACTION_COLUMNS} FROM wager_transactions
      WHERE wallet_id = ? AND kind <> 'OPENING' ORDER BY created_at, id`,
    [walletId],
  );
  return rows.map(storedFrom);
}

export async function walletState(
  db: TestDatabase,
  walletId: string,
): Promise<{ balance: string; version: number }> {
  const [row] = await db.sql<{ balance: string; version: number }>(
    'SELECT balance::text AS balance, version FROM wallets WHERE id = ?',
    [walletId],
  );
  if (row === undefined) {
    throw new Error(`wallet ${walletId} does not exist`);
  }
  return row;
}

export interface StoredEntry {
  transactionId: string;
  direction: string;
  amount: string;
  balanceBefore: string;
  balanceAfter: string;
  walletVersion: number;
}

export async function ledgerOf(db: TestDatabase, walletId: string): Promise<StoredEntry[]> {
  const rows = await db.sql<{
    transaction_id: string;
    direction: string;
    amount: string;
    balance_before: string;
    balance_after: string;
    wallet_version: number;
  }>(
    `SELECT transaction_id, direction, amount::text AS amount,
            balance_before::text AS balance_before, balance_after::text AS balance_after,
            wallet_version
       FROM wallet_ledger_entries WHERE wallet_id = ? ORDER BY wallet_version`,
    [walletId],
  );
  return rows.map((row) => ({
    transactionId: row.transaction_id,
    direction: row.direction,
    amount: row.amount,
    balanceBefore: row.balance_before,
    balanceAfter: row.balance_after,
    walletVersion: row.wallet_version,
  }));
}

export interface StoredEvent {
  id: string;
  aggregateId: string;
  eventType: string;
  payload: {
    eventId: string;
    eventType: string;
    aggregateId: string;
    correlationId: string;
    causationId?: string;
    occurredAt: string;
    version: number;
    data: Record<string, unknown>;
  };
  occurredAt: string;
}

/** The outbox rows of one transaction (every event carries data.transactionId), in order. */
export async function eventsOf(db: TestDatabase, transactionId: string): Promise<StoredEvent[]> {
  const rows = await db.sql<{
    id: string;
    aggregate_id: string;
    event_type: string;
    payload: StoredEvent['payload'] | string;
    occurred_at: string;
  }>(
    `SELECT id, aggregate_id, event_type, payload, to_json(occurred_at) #>> '{}' AS occurred_at
       FROM outbox_messages
      WHERE payload -> 'data' ->> 'transactionId' = ?
      ORDER BY occurred_at, id`,
    [transactionId],
  );
  return rows.map((row) => ({
    id: row.id,
    aggregateId: row.aggregate_id,
    eventType: row.event_type,
    payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload,
    occurredAt: isoOf(row.occurred_at) ?? '',
  }));
}

export async function inboxRow(
  db: TestDatabase,
  messageId: string,
): Promise<{ payloadHash: string; processedAt: string | null } | undefined> {
  const [row] = await db.sql<{ payload_hash: string; processed_at: string | null }>(
    `SELECT payload_hash, to_json(processed_at) #>> '{}' AS processed_at
       FROM inbox_messages WHERE consumer_name = ? AND message_id = ?`,
    [CONSUMER, messageId],
  );
  return row === undefined
    ? undefined
    : { payloadHash: row.payload_hash, processedAt: isoOf(row.processed_at) };
}

const TABLES = [
  'inbox_messages',
  'wager_transactions',
  'wallets',
  'wallet_ledger_entries',
  'system_ledger_entries',
  'outbox_messages',
] as const;

/** Row count and a digest of every row of the six tables a transaction writes. */
export async function tablesSnapshot(
  db: TestDatabase,
): Promise<Record<string, { count: number; digest: string }>> {
  const snapshot: Record<string, { count: number; digest: string }> = {};
  for (const table of TABLES) {
    const [row] = await db.sql<{ count: number; digest: string }>(
      `SELECT count(*)::integer AS count,
              md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) AS digest
         FROM ${table} t`,
    );
    snapshot[table] = row ?? { count: -1, digest: '' };
  }
  return snapshot;
}

/**
 * Wallet entries whose house counterpart is missing or does not cancel them (another transaction,
 * amount or currency, or the same direction), in wallet version order.
 */
export async function unbalancedEntriesOf(
  db: TestDatabase,
  walletId: string,
): Promise<{ id: string; walletVersion: number }[]> {
  const rows = await db.sql<{ id: string; wallet_version: number }>(
    `SELECT e.id, e.wallet_version
       FROM wallet_ledger_entries e
       LEFT JOIN system_ledger_entries s ON s.wallet_entry_id = e.id
      WHERE e.wallet_id = ?
        AND (s.wallet_entry_id IS NULL
             OR s.transaction_id <> e.transaction_id
             OR s.amount <> e.amount
             OR s.currency <> e.currency
             OR s.direction = e.direction)
      ORDER BY e.wallet_version`,
    [walletId],
  );
  return rows.map((row) => ({ id: row.id, walletVersion: row.wallet_version }));
}

/**
 * Section 13 invariant plus the shape of the ledger: the stored balance is the sum of the entries,
 * versions are consecutive from the first one (1, or 2 for a wallet opened at zero), each entry
 * starts where the previous one ended, the last one is the wallet's balance and version, and every
 * entry has the house counterpart that cancels it.
 */
export async function expectWalletIntact(db: TestDatabase, walletId: string): Promise<void> {
  const balances = await walletBalances(db, walletId);
  expect(balances.stored).toBe(balances.reconstructed);
  expect(await unbalancedEntriesOf(db, walletId)).toEqual([]);
  const wallet = await walletState(db, walletId);
  const entries = await ledgerOf(db, walletId);
  const first = entries[0];
  const last = entries.at(-1);
  if (first === undefined || last === undefined) {
    expect(wallet).toEqual({ balance: '0.00', version: 1 });
    return;
  }
  expect(first.balanceBefore).toBe('0.00');
  expect([1, 2]).toContain(first.walletVersion);
  expect(entries.map((entry) => entry.walletVersion)).toEqual(
    Array.from({ length: entries.length }, (_, index) => first.walletVersion + index),
  );
  const breaks = entries.filter(
    (entry, index) => index > 0 && entry.balanceBefore !== entries[index - 1]?.balanceAfter,
  );
  expect(breaks).toEqual([]);
  expect({ balance: last.balanceAfter, version: last.walletVersion }).toEqual(wallet);
}

/** Runs expectWalletIntact on every wallet of the database. */
export async function expectEveryWalletIntact(db: TestDatabase): Promise<number> {
  const wallets = await db.sql<{ id: string }>('SELECT id FROM wallets ORDER BY id');
  for (const { id } of wallets) {
    await expectWalletIntact(db, id);
  }
  return wallets.length;
}

// ---- concurrency ---------------------------------------------------------------------------

/** Resolves for everyone once `parties` callers are waiting on it. */
export function gate(parties: number): () => Promise<void> {
  let arrived = 0;
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return () => {
    arrived += 1;
    if (arrived === parties) {
      open();
    }
    return opened;
  };
}

/** A second ORM on its own pool and context, so probes never queue behind the runs they watch. */
export function createObserver(db: TestDatabase): Promise<MikroORM> {
  return MikroORM.init({ ...buildMikroOrmOptions(db.config), contextName: 'observer' });
}

/** Backend pid of the current runner transaction. */
export async function backendPid(db: TestDatabase): Promise<number> {
  const [row] = await db.runner
    .transactionalEntityManager()
    .execute<{ pid: number }[]>('SELECT pg_backend_pid() AS pid');
  if (row === undefined) {
    throw new Error('pg_backend_pid() returned no row');
  }
  return row.pid;
}

/**
 * Polls until at least `minimum` sessions of this database wait for a lock and one of them is
 * blocked by `holder` itself (pg_blocking_pids). Only the first waiter of a row lock is blocked by
 * the holder; the later ones queue behind that waiter's tuple lock. Returns how many were waiting.
 */
export function waitForLockWaiters(
  observer: MikroORM,
  minimum: number,
  holder: number,
): Promise<number> {
  return pollUntil(
    `${minimum} sessions waiting for a lock, one blocked by backend ${holder}`,
    async () => {
      const [row] = await observer.em.fork().execute<{ waiting: number; blocked: number }[]>(
        `SELECT count(*)::integer AS waiting,
                count(*) FILTER (WHERE ?::integer = ANY(pg_blocking_pids(pid)))::integer AS blocked
           FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        [holder],
      );
      return row !== undefined && row.waiting >= minimum && row.blocked >= 1
        ? row.waiting
        : undefined;
    },
    { timeoutMs: 20_000, intervalMs: 5 },
  );
}

/** Interleaves lists: a1, b1, c1, a2, b2, ... */
export function interleave<T>(lists: readonly (readonly T[])[]): T[] {
  const longest = Math.max(0, ...lists.map((list) => list.length));
  const result: T[] = [];
  for (let index = 0; index < longest; index += 1) {
    for (const list of lists) {
      const item = list[index];
      if (item !== undefined) {
        result.push(item);
      }
    }
  }
  return result;
}
