import { expect } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import type { TransactionRunnerOptions } from '../../../src/database/mikro-orm-transaction-runner.ts';
import type { Authenticator } from '../../../src/http/auth/authenticator.ts';
import { seriesKey } from '../../../src/platform/in-memory-metrics.ts';
import type { CounterName, MetricLabels } from '../../../src/shared/metrics.ts';
import { LogCapture, type LogRecord, type RunningApp, startApp } from '../support/app-factory.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId } from '../support/fixtures.ts';
import { pollUntil } from '../support/poll.ts';
import { expectWalletIntact } from '../wagering-application/support.ts';

// The real application over HTTP, on a database of its own per test file, with every log line
// captured. Requests go through fetch; nothing below the HTTP surface is called directly, except
// SQL to check what the database holds and PostgreSQL's own view of who waits for which lock.

export const PROVIDER = 'provider-a';
export const CURRENCY = 'BRL';
export const ROUND = 'round-987';
export const GAME = 'fortune-chimp';
export const IDEMPOTENCY_KEY = 'Idempotency-Key';
export const CORRELATION_ID = 'x-correlation-id';

export type JsonBody = Record<string, unknown>;

export interface ApiResponse {
  status: number;
  headers: Headers;
  /** The raw response text. */
  text: string;
  body: JsonBody;
}

export interface RequestOptions {
  /** Serialized with JSON.stringify and sent as application/json. */
  json?: unknown;
  /** Sent as is, as application/json; for malformed or oversized bodies. */
  raw?: string;
  headers?: Record<string, string>;
}

export class ApiClient {
  /** `defaultHeaders` go with every request, such as credentials. */
  constructor(
    readonly baseUrl: string,
    private readonly defaultHeaders: Readonly<Record<string, string>> = {},
  ) {}

  async request(method: string, path: string, options: RequestOptions = {}): Promise<ApiResponse> {
    const headers: Record<string, string> = { ...this.defaultHeaders, ...options.headers };
    let body: string | undefined;
    if (options.json !== undefined || options.raw !== undefined) {
      headers['content-type'] = 'application/json';
      body = options.raw ?? JSON.stringify(options.json);
    }
    const response = await fetch(`${this.baseUrl}${path}`, { method, headers, body });
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      text,
      body: text === '' ? {} : (JSON.parse(text) as JsonBody),
    };
  }

  get(path: string, headers?: Record<string, string>): Promise<ApiResponse> {
    return this.request('GET', path, { headers });
  }

  post(path: string, json?: unknown, headers?: Record<string, string>): Promise<ApiResponse> {
    return this.request('POST', path, { json, headers });
  }
}

export interface ApiContextOptions {
  transactionRunnerOptions?: TransactionRunnerOptions;
  authenticator?: Authenticator;
}

/**
 * One test file's world: its database, the application on it, the captured logs and the texts no
 * log line may contain (player ids, amounts, balances and idempotency keys used by the file).
 */
export interface ApiContext {
  readonly db: TestDatabase;
  readonly app: RunningApp;
  readonly api: ApiClient;
  readonly logs: LogCapture;
  /** Player ids and keys: no log line may contain them anywhere. */
  readonly secretTexts: Set<string>;
  /** Amounts and balances: no string in any log line may contain them. */
  readonly secretAmounts: Set<string>;
  close(): Promise<void>;
}

export async function startApi(options: ApiContextOptions = {}): Promise<ApiContext> {
  const db = await createTestDatabase();
  const logs = new LogCapture();
  let app: RunningApp;
  try {
    app = await startApp(db.config, { logs, ...options });
  } catch (error) {
    await db.drop();
    throw error;
  }
  return {
    db,
    app,
    api: new ApiClient(app.baseUrl),
    logs,
    secretTexts: new Set(),
    secretAmounts: new Set(),
    // The application holds connections to the database, so it closes first.
    close: async () => {
      try {
        await app.close();
      } finally {
        await db.drop();
      }
    },
  };
}

/** A player id that no log line may contain. */
export function newPlayerId(ctx: ApiContext): string {
  const playerId = `player-${newId()}`;
  ctx.secretTexts.add(playerId);
  return playerId;
}

/** Amounts that no log line may contain. */
export function secretAmounts(ctx: ApiContext, ...amounts: string[]): void {
  for (const amount of amounts) {
    ctx.secretAmounts.add(amount);
  }
}

