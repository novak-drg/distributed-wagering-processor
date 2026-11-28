import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { LoadOptions, ScenarioName } from './args.ts';
import type { CpuReport } from './cpu.ts';
import type { EnvironmentRecord } from './environment.ts';
import type { HistogramDelta } from './metrics.ts';
import { renderMarkdown } from './report-markdown.ts';
import { type LatencySummary, type Spread, spreadOfPresent } from './stats.ts';

// The report of a run: everything measured and every check, as data. report.json is this object;
// report.md is its rendering. Nothing here holds a player id, a key, a payload or an amount.

export interface CheckResult {
  readonly name: string;
  readonly passed: boolean;
  /** Counts, wallet ids and house-wide totals; never a player's amount or id. */
  readonly detail?: string;
}

/**
 * One reading of the outbox gauges from the /metrics of the first instance. The gauges are global,
 * so one instance is enough and they are never summed across instances.
 */
export interface OutboxGaugeSample {
  /** Milliseconds since the measured window opened. */
  readonly atMs: number;
  /** outbox_pending_messages. */
  readonly pending: number;
  /** outbox_oldest_pending_age_seconds. */
  readonly oldestAgeSeconds: number;
}

/** The clients on the hot wallet of a hot-cold repetition, in the same window as the others. */
export interface HotClientsReport {
  readonly concurrency: number;
  /** Requests that finished inside the window ÷ its duration. */
  readonly throughputPerSecond: number;
  /** Every request that started inside the window, those that ended after it included. */
  readonly latency: LatencySummary;
  readonly byStatus: Readonly<Record<string, number>>;
  readonly byCode: Readonly<Record<string, number>>;
  /** Share of unexpected statuses among those requests; NaN without any (null in report.json). */
  readonly errorRate: number;
  readonly completedInWindow: number;
  readonly inFlightAtEnd: number;
}

export interface RepetitionReport {
  readonly repetition: number;
  /**
   * Milliseconds it took to recreate the group's events queue before this repetition; NaN when it
   * was left as it was because an outbox row was unpublished; absent for the group's first.
   */
  readonly eventsQueueRecreateMs?: number;
  readonly windowMs: number;
  /** HTTP: requests that finished inside the window ÷ its duration. Queue: messages applied per second. */
  readonly throughputPerSecond: number;
  /** HTTP: latency of every request that started inside the window, those that ended after it included. */
  readonly latency: LatencySummary;
  /** HTTP: statuses and codes of the requests that started inside the window. */
  readonly byStatus: Readonly<Record<string, number>>;
  readonly byCode: Readonly<Record<string, number>>;
  /** Share of unexpected statuses among those requests; NaN without any (null in report.json). */
  readonly errorRate: number;
  readonly inFlightAtEnd: number;
  /** HTTP: requests that finished inside the window, the numerator of the throughput. */
  readonly completedInWindow?: number;
  /** HTTP: HTTP requests per second of those; above the throughput when an operation sends two. */
  readonly httpRequestsPerSecond?: number;
  /** HTTP: requests that finished in each second of the window, in order. */
  readonly throughputSeries?: readonly number[];
  readonly generatorCpuPercent: number;
  /** The host and each instance between the edges of the measured interval; absent when not read. */
  readonly cpu?: CpuReport;
  readonly sqlCommitsPerSecond: number;
  readonly deadlocks: number;
  /** transient_failures_total by reason, summed across instances. */
  readonly transientFailures: Readonly<Record<string, number>>;
  readonly lockWait: HistogramDelta;
  readonly outbox: {
    readonly lag: LatencySummary;
    readonly drainMs: number;
    /** The largest pending and oldestAgeSeconds of gaugeSeries. */
    readonly pendingMax: number;
    readonly oldestAgeMaxSeconds: number;
    readonly publishLag: HistogramDelta;
    /** The gauges read every second during the window, in order; absent when they were not read. */
    readonly gaugeSeries?: readonly OutboxGaugeSample[];
  };
  /**
   * Hot-cold only, when the block has clients on the hot wallet: those clients. The request
   * numbers above are then the cold wallets' clients alone.
   */
  readonly hot?: HotClientsReport;
  /** Queue scenario only. */
  readonly queue?: {
    readonly sent: number;
    readonly duplicatesSent: number;
    readonly duplicateDeliveries: number;
    readonly deadLettered: number;
    readonly retries: number;
    readonly sendMs: number;
    readonly drainMs: number;
    readonly timeToApply: LatencySummary;
    readonly handling: HistogramDelta;
  };
  readonly checks: readonly CheckResult[];
}

