import type { ApiClient } from '../../integration/api/support.ts';
import type { TestDatabase } from '../../integration/support/database.ts';
import type { ScenarioContext } from '../scenarios/scenario.ts';
import type { ScenarioName } from './args.ts';
import { type RequestRecord, runClosedLoop } from './closed-loop.ts';
import type { HistogramDelta } from './metrics.ts';
import { waitForOutboxPublished, waitForQuiet } from './quiet.ts';
import type { CheckResult, RepetitionReport } from './report.ts';
import { summarize } from './stats.ts';
import { type ClientAnswer, invariantChecks, mapLimit } from './verify.ts';

// What every scenario's repetition shares: wallets opened over HTTP before any measurement, the
// submission of one transaction, the database counters around the window, the end-of-load wait
// and the invariants. An HTTP scenario only brings its requests and its oracle.

export const CURRENCY = 'BRL';
/** How long the system may take to become quiet after the load; not quiet by then is a failure. */
export const QUIET_TIMEOUT_MS = 120_000;
/**
 * One request's deadline: far above anything the server can take (5 s for a pooled connection,
 * 5 s of lock wait, 15 s per statement), so it only ends a request that would never answer.
 */
export const REQUEST_TIMEOUT_MS = 60_000;
const OPEN_PARALLELISM = 16;

// ---- wallets -------------------------------------------------------------------------------

export interface LoadWallet {
  readonly id: string;
  readonly playerId: string;
  /** Decimal text with 2 places. */
  readonly initialBalance: string;
}

/** Players opened per run, so every player id of a run is load-<runId>-<n> and unique. */
const playersOpened = new Map<string, number>();

/**
 * Opens `count` wallets in BRL with `initialBalance` through POST /wallets, spread over the
 * instances, before anything is measured. Each answer must be 201.
 */
export async function openWallets(
  context: ScenarioContext,
  count: number,
  initialBalance: string,
): Promise<LoadWallet[]> {
  const first = playersOpened.get(context.runId) ?? 0;
  playersOpened.set(context.runId, first + count);
  const indexes = Array.from({ length: count }, (_, index) => index);
  return mapLimit(indexes, OPEN_PARALLELISM, async (index) => {
    const playerId = `load-${context.runId}-${first + index + 1}`;
    const api = context.apis[index % context.apis.length];
    if (api === undefined) {
      throw new Error('no instance to open wallets on');
    }
    const response = await api.post('/wallets', {
      playerId,
      initialBalance: { amount: initialBalance, currency: CURRENCY },
    });
    const id = response.body.id;
    if (response.status !== 201 || typeof id !== 'string') {
      throw new Error(`opening a wallet answered ${response.status}`);
    }
    return { id, playerId, initialBalance };
  });
}

// ---- one transaction -----------------------------------------------------------------------

export type JsonBody = Record<string, unknown>;

/** What makes a provider transaction id unique within a run. */
export interface ExternalIdParts {
  readonly scenario: ScenarioName;
  readonly instances: number;
  /** Clients of the block; 0 for the queue scenario, which has none. */
  readonly concurrency: number;
  readonly repetition: number;
  readonly worker: number;
  readonly iteration: number;
}

/**
 * <scenario>-<instances>-<concurrency>-<repetition>-<worker>-<iteration>. The number of clients is
 * part of it because one instance group runs two blocks of the same scenario.
 */
export function externalTransactionIdOf(parts: ExternalIdParts): string {
  const { scenario, instances, concurrency, repetition, worker, iteration } = parts;
  return `${scenario}-${instances}-${concurrency}-${repetition}-${worker}-${iteration}`;
}

/** The default key of the API: {providerId}:{externalTransactionId}. */
export function idempotencyKeyOf(providerId: string, externalTransactionId: string): string {
  return `${providerId}:${externalTransactionId}`;
}

export interface TransactionSubmission {
  readonly key: string;
  readonly body: JsonBody;
}

export interface TransactionAnswer {
  /** 0 when no response came. */
  readonly status: number;
  /** The parsed response body; absent without a response or when it was not JSON. */
  readonly body?: JsonBody;
  /** The error's name, and its code when it has a short one, when no response came. */
  readonly errorName?: string;
}

const SHORT_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

