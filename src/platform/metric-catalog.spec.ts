import { describe, expect, it } from 'bun:test';
import {
  COUNTERS,
  HISTOGRAMS,
  LAG_BUCKETS_SECONDS,
  LATENCY_BUCKETS_SECONDS,
  type MetricDefinition,
} from './metric-catalog.ts';

// The naming rules of the Prometheus data model and its conventions for units and counters.
const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const counters = Object.entries(COUNTERS) as [string, MetricDefinition][];
const histograms = Object.entries(HISTOGRAMS);
const definitions: [string, MetricDefinition][] = [...counters, ...histograms];

describe('the metric catalog', () => {
  it('has the fourteen counters and the four histograms the application records', () => {
    expect(counters.map(([name]) => name)).toEqual([
      'wager_transactions_total',
      'idempotency_conflicts_total',
      'transient_failures_total',
      'wallet_reconciliations_total',
      'wallet_reconciliation_divergences_total',
      'duplicate_deliveries_total',
      'queue_message_retries_total',
      'queue_messages_dead_lettered_total',
      'outbox_events_published_total',
      'outbox_publish_retries_total',
      'pending_reference_retries_total',
      'pending_references_resolved_total',
      'wallet_lock_contentions_total',
      'wallet_lock_waits_total',
    ]);
    expect(histograms.map(([name]) => name)).toEqual([
      'wager_transaction_processing_seconds',
      'queue_message_handling_seconds',
      'outbox_publish_lag_seconds',
      'wallet_lock_wait_seconds',
    ]);
  });

  it.each(definitions)('names %s as the data model allows', (name) => {
    expect(name).toMatch(METRIC_NAME);
  });

  it.each(counters)('ends the counter %s in _total', (name) => {
    expect(name.endsWith('_total')).toBe(true);
  });

  it.each(histograms)('ends the histogram %s in its unit, _seconds', (name) => {
    expect(name.endsWith('_seconds')).toBe(true);
  });

  it.each(definitions)('gives %s valid label names, none reserved', (_name, { labels }) => {
    for (const label of labels) {
      expect(label).toMatch(LABEL_NAME);
      expect(label).not.toBe('le');
      expect(label.startsWith('__')).toBe(false);
    }
    expect(new Set(labels).size).toBe(labels.length);
  });

  it.each(definitions)('gives %s a one-line HELP', (_name, { help }) => {
    expect(help.trim()).not.toBe('');
    expect(help).not.toContain('\n');
  });

  it.each(histograms)(
    'gives %s finite, positive, strictly increasing buckets',
    (_name, { buckets }) => {
      expect(buckets.length).toBeGreaterThan(0);
      buckets.forEach((bound, index) => {
        expect(Number.isFinite(bound)).toBe(true);
        expect(bound).toBeGreaterThan(index === 0 ? 0 : (buckets[index - 1] as number));
      });
    },
  );

  it('writes no sample name twice: counters and the _bucket, _sum and _count of histograms', () => {
    const written = [
      ...counters.map(([name]) => name),
      ...histograms.flatMap(([name]) => [`${name}_bucket`, `${name}_sum`, `${name}_count`]),
    ];

    expect(new Set(written).size).toBe(written.length);
  });

  it('keeps 5 ms among the latency buckets, the limit from which a wallet lock counts as a wait', () => {
    expect(LATENCY_BUCKETS_SECONDS.map(Number)).toContain(0.005);
  });

  it('spans 1 ms to 10 s for latencies and 10 ms to 5 min for the outbox lag', () => {
    expect(LATENCY_BUCKETS_SECONDS[0]).toBe(0.001);
    expect(LATENCY_BUCKETS_SECONDS.at(-1)).toBe(10);
    expect(LAG_BUCKETS_SECONDS[0]).toBe(0.01);
    expect(LAG_BUCKETS_SECONDS.at(-1)).toBe(300);
    expect(HISTOGRAMS.outbox_publish_lag_seconds.buckets).toBe(LAG_BUCKETS_SECONDS);
    for (const name of [
      'wager_transaction_processing_seconds',
      'queue_message_handling_seconds',
      'wallet_lock_wait_seconds',
    ] as const) {
      expect(HISTOGRAMS[name].buckets).toBe(LATENCY_BUCKETS_SECONDS);
    }
  });
});