export interface BlockReport {
  readonly scenario: ScenarioName;
  readonly instances: number;
  readonly concurrency?: number;
  readonly repetitions: readonly RepetitionReport[];
  readonly throughput: Spread;
  readonly p50: Spread;
  readonly p95: Spread;
  readonly p99: Spread;
  readonly errorRate: Spread;
  readonly outboxLagP99: Spread;
  /** The same statistics of the clients on the hot wallet, when a repetition had them. */
  readonly hot?: {
    readonly throughput: Spread;
    readonly p50: Spread;
    readonly p95: Spread;
    readonly p99: Spread;
    readonly errorRate: Spread;
  };
  /**
   * Why the block stopped before its last repetition (an error name and our own message, never a
   * database or broker message); absent when every repetition ran.
   */
  readonly failure?: string;
}

export interface LoadReport {
  readonly runId: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly environment: EnvironmentRecord;
  readonly options: LoadOptions;
  readonly blocks: readonly BlockReport[];
  /** Checks over the whole database at the end of the run. */
  readonly finalChecks: readonly CheckResult[];
  readonly passed: boolean;
}

export interface BlockInput {
  readonly scenario: ScenarioName;
  readonly instances: number;
  readonly concurrency?: number;
  readonly repetitions: readonly RepetitionReport[];
  readonly failure?: string;
}

/**
 * A block with the median and range of each statistic across its repetitions. A statistic no
 * repetition has (no sample in any window) is NaN, written as null in report.json.
 */
export function blockReport(input: BlockInput): BlockReport {
  const { repetitions } = input;
  const hot = repetitions.flatMap((rep) => (rep.hot === undefined ? [] : [rep.hot]));
  return {
    scenario: input.scenario,
    instances: input.instances,
    ...(input.concurrency === undefined ? {} : { concurrency: input.concurrency }),
    repetitions,
    throughput: spreadOfPresent(repetitions.map((rep) => rep.throughputPerSecond)),
    p50: spreadOfPresent(repetitions.map((rep) => rep.latency.p50)),
    p95: spreadOfPresent(repetitions.map((rep) => rep.latency.p95)),
    p99: spreadOfPresent(repetitions.map((rep) => rep.latency.p99)),
    errorRate: spreadOfPresent(repetitions.map((rep) => rep.errorRate)),
    outboxLagP99: spreadOfPresent(repetitions.map((rep) => rep.outbox.lag.p99)),
    ...(hot.length === 0
      ? {}
      : {
          hot: {
            throughput: spreadOfPresent(hot.map((clients) => clients.throughputPerSecond)),
            p50: spreadOfPresent(hot.map((clients) => clients.latency.p50)),
            p95: spreadOfPresent(hot.map((clients) => clients.latency.p95)),
            p99: spreadOfPresent(hot.map((clients) => clients.latency.p99)),
            errorRate: spreadOfPresent(hot.map((clients) => clients.errorRate)),
          },
        }),
    ...(input.failure === undefined ? {} : { failure: input.failure }),
  };
}

/** Whether a block ran every repetition and every check of it passed. */
export function blockPassed(block: BlockReport): boolean {
  return (
    block.failure === undefined &&
    block.repetitions.every((rep) => rep.checks.every((check) => check.passed))
  );
}

/** A run passes when every block ran with all its checks passing and every final check passed. */
export function runPassed(
  blocks: readonly BlockReport[],
  finalChecks: readonly CheckResult[],
): boolean {
  return blocks.every(blockPassed) && finalChecks.every((check) => check.passed);
}

const twoDigits = (value: number): string => String(value).padStart(2, '0');

/** `<yyyymmdd-hhmmss>-<runId>`, in UTC like the timestamps of the report. */
export function runFolderName(startedAt: Date, runId: string): string {
  const date = `${startedAt.getUTCFullYear()}${twoDigits(startedAt.getUTCMonth() + 1)}${twoDigits(startedAt.getUTCDate())}`;
  const time = `${twoDigits(startedAt.getUTCHours())}${twoDigits(startedAt.getUTCMinutes())}${twoDigits(startedAt.getUTCSeconds())}`;
  return `${date}-${time}-${runId}`;
}

/** Writes report.json and report.md into the run folder and returns their paths. */
export async function writeReport(
  report: LoadReport,
  runDir: string,
): Promise<{ json: string; markdown: string }> {
  await mkdir(runDir, { recursive: true });
  const json = path.join(runDir, 'report.json');
  const markdown = path.join(runDir, 'report.md');
  await Bun.write(json, `${JSON.stringify(report, null, 2)}\n`);
  await Bun.write(markdown, renderMarkdown(report));
  return { json, markdown };
}
