import { describe, expect, it } from 'bun:test';
import { InMemoryMetrics, seriesKey } from './in-memory-metrics.ts';

describe('InMemoryMetrics', () => {
  it('starts empty', () => {
    expect(new InMemoryMetrics().snapshot()).toEqual({ counters: {}, histograms: {} });
  });

  it('counts a counter without labels', () => {
    const metrics = new InMemoryMetrics();

    metrics.increment('wallet_reconciliation_divergences_total');
    metrics.increment('wallet_reconciliation_divergences_total');

    expect(metrics.snapshot().counters).toEqual({ wallet_reconciliation_divergences_total: 2 });
  });

  it('keeps one series per label set', () => {
    const metrics = new InMemoryMetrics();

    metrics.increment('transient_failures_total', { reason: 'LOCK_TIMEOUT' });
    metrics.increment('transient_failures_total', { reason: 'LOCK_TIMEOUT' });
    metrics.increment('transient_failures_total', { reason: 'CONNECTION' });
    metrics.increment('transient_failures_total');

    expect(metrics.snapshot().counters).toEqual({
      'transient_failures_total{reason="LOCK_TIMEOUT"}': 2,
      'transient_failures_total{reason="CONNECTION"}': 1,
      transient_failures_total: 1,
    });
  });

  it('counts the same labels in any order as one series', () => {
    const metrics = new InMemoryMetrics();

    metrics.increment('wager_transactions_total', { status: 'PROCESSED', replay: 'false' });
    metrics.increment('wager_transactions_total', { replay: 'false', status: 'PROCESSED' });

    expect(metrics.snapshot().counters).toEqual({
      'wager_transactions_total{replay="false",status="PROCESSED"}': 2,
    });
  });

  it('records histogram values in order, per label set', () => {
    const metrics = new InMemoryMetrics();

    metrics.observe('wager_transaction_processing_seconds', 12);
    metrics.observe('wager_transaction_processing_seconds', 3.5);
    metrics.observe('wager_transaction_processing_seconds', 7, { outcome: 'RESULT' });

    expect(metrics.snapshot().histograms).toEqual({
      wager_transaction_processing_seconds: [12, 3.5],
      'wager_transaction_processing_seconds{outcome="RESULT"}': [7],
    });
  });

  it('keeps counters and histograms apart', () => {
    const metrics = new InMemoryMetrics();

    metrics.increment('wallet_reconciliations_total', { consistent: 'true' });
    metrics.observe('wager_transaction_processing_seconds', 1);

    expect(metrics.snapshot()).toEqual({
      counters: { 'wallet_reconciliations_total{consistent="true"}': 1 },
      histograms: { wager_transaction_processing_seconds: [1] },
    });
  });

  it('returns a copy that later records do not change', () => {
    const metrics = new InMemoryMetrics();
    metrics.increment('idempotency_conflicts_total', { conflict: 'IDEMPOTENCY_KEY' });
    metrics.observe('wager_transaction_processing_seconds', 1);

    const before = metrics.snapshot();
    metrics.increment('idempotency_conflicts_total', { conflict: 'IDEMPOTENCY_KEY' });
    metrics.observe('wager_transaction_processing_seconds', 2);

    expect(before).toEqual({
      counters: { 'idempotency_conflicts_total{conflict="IDEMPOTENCY_KEY"}': 1 },
      histograms: { wager_transaction_processing_seconds: [1] },
    });
  });
});

describe('seriesKey', () => {
  it('is the name alone without labels or with an empty label set', () => {
    expect(seriesKey('transient_failures_total')).toBe('transient_failures_total');
    expect(seriesKey('transient_failures_total', {})).toBe('transient_failures_total');
  });

  it('sorts the labels by name and quotes the values', () => {
    expect(seriesKey('m', { b: '2', a: '1', c: 'x"y' })).toBe('m{a="1",b="2",c="x\\"y"}');
  });
});