export function money(amount: string, currency = CURRENCY): { amount: string; currency: string } {
  return { amount, currency };
}

export interface WalletView {
  id: string;
  playerId: string;
  balance: { amount: string; currency: string };
  version: number;
}

/** POST /wallets with a new player; the response must be 201. */
export async function openWalletViaApi(
  ctx: ApiContext,
  balance: string,
  currency = CURRENCY,
): Promise<WalletView> {
  const playerId = newPlayerId(ctx);
  secretAmounts(ctx, balance);
  const response = await ctx.api.post('/wallets', {
    playerId,
    initialBalance: money(balance, currency),
  });
  expect(response.status).toBe(201);
  return response.body as unknown as WalletView;
}

export interface Submission {
  key: string;
  body: JsonBody;
}

/**
 * A BET of `amount` on `wallet` with a new external id and the default key
 * "{providerId}:{externalTransactionId}", unless overridden.
 */
export function bet(
  ctx: ApiContext,
  wallet: Pick<WalletView, 'id' | 'playerId'>,
  amount: string,
  overrides: JsonBody = {},
): Submission {
  secretAmounts(ctx, amount);
  const body: JsonBody = {
    providerId: PROVIDER,
    externalTransactionId: `ext-${newId()}`,
    playerId: wallet.playerId,
    walletId: wallet.id,
    roundId: ROUND,
    gameId: GAME,
    kind: 'BET',
    money: money(amount),
    ...overrides,
  };
  const key = `${String(body.providerId)}:${String(body.externalTransactionId)}`;
  ctx.secretTexts.add(key);
  return { key, body };
}

/** POST /wagering/transactions with the submission's key. */
export function submit(
  ctx: ApiContext,
  submission: Submission,
  headers: Record<string, string> = {},
): Promise<ApiResponse> {
  return ctx.api.post('/wagering/transactions', submission.body, {
    [IDEMPOTENCY_KEY]: submission.key,
    ...headers,
  });
}

/** The value of a counter the application recorded, 0 when it never was. */
export function counter(ctx: ApiContext, name: CounterName, labels?: MetricLabels): number {
  return ctx.app.metrics.snapshot().counters[seriesKey(name, labels)] ?? 0;
}

// ---- what the database holds ---------------------------------------------------------------

/** Provider transactions of a wallet (OPENING left out), oldest first. */
export async function storedTransactions(
  ctx: ApiContext,
  walletId: string,
): Promise<{ id: string; status: string; failureCode: string | null }[]> {
  const rows = await ctx.db.sql<{ id: string; status: string; failure_code: string | null }>(
    `SELECT id, status, failure_code FROM wager_transactions
      WHERE wallet_id = ? AND kind <> 'OPENING' ORDER BY created_at, id`,
    [walletId],
  );
  return rows.map((row) => ({ id: row.id, status: row.status, failureCode: row.failure_code }));
}

export async function debitCount(ctx: ApiContext, walletId: string): Promise<number> {
  const [row] = await ctx.db.sql<{ count: number }>(
    `SELECT count(*)::integer AS count FROM wallet_ledger_entries
      WHERE wallet_id = ? AND direction = 'DEBIT'`,
    [walletId],
  );
  return row?.count ?? -1;
}

/** Row counts of the five tables a request can write. */
export async function rowCounts(ctx: ApiContext): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of [
    'wallets',
    'wager_transactions',
    'wallet_ledger_entries',
    'outbox_messages',
    'inbox_messages',
  ]) {
    const [row] = await ctx.db.sql<{ count: number }>(
      `SELECT count(*)::integer AS count FROM ${table}`,
    );
    counts[table] = row?.count ?? -1;
  }
  return counts;
}

/**
 * Section 13 invariant on every wallet of the database: the reconciliation endpoint reports it
 * consistent, and SQL finds the balance equal to the sum of an unbroken ledger chain.
 */
export async function expectEveryWalletConsistent(ctx: ApiContext): Promise<number> {
  const wallets = await ctx.db.sql<{ id: string }>('SELECT id FROM wallets ORDER BY id');
  for (const { id } of wallets) {
    const response = await ctx.api.post(`/wallets/${id}/reconciliation`);
    expect(response.status).toBe(200);
    expect(response.body.consistent).toBe(true);
    expect(response.body.difference).toEqual({
      amount: '0.00',
      currency: (response.body.storedBalance as { currency: string }).currency,
    });
    expect(response.body.calculatedBalance).toEqual(response.body.storedBalance);
    await expectWalletIntact(ctx.db, id);
  }
  return wallets.length;
}

