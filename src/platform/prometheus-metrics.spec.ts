import { describe, expect, it } from 'bun:test';
import type { HistogramName } from '../shared/metrics.ts';
import { seriesKey } from './in-memory-metrics.ts';
import { COUNTERS, HISTOGRAMS, LATENCY_BUCKETS_SECONDS } from './metric-catalog.ts';
import { PrometheusMetrics } from './prometheus-metrics.ts';
import {
  type HistogramSample,
  type MetricFamily,
  renderPrometheusText,
} from './prometheus-text.ts';

function family(metrics: PrometheusMetrics, name: string): MetricFamily {
  const found = metrics.families().find((candidate) => candidate.name === name);
  if (found === undefined) {
    throw new Error(`no family ${name}`);
  }
  return found;
}

function histogramSamples(metrics: PrometheusMetrics, name: HistogramName): HistogramSample[] {
  const found = family(metrics, name);
  if (found.type !== 'histogram') {
    throw new Error(`${name} is not a histogram`);
  }
  return [...found.samples];
}

/** The series PrometheusMetrics keeps for one histogram, read from its private state. */
function histogramState(metrics: PrometheusMetrics, name: HistogramName): Map<string, object> {
  const all = Reflect.get(metrics, 'histograms') as Map<HistogramName, Map<string, object>>;
  return all.get(name) ?? new Map();
}

/** Map entries, array slots and object fields of the whole private state: all it can hold. */
function stateSize(metrics: PrometheusMetrics): number {
  let size = 0;
  const visit = (value: unknown): void => {
    if (value instanceof Map) {
      for (const item of value.values()) {
        size += 1;
        visit(item);
      }
    } else if (Array.isArray(value)) {
      size += value.length;
      value.forEach(visit);
    } else if (typeof value === 'object' && value !== null) {
      for (const item of Object.values(value)) {
        size += 1;
        visit(item);
      }
    }
  };
  visit(Reflect.get(metrics, 'counters'));
  visit(Reflect.get(metrics, 'histograms'));
  return size;
}

describe('PrometheusMetrics counters', () => {
  it('counts a counter without labels', () => {
    const metrics = new PrometheusMetrics();

    metrics.increment('wallet_reconciliation_divergences_total');
    metrics.increment('wallet_reconciliation_divergences_total');

    expect(metrics.snapshot().counters).toEqual({ wallet_reconciliation_divergences_total: 2 });
  });

  it('keeps one series per label set, the same labels in any order being one series', () => {
    const metrics = new PrometheusMetrics();

    metrics.increment('wager_transactions_total', { status: 'PROCESSED', replay: 'false' });
    metrics.increment('wager_transactions_total', { replay: 'false', status: 'PROCESSED' });
    metrics.increment('wager_transactions_total', { status: 'REJECTED', replay: 'false' });

    expect(metrics.snapshot().counters).toEqual({
      [seriesKey('wager_transactions_total', { status: 'PROCESSED', replay: 'false' })]: 2,
      [seriesKey('wager_transactions_total', { status: 'REJECTED', replay: 'false' })]: 1,
    });
  });

  it('keeps its own copy of the labels', () => {
    const metrics = new PrometheusMetrics();
    const labels: Record<string, string> = { reason: 'LOCK_TIMEOUT' };

    metrics.increment('transient_failures_total', labels);
    labels.reason = 'CHANGED';

    expect(family(metrics, 'transient_failures_total').samples).toEqual([
      { labels: { reason: 'LOCK_TIMEOUT' }, value: 1 },
    ]);
  });
});

