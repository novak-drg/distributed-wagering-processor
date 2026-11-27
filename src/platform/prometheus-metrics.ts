import type { CounterName, HistogramName, MetricLabels, Metrics } from '../shared/metrics.ts';
import { seriesKey } from './in-memory-metrics.ts';
import { COUNTERS, HISTOGRAMS } from './metric-catalog.ts';
import type { MetricFamily } from './prometheus-text.ts';

interface CounterSeries {
  readonly labels: MetricLabels;
  value: number;
}

interface HistogramSeries {
  readonly labels: MetricLabels;
  readonly counts: number[];
  sum: number;
  count: number;
}

export interface HistogramSnapshot {
  readonly count: number;
  readonly sum: number;
}

export interface PrometheusMetricsSnapshot {
  /** Counter value by series key; only the series recorded so far. */
  readonly counters: Readonly<Record<string, number>>;
  /** Observation count and sum by series key; only the series recorded so far. */
  readonly histograms: Readonly<Record<string, HistogramSnapshot>>;
}

function sortedByKey<T>(series: ReadonlyMap<string, T> | undefined): T[] {
  return [...(series ?? new Map<string, T>())]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([, value]) => value);
}

/**
 * Counters and bucketed histograms in process memory, in the shape the Prometheus text format needs:
 * fixed memory per series, whatever the number of observations. Recording never throws, so a metric
 * can never fail a money operation.
 */
export class PrometheusMetrics implements Metrics {
  private readonly counters = new Map<CounterName, Map<string, CounterSeries>>();
  private readonly histograms = new Map<HistogramName, Map<string, HistogramSeries>>();

  increment(name: CounterName, labels: MetricLabels = {}): void {
    let series = this.counters.get(name);
    if (series === undefined) {
      series = new Map();
      this.counters.set(name, series);
    }
    const key = seriesKey(name, labels);
    const current = series.get(key);
    if (current === undefined) {
      series.set(key, { labels: { ...labels }, value: 1 });
    } else {
      current.value += 1;
    }
  }

  observe(name: HistogramName, value: number, labels: MetricLabels = {}): void {
    const definition = HISTOGRAMS[name];
    // One NaN or infinity would poison the sum for good, and a negative value would lower it (every
    // histogram measures a duration); a name outside the catalog has no buckets.
    if (!Number.isFinite(value) || value < 0 || definition === undefined) {
      return;
    }
    const { buckets } = definition;
    let series = this.histograms.get(name);
    if (series === undefined) {
      series = new Map();
      this.histograms.set(name, series);
    }
    const key = seriesKey(name, labels);
    let current = series.get(key);
    if (current === undefined) {
      current = {
        labels: { ...labels },
        counts: new Array<number>(buckets.length + 1).fill(0),
        sum: 0,
        count: 0,
      };
      series.set(key, current);
    }
    // A value equal to a bound belongs to that bucket; above the last one, to +Inf.
    const index = buckets.findIndex((bound) => value <= bound);
    const slot = index === -1 ? buckets.length : index;
    current.counts[slot] = (current.counts[slot] ?? 0) + 1;
    current.sum += value;
    current.count += 1;
  }

  /** What was recorded so far, by series key, for tests. */
  snapshot(): PrometheusMetricsSnapshot {
    const counters: Record<string, number> = {};
    for (const series of this.counters.values()) {
      for (const [key, current] of series) {
        counters[key] = current.value;
      }
    }
    const histograms: Record<string, HistogramSnapshot> = {};
    for (const series of this.histograms.values()) {
      for (const [key, current] of series) {
        histograms[key] = { count: current.count, sum: current.sum };
      }
    }
    return { counters, histograms };
  }

  /** Every counter and histogram of the catalog, in catalog order, each family's series sorted by key. */
  families(): MetricFamily[] {
    const counters = (Object.keys(COUNTERS) as CounterName[]).map((name): MetricFamily => {
      const { help, labels } = COUNTERS[name];
      const samples = sortedByKey(this.counters.get(name)).map((series) => ({
        labels: series.labels,
        value: series.value,
      }));
      return {
        type: 'counter',
        name,
        help,
        samples: samples.length === 0 && labels.length === 0 ? [{ labels: {}, value: 0 }] : samples,
      };
    });
    const histograms = (Object.keys(HISTOGRAMS) as HistogramName[]).map((name): MetricFamily => {
      const { help, labels, buckets } = HISTOGRAMS[name];
      const samples = sortedByKey(this.histograms.get(name)).map((series) => ({
        labels: series.labels,
        counts: [...series.counts],
        sum: series.sum,
      }));
      const empty = { labels: {}, counts: new Array<number>(buckets.length + 1).fill(0), sum: 0 };
      return {
        type: 'histogram',
        name,
        help,
        bounds: buckets,
        samples: samples.length === 0 && labels.length === 0 ? [empty] : samples,
      };
    });
    return [...counters, ...histograms];
  }
}
