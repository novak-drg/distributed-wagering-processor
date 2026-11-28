import type { ApiClient } from '../../integration/api/support.ts';
import type { TestDatabase } from '../../integration/support/database.ts';
import type { ScenarioContext } from '../scenarios/scenario.ts';
import type { ScenarioName } from './args.ts';
import { type ClosedLoopResult, type RequestRecord, runClosedLoop } from './closed-loop.ts';
import { cpuReportOf, cpuSnapshot } from './cpu.ts';
import type { LoadInstance } from './instances.ts';
import {
  counterDelta,
  counterDeltaByLabel,
  type GaugeSamples,
  type HistogramDelta,
  histogramDelta,
  type MetricsScrape,
  sampleOutboxGauges,
  scrapeAll,
} from './metrics.ts';
import { QUIET_LIMITS, waitForOutboxPublished, waitForQuiet } from './quiet.ts';
import type {
  CheckResult,
  HotClientsReport,
  OutboxGaugeSample,
  RepetitionReport,
} from './report.ts';
import { summarize } from './stats.ts';
import {
  type ClientAnswer,
  invariantChecks,
  mapLimit,
  NOT_EXERCISED,
  type SentTransactionFields,
  transactionsApplied,
} from './verify.ts';

// What every scenario's repetition shares: wallets opened over HTTP before any measurement, the
// submission of one transaction, the database counters around the window, the end-of-load wait
// and the invariants. An HTTP scenario only brings its requests and its oracle.

export const CURRENCY = 'BRL';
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

/** 200 PROCESSED: the success a new BET, WIN or REFUND expects. */
export function answeredProcessed(answer: TransactionAnswer): boolean {
  return answer.status === 200 && answer.body?.status === 'PROCESSED';
}