describe('PrometheusMetrics histograms', () => {
  it('puts a value in the first bucket whose bound is not below it, a bound in its own bucket', () => {
    const metrics = new PrometheusMetrics();

    for (const bound of LATENCY_BUCKETS_SECONDS) {
      metrics.observe('wallet_lock_wait_seconds', bound);
    }
    metrics.observe('wallet_lock_wait_seconds', 10.000_001);

    expect(histogramSamples(metrics, 'wallet_lock_wait_seconds')).toEqual([
      {
        labels: {},
        counts: new Array<number>(LATENCY_BUCKETS_SECONDS.length + 1).fill(1),
        sum: expect.any(Number),
      },
    ]);
  });

  it('puts values between two bounds in the upper one and values above the last in +Inf', () => {
    const metrics = new PrometheusMetrics();

    metrics.observe('wager_transaction_processing_seconds', 0);
    metrics.observe('wager_transaction_processing_seconds', 0.0011);
    metrics.observe('wager_transaction_processing_seconds', 0.3);
    metrics.observe('wager_transaction_processing_seconds', 60);

    const [sample] = histogramSamples(metrics, 'wager_transaction_processing_seconds');
    const counts = new Array<number>(LATENCY_BUCKETS_SECONDS.length + 1).fill(0);
    counts[0] = 1; // 0 <= 0.001
    counts[1] = 1; // 0.0011 <= 0.0025
    counts[8] = 1; // 0.3 <= 0.5
    counts[13] = 1; // 60 > 10
    expect(sample?.counts).toEqual(counts);
    expect(sample?.sum).toBeCloseTo(60.3011, 10);
    expect(metrics.snapshot().histograms.wager_transaction_processing_seconds?.count).toBe(4);
  });

  it('uses the buckets of each histogram', () => {
    const metrics = new PrometheusMetrics();

    metrics.observe('outbox_publish_lag_seconds', 0.001);
    metrics.observe('outbox_publish_lag_seconds', 299);

    const [sample] = histogramSamples(metrics, 'outbox_publish_lag_seconds');
    expect(sample?.counts).toHaveLength(HISTOGRAMS.outbox_publish_lag_seconds.buckets.length + 1);
    expect(sample?.counts[0]).toBe(1);
    expect(sample?.counts[12]).toBe(1);
    expect(sample?.counts[13]).toBe(0);
  });

  it('keeps one series per label set', () => {
    const metrics = new PrometheusMetrics();

    metrics.observe('queue_message_handling_seconds', 0.25, { disposition: 'ACK' });
    metrics.observe('queue_message_handling_seconds', 0.5, { disposition: 'ACK' });
    metrics.observe('queue_message_handling_seconds', 3, { disposition: 'RETRY' });

    expect(metrics.snapshot().histograms).toEqual({
      [seriesKey('queue_message_handling_seconds', { disposition: 'ACK' })]: {
        count: 2,
        sum: 0.75,
      },
      [seriesKey('queue_message_handling_seconds', { disposition: 'RETRY' })]: { count: 1, sum: 3 },
    });
  });

  it('ignores NaN and infinities, which would poison the sum', () => {
    const metrics = new PrometheusMetrics();

    metrics.observe('wallet_lock_wait_seconds', Number.NaN);
    metrics.observe('wallet_lock_wait_seconds', Number.POSITIVE_INFINITY);
    metrics.observe('wallet_lock_wait_seconds', Number.NEGATIVE_INFINITY);

    expect(metrics.snapshot().histograms).toEqual({});
    metrics.observe('wallet_lock_wait_seconds', 0.5);
    expect(metrics.snapshot().histograms).toEqual({
      wallet_lock_wait_seconds: { count: 1, sum: 0.5 },
    });
  });

  it('ignores a negative value, which would lower the sum, and keeps 0', () => {
    const metrics = new PrometheusMetrics();

    metrics.observe('wallet_lock_wait_seconds', -1);
    metrics.observe('outbox_publish_lag_seconds', -0.001);

    expect(metrics.snapshot().histograms).toEqual({});
    metrics.observe('wallet_lock_wait_seconds', 0);
    metrics.observe('wallet_lock_wait_seconds', 0.25);
    expect(metrics.snapshot().histograms).toEqual({
      wallet_lock_wait_seconds: { count: 2, sum: 0.25 },
    });
    const [sample] =
      metrics.families().find((family) => family.name === 'wallet_lock_wait_seconds')?.samples ??
      [];
    expect(sample && 'counts' in sample ? sample.counts[0] : undefined).toBe(1);
  });

  it('keeps a fixed state per series, whatever the number of observations', () => {
    const metrics = new PrometheusMetrics();
    metrics.observe('wallet_lock_wait_seconds', 0.01);
    metrics.increment('wallet_reconciliation_divergences_total');
    const sizeAfterOne = stateSize(metrics);
    const [first] = [...histogramState(metrics, 'wallet_lock_wait_seconds').values()];
    const shapeAfterOne = JSON.stringify(Object.keys(first ?? {}));

    for (let index = 0; index < 100_000; index += 1) {
      // From 0.5 ms to about 33 s on a log scale: every bucket and +Inf get values.
      metrics.observe('wallet_lock_wait_seconds', 0.0005 * Math.exp(index / 9_000));
      metrics.increment('wallet_reconciliation_divergences_total');
    }

    expect(stateSize(metrics)).toBe(sizeAfterOne);
    const state = histogramState(metrics, 'wallet_lock_wait_seconds');
    const [series] = [...state.values()];
    const { counts } = series as { counts: number[] };
    expect(state.size).toBe(1);
    expect(JSON.stringify(Object.keys(series ?? {}))).toBe(shapeAfterOne);
    expect(counts).toHaveLength(LATENCY_BUCKETS_SECONDS.length + 1);
    expect(counts.reduce((total, count) => total + count, 0)).toBe(100_001);
    expect(counts.every((count) => count > 0)).toBe(true);
    expect(metrics.snapshot()).toEqual({
      counters: { wallet_reconciliation_divergences_total: 100_001 },
      histograms: { wallet_lock_wait_seconds: { count: 100_001, sum: expect.any(Number) } },
    });
  });
});

