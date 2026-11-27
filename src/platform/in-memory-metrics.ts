import type { CounterName, HistogramName, MetricLabels, Metrics } from '../shared/metrics.ts';

export interface MetricsSnapshot {
  /** Counter value by series key. */
  readonly counters: Readonly<Record<string, number>>;
  /** Observed values by series key, in the order they were observed. */
  readonly histograms: Readonly<Record<string, readonly number[]>>;
}

/**
 * The series key: the name alone, or the name and its labels sorted by label name, as in
 * `wager_transactions_total{replay="false",status="PROCESSED"}`. Sorting makes the order in which
 * the caller wrote the labels irrelevant.
 */
export function seriesKey(name: string, labels: MetricLabels = {}): string {
  const pairs = Object.entries(labels)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([label, value]) => `${label}=${JSON.stringify(value)}`);
  return pairs.length === 0 ? name : `${name}{${pairs.join(',')}}`;
}

/**
 * A recording double for the tests that build the use cases without Nest: it keeps every value
 * observed, in order, so a test can compare it with what was logged. The application does not use
 * it: keeping every observation grows without bound; PrometheusMetrics buckets them instead.
 */
export class InMemoryMetrics implements Metrics {
  private readonly counters = new Map<string, number>();
  private readonly histograms = new Map<string, number[]>();

  increment(name: CounterName, labels?: MetricLabels): void {
    const key = seriesKey(name, labels);
    this.counters.set(key, (this.counters.get(key) ?? 0) + 1);
  }

  observe(name: HistogramName, value: number, labels?: MetricLabels): void {
    const key = seriesKey(name, labels);
    const values = this.histograms.get(key);
    if (values === undefined) {
      this.histograms.set(key, [value]);
    } else {
      values.push(value);
    }
  }

  /** A copy of every series recorded so far. */
  snapshot(): MetricsSnapshot {
    return {
      counters: Object.fromEntries(this.counters),
      histograms: Object.fromEntries(
        [...this.histograms].map(([key, values]) => [key, [...values]] as const),
      ),
    };
  }
}
