import {
  type ParsedFamily,
  type ParsedLabels,
  parsePrometheusText,
  sampleValue,
} from '../../integration/support/prometheus-text.ts';
import type { LoadInstance } from './instances.ts';
import type { OutboxGaugeSample } from './report.ts';
import { nearestRank } from './stats.ts';

// What the instances' /metrics tell about one window: counter and histogram differences between a
// scrape before and one after it, summed across the instances, and the global outbox gauges read
// from one instance along the window.

/** One scrape of GET /metrics; the application answers within about a second whatever happens. */
const SCRAPE_TIMEOUT_MS = 5_000;

/** The /metrics text of every instance, each parsed by the strict reader of the integration tests. */
export interface MetricsScrape {
  /** One entry per instance, in instance order: what parsePrometheusText returned for it. */
  readonly perInstance: readonly (readonly ParsedFamily[])[];
}

/** GET /metrics of one instance, parsed; throws when it does not answer 200 or is malformed. */
export async function scrapeMetrics(instance: LoadInstance): Promise<readonly ParsedFamily[]> {
  const response = await fetch(`${instance.baseUrl}/metrics`, {
    signal: AbortSignal.timeout(SCRAPE_TIMEOUT_MS),
  });
  const text = await response.text();
  if (response.status !== 200) {
    throw new Error(`${instance.name}: GET /metrics answered ${response.status}`);
  }
  return parsePrometheusText(text);
}

export async function scrapeAll(instances: readonly LoadInstance[]): Promise<MetricsScrape> {
  return { perInstance: await Promise.all(instances.map((instance) => scrapeMetrics(instance))) };
}

const familyOf = (families: readonly ParsedFamily[], name: string): ParsedFamily | undefined =>
  families.find((family) => family.name === name);

/** The sum of a counter's series in one scrape: those with exactly `labels`, or every one. */
function counterTotal(
  families: readonly ParsedFamily[],
  name: string,
  labels: ParsedLabels | undefined,
): number {
  if (labels !== undefined) {
    return sampleValue(families, name, labels) ?? 0;
  }
  return (familyOf(families, name)?.samples ?? []).reduce(
    (total, sample) => total + sample.value,
    0,
  );
}

function requireSameInstances(before: MetricsScrape, after: MetricsScrape): void {
  if (before.perInstance.length !== after.perInstance.length) {
    throw new Error('the two scrapes are of a different number of instances');
  }
}

/**
 * after − before of a counter series, summed across instances; 0 for a series never recorded.
 * Without `labels`, every series of the counter is summed.
 */
export function counterDelta(
  before: MetricsScrape,
  after: MetricsScrape,
  name: string,
  labels?: Readonly<Record<string, string>>,
): number {
  requireSameInstances(before, after);
  let delta = 0;
  after.perInstance.forEach((families, index) => {
    delta +=
      counterTotal(families, name, labels) -
      counterTotal(before.perInstance[index] ?? [], name, labels);
  });
  return delta;
}

/**
 * after − before of every series of a counter, by the value of one of its labels, summed across
 * instances; the values that did not change are left out.
 */
export function counterDeltaByLabel(
  before: MetricsScrape,
  after: MetricsScrape,
  name: string,
  label: string,
): Record<string, number> {
  requireSameInstances(before, after);
  const values = new Set<string>();
  for (const scrape of [before, after]) {
    for (const families of scrape.perInstance) {
      for (const sample of familyOf(families, name)?.samples ?? []) {
        const value = sample.labels[label];
        if (value !== undefined) {
          values.add(value);
        }
      }
    }
  }
  const deltas: Record<string, number> = {};
  for (const value of [...values].sort()) {
    let delta = 0;
    after.perInstance.forEach((families, index) => {
      const sumOf = (scraped: readonly ParsedFamily[]): number =>
        (familyOf(scraped, name)?.samples ?? [])
          .filter((sample) => sample.labels[label] === value)
          .reduce((total, sample) => total + sample.value, 0);
      delta += sumOf(families) - sumOf(before.perInstance[index] ?? []);
    });
    if (delta !== 0) {
      deltas[value] = delta;
    }
  }
  return deltas;
}

export interface HistogramDelta {
  /** Upper bounds in seconds, +Inf last. */
  readonly bounds: readonly number[];
  /** Cumulative counts at each bound, summed across instances. */
  readonly cumulative: readonly number[];
  readonly sum: number;
  readonly count: number;
}

const boundOf = (le: string): number => (le === '+Inf' ? Number.POSITIVE_INFINITY : Number(le));