describe('PrometheusMetrics recording', () => {
  it('never throws, not even for a name outside the catalog', () => {
    const metrics = new PrometheusMetrics();

    expect(() => metrics.observe('not_in_catalog_seconds' as HistogramName, 1)).not.toThrow();
    expect(metrics.snapshot().histograms).toEqual({});
  });
});

describe('PrometheusMetrics.snapshot', () => {
  it('starts empty and holds only what was recorded', () => {
    const metrics = new PrometheusMetrics();
    expect(metrics.snapshot()).toEqual({ counters: {}, histograms: {} });

    metrics.increment('duplicate_deliveries_total');
    metrics.observe('outbox_publish_lag_seconds', 0.2);

    expect(metrics.snapshot()).toEqual({
      counters: { duplicate_deliveries_total: 1 },
      histograms: { outbox_publish_lag_seconds: { count: 1, sum: 0.2 } },
    });
  });

  it('is a copy that later records do not change', () => {
    const metrics = new PrometheusMetrics();
    metrics.increment('idempotency_conflicts_total', { conflict: 'IDEMPOTENCY_KEY' });
    metrics.observe('wallet_lock_wait_seconds', 1);

    const before = metrics.snapshot();
    metrics.increment('idempotency_conflicts_total', { conflict: 'IDEMPOTENCY_KEY' });
    metrics.observe('wallet_lock_wait_seconds', 2);

    expect(before).toEqual({
      counters: { 'idempotency_conflicts_total{conflict="IDEMPOTENCY_KEY"}': 1 },
      histograms: { wallet_lock_wait_seconds: { count: 1, sum: 1 } },
    });
  });
});