/** The name of a network error, with its code when that is a short token: TypeError:ECONNREFUSED. */
export function networkErrorName(error: unknown): string {
  if (!(error instanceof Error)) {
    return typeof error;
  }
  const { code } = error as { code?: unknown };
  return typeof code === 'string' && SHORT_CODE.test(code) ? `${error.name}:${code}` : error.name;
}

/** POST /wagering/transactions with the submission's key; never throws. */
export async function postTransaction(
  baseUrl: string,
  submission: TransactionSubmission,
): Promise<TransactionAnswer> {
  try {
    const response = await fetch(`${baseUrl}/wagering/transactions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Idempotency-Key': submission.key },
      body: JSON.stringify(submission.body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    try {
      return { status: response.status, body: JSON.parse(text) as JsonBody };
    } catch {
      return { status: response.status };
    }
  } catch (error) {
    return { status: 0, errorName: networkErrorName(error) };
  }
}

/** The closed loop's record of an answer: its status and the error body's code or failureCode. */
export function requestRecordOf(answer: TransactionAnswer): RequestRecord {
  if (answer.status === 0) {
    return { status: 0, code: answer.errorName ?? 'unknown' };
  }
  const code = answer.body?.code ?? answer.body?.failureCode;
  return typeof code === 'string' ? { status: answer.status, code } : { status: answer.status };
}

/** The oracle's view of an answer to a submission of `externalTransactionId`. */
export function clientAnswerOf(
  submission: TransactionSubmission,
  externalTransactionId: string,
  answer: TransactionAnswer,
): ClientAnswer {
  const { body } = answer;
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' ? value : undefined;
  const transactionId = text(body?.transactionId);
  const transactionStatus = text(body?.status);
  const failureCode = text(body?.failureCode);
  return {
    key: submission.key,
    externalTransactionId,
    status: answer.status,
    ...(transactionId === undefined ? {} : { transactionId }),
    ...(transactionStatus === undefined ? {} : { transactionStatus }),
    ...(failureCode === undefined ? {} : { failureCode }),
  };
}

// ---- the database around a window ----------------------------------------------------------

export interface DatabaseStats {
  /** pg_stat_database.xact_commit of the run's database. */
  readonly xactCommit: number;
  readonly deadlocks: number;
  /** performance.now() of the reading. */
  readonly at: number;
}

/**
 * The commit and deadlock counters of the run's database. PostgreSQL publishes a backend's
 * counters about once a second while it is busy and at its exit, so a reading lags the truth by
 * up to that much.
 */
export async function readDatabaseStats(db: TestDatabase): Promise<DatabaseStats> {
  const [row] = await db.sql<{ xactCommit: number; deadlocks: number }>(
    `SELECT xact_commit::float8 AS "xactCommit", deadlocks::float8 AS deadlocks
       FROM pg_stat_database WHERE datname = current_database()`,
  );
  if (row === undefined) {
    throw new Error('pg_stat_database has no row for the run database');
  }
  return { xactCommit: row.xactCommit, deadlocks: row.deadlocks, at: performance.now() };
}

/** Commits per second between two readings. */
export function commitsPerSecond(from: DatabaseStats, to: DatabaseStats): number {
  const seconds = (to.at - from.at) / 1000;
  return seconds > 0 ? (to.xactCommit - from.xactCommit) / seconds : 0;
}

/**
 * published_at − occurred_at, in milliseconds, of every outbox event that occurred in
 * [fromEpochMs, toEpochMs): both instants written by the instances, on the host's clock.
 */
export async function outboxLagMs(
  db: TestDatabase,
  fromEpochMs: number,
  toEpochMs: number,
): Promise<Float64Array> {
  const rows = await db.sql<{ lagMs: number }>(
    `SELECT (EXTRACT(EPOCH FROM (published_at - occurred_at)) * 1000)::float8 AS "lagMs"
       FROM outbox_messages
      WHERE occurred_at >= ?::timestamptz AND occurred_at < ?::timestamptz
        AND published_at IS NOT NULL`,
    [new Date(fromEpochMs).toISOString(), new Date(toEpochMs).toISOString()],
  );
  return Float64Array.from(rows, (row) => row.lagMs);
}

/** Epoch milliseconds of a performance.now() value. */
export const epochMsOf = (performanceMs: number): number => performance.timeOrigin + performanceMs;

// ---- what the instances' /metrics tell -----------------------------------------------------

/** The numbers of a window that only the instances' /metrics give. */
export interface WindowMetrics {
  readonly transientFailures: Readonly<Record<string, number>>;
  readonly lockWait: HistogramDelta;
  readonly publishLag: HistogramDelta;
  readonly pendingMax: number;
  readonly oldestAgeMaxSeconds: number;
  readonly checks: readonly CheckResult[];
}

const NOT_READ: HistogramDelta = { bounds: [], cumulative: [], sum: Number.NaN, count: Number.NaN };

/**
 * Nothing is read from /metrics yet: every number is NaN (null in report.json) and a failing check
 * says so, so no run passes without them.
 */
export function metricsNotRead(): WindowMetrics {
  return {
    transientFailures: {},
    lockWait: NOT_READ,
    publishLag: NOT_READ,
    pendingMax: Number.NaN,
    oldestAgeMaxSeconds: Number.NaN,
    checks: [
      {
        name: 'instance metrics read',
        passed: false,
        detail: 'the /metrics of the instances are not read yet',
      },
    ],
  };
}

// ---- one HTTP repetition -------------------------------------------------------------------

export interface HttpRepetitionPlan {
  readonly context: ScenarioContext;
  readonly repetition: number;
  readonly concurrency: number;
  /** HTTP statuses the scenario expects; any other counts in the error rate. */
  readonly expectedStatuses: ReadonlySet<number>;
  /** The wallets of the repetition: the invariants run on them. */
  readonly walletIds: readonly string[];
  /** One request of one client; never throws. */
  readonly request: (worker: number, iteration: number) => Promise<RequestRecord>;
  /** The scenario's own checks (its oracle), run once the system is quiet. */
  readonly verify: () => Promise<readonly CheckResult[]>;
}

/** Throws when an instance of the context is not running: the repetition cannot run. */
export function assertInstancesRunning(context: ScenarioContext): void {
  const dead = context.instances.filter((instance) => !instance.running);
  if (dead.length > 0) {
    throw new Error(`instances not running: ${dead.map((instance) => instance.name).join(', ')}`);
  }
}

/** Every instance still running after the load. */
export function instancesRunningCheck(context: ScenarioContext): CheckResult {
  const dead = context.instances.filter((instance) => !instance.running);
  return {
    name: 'instances running',
    passed: dead.length === 0,
    detail: `${context.instances.length} instances, ${dead.length} exited${dead.length === 0 ? '' : `: ${dead.map((i) => i.name).join(', ')}`}`,
  };
}

/** The client of the first instance still running; undefined when none is. */
export function liveApi(context: ScenarioContext): ApiClient | undefined {
  const index = context.instances.findIndex((instance) => instance.running);
  return index < 0 ? undefined : context.apis[index];
}

/** A reading taken by a timer at `delayMs`, or right away when awaited before it fired. */
function readingAt<T>(delayMs: number, read: () => Promise<T>): { result: () => Promise<T> } {
  let reading: Promise<T> | undefined;
  const timer = setTimeout(() => {
    reading = read();
  }, delayMs);
  return {
    result: () => {
      clearTimeout(timer);
      reading ??= read();
      return reading;
    },
  };
}

/** Errors among the window's requests: those with a status the scenario does not expect. */
export function errorRateOf(
  byStatus: Readonly<Record<string, number>>,
  expected: ReadonlySet<number>,
): number {
  let total = 0;
  let errors = 0;
  for (const [status, requests] of Object.entries(byStatus)) {
    total += requests;
    if (!expected.has(Number(status))) {
      errors += requests;
    }
  }
  return total === 0 ? 0 : errors / total;
}

// ---- the end of any repetition -------------------------------------------------------------

/** The measured part of a repetition, in epoch milliseconds of the host clock. */
export interface MeasuredInterval {
  readonly startEpochMs: number;
  readonly endEpochMs: number;
}

/** The fields of a report that the load itself measured; finishRepetition fills the others. */
export type LoadMeasurement = Omit<
  RepetitionReport,
  'deadlocks' | 'transientFailures' | 'lockWait' | 'outbox' | 'checks'
>;

export interface RepetitionEnd {
  readonly context: ScenarioContext;
  /** pg_stat_database read before the load began: the repetition's deadlocks count from it. */
  readonly statsBefore: DatabaseStats;
  /** The outbox lag covers the events that occurred in it; the drain is timed from its end. */
  readonly interval: MeasuredInterval;
  readonly measurement: LoadMeasurement;
  /** Checks of the load itself (the requests or messages sent), first in the report. */
  readonly loadChecks: readonly CheckResult[];
  /** The wallets of the repetition: the invariants run on them. */
  readonly walletIds: readonly string[];
  /** The scenario's own checks (its oracle), run once the system is quiet. */
  readonly verify: () => Promise<readonly CheckResult[]>;
}

/**
 * The end of a repetition, once its load is over: the instances still running, the outbox drain
 * and the wait for quiet, the deadlocks since `statsBefore`, the outbox lag of the events of the
 * interval, the invariants on the repetition's wallets, the scenario's oracle and what /metrics
 * tell. Returns the whole report: `measurement` plus all of that.
 */
export async function finishRepetition(end: RepetitionEnd): Promise<RepetitionReport> {
  const { context, interval } = end;
  const { db, queues } = context;
  const checks: CheckResult[] = [...end.loadChecks, instancesRunningCheck(context)];

  let drainMs = Number.NaN;
  try {
    const drainedAt = await waitForOutboxPublished(db, QUIET_TIMEOUT_MS);
    drainMs = Math.max(0, epochMsOf(drainedAt) - interval.endEpochMs);
    await waitForQuiet(db, queues, QUIET_TIMEOUT_MS);
    checks.push({ name: 'quiet after the load', passed: true });
  } catch (error) {
    checks.push({
      name: 'quiet after the load',
      passed: false,
      detail: error instanceof Error ? error.message : String(error),
    });
  }
  const after = await readDatabaseStats(db);
  const deadlocks = after.deadlocks - end.statsBefore.deadlocks;

  const lag = summarize(await outboxLagMs(db, interval.startEpochMs, interval.endEpochMs));
  const metrics = metricsNotRead();
  const api = liveApi(context);
  checks.push(
    ...(await invariantChecks(db, end.walletIds, {
      deadlocks,
      ...(api === undefined ? {} : { api }),
    })),
    ...(await end.verify()),
    ...metrics.checks,
  );

  return {
    ...end.measurement,
    deadlocks,
    transientFailures: metrics.transientFailures,
    lockWait: metrics.lockWait,
    outbox: {
      lag,
      drainMs,
      pendingMax: metrics.pendingMax,
      oldestAgeMaxSeconds: metrics.oldestAgeMaxSeconds,
      publishLag: metrics.publishLag,
    },
    checks,
  };
}

/**
 * One repetition of an HTTP scenario: the closed loop with the database counters read at the
 * edges of the window, then finishRepetition over the window.
 */
export async function runHttpRepetition(plan: HttpRepetitionPlan): Promise<RepetitionReport> {
  const { context } = plan;
  const { db, options } = context;
  assertInstancesRunning(context);
  const warmupMs = options.warmupSeconds * 1000;
  const durationMs = options.durationSeconds * 1000;

  const before = await readDatabaseStats(db);
  const atStart = readingAt(warmupMs, () => readDatabaseStats(db));
  const atEnd = readingAt(warmupMs + durationMs, () => readDatabaseStats(db));
  const loop = await runClosedLoop({
    concurrency: plan.concurrency,
    warmupMs,
    durationMs,
    request: plan.request,
  });
  const [windowStart, windowEnd] = await Promise.all([atStart.result(), atEnd.result()]);

  return finishRepetition({
    context,
    statsBefore: before,
    interval: {
      startEpochMs: epochMsOf(loop.windowStartMs),
      endEpochMs: epochMsOf(loop.windowEndMs),
    },
    measurement: {
      repetition: plan.repetition,
      windowMs: loop.windowMs,
      throughputPerSecond: loop.samplesMs.length / (loop.windowMs / 1000),
      latency: summarize(loop.samplesMs),
      byStatus: loop.byStatus,
      byCode: loop.byCode,
      errorRate: errorRateOf(loop.byStatus, plan.expectedStatuses),
      inFlightAtEnd: loop.inFlightAtEnd,
      generatorCpuPercent: loop.generatorCpuPercent,
      sqlCommitsPerSecond: commitsPerSecond(windowStart, windowEnd),
    },
    loadChecks: [
      {
        name: 'requests completed in the window',
        passed: loop.samplesMs.length > 0,
        detail: `${loop.samplesMs.length} in the window, ${loop.inFlightAtEnd} in flight at its end, ${loop.requestsSent} sent`,
      },
    ],
    walletIds: plan.walletIds,
    verify: plan.verify,
  });
}