/** Cumulative count by bound, _sum and _count of every series of a histogram in one scrape. */
function histogramTotals(
  families: readonly ParsedFamily[],
  name: string,
): { cumulative: Map<number, number>; sum: number; count: number } {
  const cumulative = new Map<number, number>();
  let sum = 0;
  let count = 0;
  for (const sample of familyOf(families, name)?.samples ?? []) {
    if (sample.name === `${name}_bucket`) {
      const bound = boundOf(sample.labels.le ?? '');
      cumulative.set(bound, (cumulative.get(bound) ?? 0) + sample.value);
    } else if (sample.name === `${name}_sum`) {
      sum += sample.value;
    } else if (sample.name === `${name}_count`) {
      count += sample.value;
    }
  }
  return { cumulative, sum, count };
}

/**
 * after − before of a histogram, summed across instances and across its label sets, bucket by
 * bucket. A histogram nobody observed into has no bound and counts 0.
 */
export function histogramDelta(
  before: MetricsScrape,
  after: MetricsScrape,
  name: string,
): HistogramDelta {
  requireSameInstances(before, after);
  const totals = new Map<number, number>();
  let sum = 0;
  let count = 0;
  after.perInstance.forEach((families, index) => {
    const now = histogramTotals(families, name);
    const then = histogramTotals(before.perInstance[index] ?? [], name);
    for (const bound of new Set([...now.cumulative.keys(), ...then.cumulative.keys()])) {
      const delta = (now.cumulative.get(bound) ?? 0) - (then.cumulative.get(bound) ?? 0);
      totals.set(bound, (totals.get(bound) ?? 0) + delta);
    }
    sum += now.sum - then.sum;
    count += now.count - then.count;
  });
  const bounds = [...totals.keys()].sort((left, right) => left - right);
  return {
    bounds,
    cumulative: bounds.map((bound) => totals.get(bound) ?? 0),
    sum,
    count,
  };
}

/**
 * The smallest bucket bound under which at least q of the observations fall: an upper estimate.
 * The rank is the nearest-rank one of the exact percentiles, ceil(q * count). Infinity when the
 * rank falls above the last finite bound; undefined without observations.
 */
export function bucketQuantile(delta: HistogramDelta, q: number): number | undefined {
  const rank = nearestRank(q, delta.count);
  if (delta.count === 0) {
    return undefined;
  }
  const index = delta.cumulative.findIndex((cumulative) => cumulative >= rank);
  return index < 0 ? Number.POSITIVE_INFINITY : delta.bounds[index];
}

export interface GaugeSamplingTiming {
  /** When the first reading is taken, from now: the opening of the window. */
  readonly startDelayMs: number;
  /** The last reading is at or before this, from now; without it, readings go on until stop(). */
  readonly endDelayMs?: number;
  readonly intervalMs: number;
}

export interface GaugeSamples {
  /** In the order read; one per reading that had both gauges. */
  readonly samples: readonly OutboxGaugeSample[];
  /** Readings without both gauges: the scrape failed or the database source was not read. */
  readonly missing: number;
}

export interface GaugeSampling {
  /** Stops the readings, waits for the one in progress and resolves with all of them. */
  stop(): Promise<GaugeSamples>;
}

/**
 * Reads outbox_pending_messages and outbox_oldest_pending_age_seconds from the /metrics of one
 * instance every `intervalMs`, one reading at a time. The gauges are global, so one instance is
 * enough. A reading late by more than an interval is followed by the next one at once.
 */
export function sampleOutboxGauges(
  instance: LoadInstance,
  timing: GaugeSamplingTiming,
): GaugeSampling {
  const origin = performance.now() + timing.startDelayMs;
  const last = timing.endDelayMs === undefined ? undefined : performance.now() + timing.endDelayMs;
  const samples: OutboxGaugeSample[] = [];
  let missing = 0;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading: Promise<void> = Promise.resolve();

  const readOnce = async (): Promise<void> => {
    const at = performance.now();
    try {
      const families = await scrapeMetrics(instance);
      const pending = sampleValue(families, 'outbox_pending_messages');
      const oldestAgeSeconds = sampleValue(families, 'outbox_oldest_pending_age_seconds');
      if (pending === undefined || oldestAgeSeconds === undefined) {
        missing += 1;
        return;
      }
      samples.push({ atMs: at - origin, pending, oldestAgeSeconds });
    } catch {
      missing += 1;
    }
  };

  const schedule = (index: number): void => {
    const due = origin + index * timing.intervalMs;
    if (stopped || (last !== undefined && due > last)) {
      return;
    }
    timer = setTimeout(
      () => {
        reading = readOnce().then(() => schedule(index + 1));
      },
      Math.max(0, due - performance.now()),
    );
  };
  schedule(0);

  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await reading;
      return { samples: [...samples], missing };
    },
  };
}