describe('PrometheusMetrics.families', () => {
  it('lists every counter and histogram of the catalog, in catalog order', () => {
    const families = new PrometheusMetrics().families();

    expect(families.map(({ name, type, help }) => [name, type, help])).toEqual([
      ...Object.entries(COUNTERS).map(([name, { help }]) => [name, 'counter', help]),
      ...Object.entries(HISTOGRAMS).map(([name, { help }]) => [name, 'histogram', help]),
    ]);
  });

  it('shows a counter without labels as 0 before its first increment', () => {
    const metrics = new PrometheusMetrics();

    expect(family(metrics, 'duplicate_deliveries_total').samples).toEqual([
      { labels: {}, value: 0 },
    ]);
    metrics.increment('duplicate_deliveries_total');
    expect(family(metrics, 'duplicate_deliveries_total').samples).toEqual([
      { labels: {}, value: 1 },
    ]);
  });

  it('shows no sample of a counter with labels until it is first incremented', () => {
    const metrics = new PrometheusMetrics();

    expect(family(metrics, 'transient_failures_total').samples).toEqual([]);
    metrics.increment('transient_failures_total', { reason: 'LOCK_TIMEOUT' });
    expect(family(metrics, 'transient_failures_total').samples).toEqual([
      { labels: { reason: 'LOCK_TIMEOUT' }, value: 1 },
    ]);
  });

  it('shows an empty series of a histogram without labels and none of one with labels', () => {
    const metrics = new PrometheusMetrics();

    expect(histogramSamples(metrics, 'wallet_lock_wait_seconds')).toEqual([
      { labels: {}, counts: new Array<number>(LATENCY_BUCKETS_SECONDS.length + 1).fill(0), sum: 0 },
    ]);
    expect(histogramSamples(metrics, 'queue_message_handling_seconds')).toEqual([]);
    expect(family(metrics, 'outbox_publish_lag_seconds')).toMatchObject({
      type: 'histogram',
      bounds: HISTOGRAMS.outbox_publish_lag_seconds.buckets,
    });
  });

  it('sorts each family by series key', () => {
    const metrics = new PrometheusMetrics();

    metrics.increment('queue_messages_dead_lettered_total', { reason: 'WALLET_NOT_FOUND' });
    metrics.increment('queue_messages_dead_lettered_total', { reason: 'INVALID_MESSAGE' });
    metrics.observe('queue_message_handling_seconds', 1, { disposition: 'RETRY' });
    metrics.observe('queue_message_handling_seconds', 1, { disposition: 'ACK' });

    expect(
      family(metrics, 'queue_messages_dead_lettered_total').samples.map(({ labels }) => labels),
    ).toEqual([{ reason: 'INVALID_MESSAGE' }, { reason: 'WALLET_NOT_FOUND' }]);
    expect(
      histogramSamples(metrics, 'queue_message_handling_seconds').map(({ labels }) => labels),
    ).toEqual([{ disposition: 'ACK' }, { disposition: 'RETRY' }]);
  });

  it('returns copies of the bucket counts', () => {
    const metrics = new PrometheusMetrics();
    metrics.observe('wallet_lock_wait_seconds', 0.001);

    const [sample] = histogramSamples(metrics, 'wallet_lock_wait_seconds');
    (sample?.counts as number[])[0] = 99;

    expect(histogramSamples(metrics, 'wallet_lock_wait_seconds')[0]?.counts[0]).toBe(1);
  });

  it('renders as the text format with cumulative buckets', () => {
    const metrics = new PrometheusMetrics();
    metrics.observe('wallet_lock_wait_seconds', 0.0005);
    metrics.observe('wallet_lock_wait_seconds', 0.2);
    metrics.observe('wallet_lock_wait_seconds', 12);
    metrics.increment('wallet_reconciliations_total', { consistent: 'true' });

    const text = renderPrometheusText(metrics.families());

    expect(text).toContain('# TYPE wallet_lock_wait_seconds histogram\n');
    expect(text).toContain('wallet_lock_wait_seconds_bucket{le="0.001"} 1\n');
    expect(text).toContain('wallet_lock_wait_seconds_bucket{le="0.1"} 1\n');
    expect(text).toContain('wallet_lock_wait_seconds_bucket{le="0.25"} 2\n');
    expect(text).toContain('wallet_lock_wait_seconds_bucket{le="10"} 2\n');
    expect(text).toContain('wallet_lock_wait_seconds_bucket{le="+Inf"} 3\n');
    expect(text).toContain('wallet_lock_wait_seconds_count 3\n');
    expect(text).toContain('wallet_reconciliations_total{consistent="true"} 1\n');
    expect(text).toContain('wallet_reconciliation_divergences_total 0\n');
  });
});
