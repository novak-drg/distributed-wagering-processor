/** Counters the application increments. */
export type CounterName =
  | 'wager_transactions_total'
  | 'idempotency_conflicts_total'
  | 'transient_failures_total'
  | 'wallet_reconciliations_total'
  | 'wallet_reconciliation_divergences_total'
  | 'duplicate_deliveries_total'
  | 'queue_message_retries_total'
  | 'queue_messages_dead_lettered_total'
  | 'outbox_events_published_total'
  | 'outbox_publish_retries_total'
  | 'pending_reference_retries_total'
  | 'pending_references_resolved_total'
  | 'wallet_lock_contentions_total'
  | 'wallet_lock_waits_total';

/** Histograms the application observes into. Every value is in seconds. */
export type HistogramName =
  | 'wager_transaction_processing_seconds'
  | 'queue_message_handling_seconds'
  | 'outbox_publish_lag_seconds'
  | 'wallet_lock_wait_seconds';

export type MetricLabels = Readonly<Record<string, string>>;

/** Where the application records its metrics; how they are exposed is up to the implementation. */
export interface Metrics {
  increment(name: CounterName, labels?: MetricLabels): void;
  observe(name: HistogramName, value: number, labels?: MetricLabels): void;
}

export const METRICS = Symbol('Metrics');
