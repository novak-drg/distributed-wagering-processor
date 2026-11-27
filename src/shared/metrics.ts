/** Counters the application increments. */
export type CounterName =
  | 'wager_transactions_total'
  | 'idempotency_conflicts_total'
  | 'transient_failures_total'
  | 'wallet_reconciliations_total'
  | 'wallet_reconciliation_divergences_total';

/** Histograms the application observes into. */
export type HistogramName = 'wager_transaction_processing_ms';

export type MetricLabels = Readonly<Record<string, string>>;

/** Where the application records its metrics; how they are exposed is up to the implementation. */
export interface Metrics {
  increment(name: CounterName, labels?: MetricLabels): void;
  observe(name: HistogramName, value: number, labels?: MetricLabels): void;
}

export const METRICS = Symbol('Metrics');