// ---- logs ----------------------------------------------------------------------------------

/** Fields that would carry a player, an amount, a balance or a key if they ever were logged. */
const FORBIDDEN_LOG_FIELDS = new Set([
  'playerId',
  'money',
  'amount',
  'balance',
  'initialBalance',
  'storedBalance',
  'calculatedBalance',
  'difference',
  'balanceBefore',
  'balanceAfter',
  'idempotencyKey',
  'payloadHash',
]);

/** Every string value and every key of a log record, `time` left out (it is not input). */
function stringsOf(value: unknown, keys: string[], strings: string[]): void {
  if (typeof value === 'string') {
    strings.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      stringsOf(item, keys, strings);
    }
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      keys.push(key);
      if (key !== 'time') {
        stringsOf(item, keys, strings);
      }
    }
  }
}

/**
 * No captured line holds a player id or key of this file anywhere, no string in it holds an amount
 * or balance used (numbers such as durationMs are not amounts: money never leaves as a number),
 * and no line has a field that carries such data.
 */
export function expectNoSensitiveLogs(ctx: ApiContext): number {
  const leaks: string[] = [];
  for (const line of ctx.logs.raw) {
    for (const secret of ctx.secretTexts) {
      if (line.includes(secret)) {
        leaks.push(`text in: ${line}`);
      }
    }
    const keys: string[] = [];
    const strings: string[] = [];
    stringsOf(JSON.parse(line) as LogRecord, keys, strings);
    for (const key of keys) {
      if (FORBIDDEN_LOG_FIELDS.has(key)) {
        leaks.push(`field ${key} in: ${line}`);
      }
    }
    for (const amount of ctx.secretAmounts) {
      if (strings.some((text) => text.includes(amount))) {
        leaks.push(`amount in: ${line}`);
      }
    }
  }
  expect(leaks).toEqual([]);
  return ctx.logs.raw.length;
}

// ---- locks and concurrency -----------------------------------------------------------------

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export interface LockHolder {
  /** Backend pid of the session that holds the locks. */
  readonly pid: number;
  /** Commits the holding transaction, which releases every lock. */
  release(): Promise<void>;
}

/** Locks the wallet rows in a transaction of `orm` and keeps them until release() is called. */
export async function holdWalletLocks(
  orm: MikroORM,
  walletIds: readonly string[],
): Promise<LockHolder> {
  const held = deferred<number>();
  const release = deferred<void>();
  const done = orm.em.fork().transactional(async (em) => {
    await em.execute(
      `SELECT id FROM wallets WHERE id IN (${walletIds.map(() => '?').join(', ')})
        ORDER BY id FOR UPDATE`,
      [...walletIds],
    );
    const [row] = await em.execute<{ pid: number }[]>('SELECT pg_backend_pid() AS pid');
    held.resolve(row?.pid ?? -1);
    await release.promise;
  });
  const pid = await Promise.race([
    held.promise,
    done.then(() => {
      throw new Error('the lock holder finished before holding');
    }),
  ]);
  return {
    pid,
    release: async () => {
      release.resolve();
      await done;
    },
  };
}

export interface LockWaiters {
  /** Sessions of this database waiting for a lock. */
  waiting: number;
  /** Those blocked by the holder itself (the first waiter of each locked row). */
  blockedByHolder: number;
}

/**
 * Polls PostgreSQL until at least `waiting` sessions of this database wait for a lock and at least
 * `blockedByHolder` of them are blocked by `holder` (pg_blocking_pids). Only the first waiter of a
 * row is blocked by the holder; later ones queue behind that waiter's tuple lock.
 */
export function waitForLockWaiters(
  observer: MikroORM,
  holder: number,
  minimum: LockWaiters,
): Promise<LockWaiters> {
  return pollUntil(
    `${minimum.waiting} sessions waiting, ${minimum.blockedByHolder} blocked by backend ${holder}`,
    async () => {
      const [row] = await observer.em.fork().execute<LockWaiters[]>(
        `SELECT count(*)::integer AS waiting,
                count(*) FILTER (WHERE ?::integer = ANY(pg_blocking_pids(pid)))::integer
                  AS "blockedByHolder"
           FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        [holder],
      );
      return row !== undefined &&
        row.waiting >= minimum.waiting &&
        row.blockedByHolder >= minimum.blockedByHolder
        ? row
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