/** The kind, wallet and amount a submission's body asks for; undefined when it does not say. */
export function sentFieldsOf(body: JsonBody): SentTransactionFields | undefined {
  const { kind, walletId, money } = body as { kind?: unknown; walletId?: unknown; money?: unknown };
  const amount = (money as { amount?: unknown } | undefined)?.amount;
  return typeof kind === 'string' && typeof walletId === 'string' && typeof amount === 'string'
    ? { kind, walletId, amount }
    : undefined;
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
  const sent = sentFieldsOf(submission.body);
  return {
    key: submission.key,
    externalTransactionId,
    status: answer.status,
    ...(transactionId === undefined ? {} : { transactionId }),
    ...(transactionStatus === undefined ? {} : { transactionStatus }),
    ...(failureCode === undefined ? {} : { failureCode }),
    ...(sent === undefined ? {} : { sent }),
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

/** Between two gauge readings of a window. */
export const GAUGE_INTERVAL_MS = 1_000;

/**
 * The numbers that only the instances' /metrics give. The counters and histograms are differences
 * between a scrape when the measured interval opens and one taken once the system is quiet after
 * it, so they count everything the interval's requests caused, what was published after it too.
 */
export interface WindowMetrics {
  /** transient_failures_total by reason: lock conflicts that became failures, among others. */
  readonly transientFailures: Readonly<Record<string, number>>;
  /** wallet_lock_wait_seconds: lock conflicts that became waits. */
  readonly lockWait: HistogramDelta;
  /** outbox_publish_lag_seconds. */
  readonly publishLag: HistogramDelta;
  /** The largest of each gauge over gaugeSeries; NaN without a reading. */
  readonly pendingMax: number;
  readonly oldestAgeMaxSeconds: number;
  /** The outbox gauges of the first instance, every GAUGE_INTERVAL_MS; absent when not read. */
  readonly gaugeSeries?: readonly OutboxGaugeSample[];
  /** The queue counters, summed across instances; what the queue scenario reports. */
  readonly queue: {
    /** duplicate_deliveries_total. */
    readonly duplicateDeliveries: number;
    /** queue_messages_dead_lettered_total, every reason. */
    readonly deadLettered: number;
    /** queue_message_retries_total, every reason. */
    readonly retries: number;
    /** queue_message_handling_seconds, every disposition. */
    readonly handling: HistogramDelta;
  };
  readonly checks: readonly CheckResult[];
}

const NOT_READ: HistogramDelta = { bounds: [], cumulative: [], sum: Number.NaN, count: Number.NaN };

/**
 * Nothing could be read from /metrics: every number is NaN (null in report.json) and a failing
 * check says why, so the run does not pass without them.
 */
export function metricsNotRead(detail: string): WindowMetrics {
  return {
    transientFailures: {},
    lockWait: NOT_READ,
    publishLag: NOT_READ,
    pendingMax: Number.NaN,
    oldestAgeMaxSeconds: Number.NaN,
    queue: {
      duplicateDeliveries: Number.NaN,
      deadLettered: Number.NaN,
      retries: Number.NaN,
      handling: NOT_READ,
    },
    checks: [{ name: 'instance metrics read', passed: false, detail }],
  };
}

/** The differences between the opening and the closing scrape, with the gauge readings. */
export function windowMetricsOf(
  before: MetricsScrape,
  after: MetricsScrape,
  gauges: GaugeSamples,
): WindowMetrics {
  const max = (values: readonly number[]): number =>
    values.length === 0 ? Number.NaN : Math.max(...values);
  return {
    transientFailures: counterDeltaByLabel(before, after, 'transient_failures_total', 'reason'),
    lockWait: histogramDelta(before, after, 'wallet_lock_wait_seconds'),
    publishLag: histogramDelta(before, after, 'outbox_publish_lag_seconds'),
    pendingMax: max(gauges.samples.map((sample) => sample.pending)),
    oldestAgeMaxSeconds: max(gauges.samples.map((sample) => sample.oldestAgeSeconds)),
    gaugeSeries: gauges.samples,
    queue: {
      duplicateDeliveries: counterDelta(before, after, 'duplicate_deliveries_total'),
      deadLettered: counterDelta(before, after, 'queue_messages_dead_lettered_total'),
      retries: counterDelta(before, after, 'queue_message_retries_total'),
      handling: histogramDelta(before, after, 'queue_message_handling_seconds'),
    },
    checks: [
      {
        name: 'instance metrics read',
        passed: true,
        detail: `${after.perInstance.length} instances scraped when the interval opened and once quiet after it; ${gauges.samples.length} gauge readings, ${gauges.missing} missing`,
      },
    ],
  };
}

export interface WindowMetricsTiming {
  /** When the interval opens, from now: the opening scrape and the first gauge reading. */
  readonly startDelayMs: number;
  /** The last gauge reading is at or before this, from now; without it, until result(). */
  readonly gaugesEndDelayMs?: number;
}

/** The /metrics of a measured interval being read. */
export interface WindowMetricsReading {
  /** Resolves once the opening scrape is done, whatever its outcome; never rejects. */
  opened(): Promise<void>;
  /**
   * The closing scrape, taken now (once the system is quiet), and the differences from the
   * opening one. Never rejects: a failed scrape is a failing check.
   */
  result(): Promise<WindowMetrics>;
  /** Ends the gauge readings; for a repetition that stops before taking the result. */
  stop(): Promise<void>;
}

/**
 * Scrapes every instance when the interval opens, reads the outbox gauges of the first instance
 * every GAUGE_INTERVAL_MS from then on, and scrapes every instance again when result() is called.
 * A scrape renders its counters only after reading its gauge sources, so whoever must not miss an
 * observation of the first instants awaits opened() before starting the load.
 */
export function readWindowMetrics(
  instances: readonly LoadInstance[],
  timing: WindowMetricsTiming,
): WindowMetricsReading {
  const first = instances[0];
  if (first === undefined) {
    throw new Error('no instance to read metrics from');
  }
  const before = readingAt(timing.startDelayMs, () => scrapeAll(instances));
  const gauges = sampleOutboxGauges(first, {
    startDelayMs: timing.startDelayMs,
    ...(timing.gaugesEndDelayMs === undefined ? {} : { endDelayMs: timing.gaugesEndDelayMs }),
    intervalMs: GAUGE_INTERVAL_MS,
  });
  return {
    opened: () => before.settled(),
    async result() {
      try {
        const opened = await before.result();
        const closed = await scrapeAll(instances);
        return windowMetricsOf(opened, closed, await gauges.stop());
      } catch (error) {
        await gauges.stop();
        return metricsNotRead(
          `a scrape failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
    async stop() {
      before.cancel();
      await gauges.stop();
    },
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
  /** One request of one client; never throws. Its record says whether it succeeded. */
  readonly request: (worker: number, iteration: number) => Promise<RequestRecord>;
  /** The scenario's own checks (its oracle), run once the system is quiet. */
  readonly verify: (metrics: WindowMetrics) => Promise<readonly CheckResult[]>;
  /**
   * Clients on a hot wallet, driven in the same window as the others and reported apart (the
   * hot-cold scenario); `request` is then the cold wallets' clients alone.
   */
  readonly hot?: {
    readonly concurrency: number;
    /** One request of hot client `worker`, numbered from 0; never throws. */
    readonly request: (worker: number, iteration: number) => Promise<RequestRecord>;
  };
}

/** What the hot wallet's clients measured in a window. */
export function hotClientsReportOf(
  concurrency: number,
  loop: ClosedLoopResult,
  expectedStatuses: ReadonlySet<number>,
): HotClientsReport {
  return {
    concurrency,
    throughputPerSecond: loop.completedInWindow / (loop.windowMs / 1000),
    latency: summarize(loop.samplesMs),
    byStatus: loop.byStatus,
    byCode: loop.byCode,
    errorRate: errorRateOf(loop.byStatus, expectedStatuses) ?? Number.NaN,
    completedInWindow: loop.completedInWindow,
    inFlightAtEnd: loop.inFlightAtEnd,
  };
}

/** The window checks of the hot wallet's clients, named apart from the others'. */
export function hotWindowChecks(loop: ClosedLoopResult): CheckResult[] {
  return windowChecks(loop).map((check) => ({ ...check, name: `${check.name} (hot wallet)` }));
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

interface TimedReading<T> {
  /** The reading: the timer's, or one taken now when the timer has not fired yet. */
  result(): Promise<T>;
  /** Resolves once the timer's reading is done, whatever its outcome; never triggers it early. */
  settled(): Promise<void>;
  /** Drops the timer if it has not fired yet; settled() then resolves at once. */
  cancel(): void;
}

/** A reading taken by a timer at `delayMs`, or right away when its result is asked before. */
function readingAt<T>(delayMs: number, read: () => Promise<T>): TimedReading<T> {
  let reading: Promise<T> | undefined;
  let markStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const start = (): Promise<T> => {
    if (reading === undefined) {
      reading = read();
      // Handled when result() is awaited; until then a failure must not count as unhandled.
      reading.catch(() => {});
      markStarted();
    }
    return reading;
  };
  const timer = setTimeout(start, delayMs);
  return {
    result: () => {
      clearTimeout(timer);
      return start();
    },
    settled: async () => {
      await started;
      await reading?.then(
        () => {},
        () => {},
      );
    },
    cancel: () => {
      clearTimeout(timer);
      markStarted();
    },
  };
}

/**
 * Errors among the requests that started in the window: those with a status the scenario does not
 * expect. Undefined without any request.
 */
export function errorRateOf(
  byStatus: Readonly<Record<string, number>>,
  expected: ReadonlySet<number>,
): number | undefined {
  let total = 0;
  let errors = 0;
  for (const [status, requests] of Object.entries(byStatus)) {
    total += requests;
    if (!expected.has(Number(status))) {
      errors += requests;
    }
  }
  return total === 0 ? undefined : errors / total;
}

/** The share of the window's requests that must end in the success their operation expects. */
export const MIN_SUCCESS_SHARE = 0.5;

/**
 * The checks of the load itself: requests started in the window, and at least half of them
 * answered with the success their operation expects, so a server that answers but applies
 * nothing (every request a 503, say) fails.
 */
export function windowChecks(loop: ClosedLoopResult): CheckResult[] {
  const started = loop.samplesMs.length;
  return [
    {
      name: 'requests in the window',
      passed: started > 0,
      detail: `${started} started in the window (latency and outcomes), ${loop.completedInWindow} finished in it (throughput), ${loop.inFlightAtEnd} in flight at its end, ${loop.requestsSent} sent`,
    },
    {
      name: 'requests answered as expected',
      passed: started > 0 && loop.succeeded / started >= MIN_SUCCESS_SHARE,
      detail: `${started === 0 ? `${NOT_EXERCISED}: ` : ''}${loop.succeeded} of ${started} requests started in the window had the success their operation expects; at least ${MIN_SUCCESS_SHARE * 100}% required`,
    },
  ];
}

// ---- the end of any repetition -------------------------------------------------------------

/** The measured part of a repetition, in epoch milliseconds of the host clock. */
export interface MeasuredInterval {
  readonly startEpochMs: number;
  readonly endEpochMs: number;
}

type QueueReport = NonNullable<RepetitionReport['queue']>;
/** The queue fields that /metrics give; finishRepetition fills them from the window's reading. */
type QueueCounters = 'duplicateDeliveries' | 'deadLettered' | 'retries' | 'handling';

/**
 * What the queue scenario measured itself; the counters of /metrics may be left out, since
 * finishRepetition always sets them from the window's reading.
 */
export type QueueMeasurement = Omit<QueueReport, QueueCounters> &
  Partial<Pick<QueueReport, QueueCounters>>;

/** The fields of a report that the load itself measured; finishRepetition fills the others. */
export type LoadMeasurement = Omit<
  RepetitionReport,
  'deadlocks' | 'transientFailures' | 'lockWait' | 'outbox' | 'checks' | 'queue'
> & { readonly queue?: QueueMeasurement };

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
  /**
   * The /metrics of the measured interval, started with readWindowMetrics when it opened; its
   * result is taken once the system is quiet. Without it, the metrics check fails.
   */
  readonly metrics?: WindowMetricsReading;
  /** The scenario's own checks (its oracle), run once the system is quiet, with the metrics. */
  readonly verify: (metrics: WindowMetrics) => Promise<readonly CheckResult[]>;
}

/**
 * The end of a repetition, once its load is over: the instances still running, the outbox drain
 * and the wait for quiet, the deadlocks since `statsBefore`, the outbox lag of the events of the
 * interval, what /metrics tell (the closing scrape is taken here, once quiet), the invariants on
 * the repetition's wallets, at least one transaction applied and the scenario's oracle. Returns
 * the whole report: `measurement` plus all of that, with the queue counters of /metrics set on
 * `measurement.queue` when there is one.
 */
export async function finishRepetition(end: RepetitionEnd): Promise<RepetitionReport> {
  const { context, interval } = end;
  const { db, queues } = context;
  const checks: CheckResult[] = [...end.loadChecks, instancesRunningCheck(context)];

  let drainMs = Number.NaN;
  try {
    const drainedAt = await waitForOutboxPublished(db, QUIET_LIMITS);
    drainMs = Math.max(0, epochMsOf(drainedAt) - interval.endEpochMs);
    await waitForQuiet(db, queues, QUIET_LIMITS);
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
  const metrics =
    end.metrics === undefined
      ? metricsNotRead('no /metrics were read for this repetition')
      : await end.metrics.result();
  checks.push(
    ...(await invariantChecks(db, end.walletIds, {
      deadlocks,
      reconcileWith: liveApi(context) ?? null,
    })),
    await transactionsApplied(db, end.walletIds),
    ...(await end.verify(metrics)),
    ...metrics.checks,
  );

  const { queue, ...measured } = end.measurement;
  return {
    ...measured,
    ...(queue === undefined ? {} : { queue: { ...queue, ...metrics.queue } }),
    deadlocks,
    transientFailures: metrics.transientFailures,
    lockWait: metrics.lockWait,
    outbox: {
      lag,
      drainMs,
      pendingMax: metrics.pendingMax,
      oldestAgeMaxSeconds: metrics.oldestAgeMaxSeconds,
      publishLag: metrics.publishLag,
      ...(metrics.gaugeSeries === undefined ? {} : { gaugeSeries: metrics.gaugeSeries }),
    },
    checks,
  };
}

/**
 * One repetition of an HTTP scenario: the closed loop (a second one beside it for the plan's hot
 * clients) with the database counters and the CPU read at the edges of the window and the /metrics
 * from its opening, then finishRepetition over the window.
 */
export async function runHttpRepetition(plan: HttpRepetitionPlan): Promise<RepetitionReport> {
  const { context } = plan;
  const { db, options, instances } = context;
  assertInstancesRunning(context);
  const warmupMs = options.warmupSeconds * 1000;
  const durationMs = options.durationSeconds * 1000;
  const pids = instances.map((instance) => instance.pid);

  const before = await readDatabaseStats(db);
  const atStart = readingAt(warmupMs, () => readDatabaseStats(db));
  const atEnd = readingAt(warmupMs + durationMs, () => readDatabaseStats(db));
  const cpuAtStart = readingAt(warmupMs, () => cpuSnapshot(pids));
  const cpuAtEnd = readingAt(warmupMs + durationMs, () => cpuSnapshot(pids));
  const metrics = readWindowMetrics(instances, {
    startDelayMs: warmupMs,
    gaugesEndDelayMs: warmupMs + durationMs,
  });
  try {
    const { hot } = plan;
    // Started in the same tick, so both windows open and close together.
    const [loop, hotLoop] = await Promise.all([
      runClosedLoop({ concurrency: plan.concurrency, warmupMs, durationMs, request: plan.request }),
      hot === undefined
        ? undefined
        : runClosedLoop({
            concurrency: hot.concurrency,
            warmupMs,
            durationMs,
            request: hot.request,
          }),
    ]);
    const [windowStart, windowEnd, cpuFrom, cpuTo] = await Promise.all([
      atStart.result(),
      atEnd.result(),
      cpuAtStart.result(),
      cpuAtEnd.result(),
    ]);
    const windowSeconds = loop.windowMs / 1000;

    return await finishRepetition({
      context,
      statsBefore: before,
      interval: {
        startEpochMs: epochMsOf(loop.windowStartMs),
        endEpochMs: epochMsOf(loop.windowEndMs),
      },
      measurement: {
        repetition: plan.repetition,
        windowMs: loop.windowMs,
        throughputPerSecond: loop.completedInWindow / windowSeconds,
        latency: summarize(loop.samplesMs),
        byStatus: loop.byStatus,
        byCode: loop.byCode,
        errorRate: errorRateOf(loop.byStatus, plan.expectedStatuses) ?? Number.NaN,
        inFlightAtEnd: loop.inFlightAtEnd,
        completedInWindow: loop.completedInWindow,
        httpRequestsPerSecond: loop.httpRequestsCompletedInWindow / windowSeconds,
        throughputSeries: loop.completedPerSecond,
        generatorCpuPercent: loop.generatorCpuPercent,
        cpu: cpuReportOf(instances, cpuFrom, cpuTo),
        sqlCommitsPerSecond: commitsPerSecond(windowStart, windowEnd),
        ...(hot === undefined || hotLoop === undefined
          ? {}
          : { hot: hotClientsReportOf(hot.concurrency, hotLoop, plan.expectedStatuses) }),
      },
      loadChecks: [
        ...windowChecks(loop),
        ...(hotLoop === undefined ? [] : hotWindowChecks(hotLoop)),
      ],
      walletIds: plan.walletIds,
      metrics,
      verify: plan.verify,
    });
  } finally {
    await metrics.stop();
  }
}
