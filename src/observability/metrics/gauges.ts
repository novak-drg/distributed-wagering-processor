import type { MetricLabels } from '../../shared/metrics.ts';

export type GaugeName =
  | 'outbox_pending_messages'
  | 'outbox_oldest_pending_age_seconds'
  | 'wager_transactions_pending_reference'
  | 'sqs_queue_messages';

export type GaugeSourceName = 'postgres' | 'sqs';

export interface GaugeReading {
  readonly name: GaugeName;
  readonly labels?: MetricLabels;
  readonly value: number;
}

/** A dependency read at scrape time. */
export interface GaugeSource {
  /** The source label of metrics_source_up. */
  readonly source: GaugeSourceName;
  /**
   * The current values; rejects when the dependency cannot be read. Settles soon after `signal`
   * aborts.
   */
  read(signal: AbortSignal): Promise<readonly GaugeReading[]>;
}

const GLOBAL =
  'Global: read from the shared database or queues, so every instance reports the same value; aggregate with max, not sum.';

export const GAUGES: Readonly<Record<GaugeName, { readonly help: string }>> = {
  outbox_pending_messages: {
    help: `Outbox events not yet published, those in backoff included. ${GLOBAL}`,
  },
  outbox_oldest_pending_age_seconds: {
    help: `Age of the oldest unpublished outbox event; 0 when there is none. ${GLOBAL}`,
  },
  wager_transactions_pending_reference: {
    help: `Transactions waiting for their reference (PENDING_REFERENCE). ${GLOBAL}`,
  },
  sqs_queue_messages: {
    help: `Approximate messages in a queue at scrape time; state is visible or in_flight. ${GLOBAL}`,
  },
};

export const METRICS_SOURCE_UP_HELP =
  '1 when this scrape read the source within the time limit, 0 otherwise; the gauges of a source at 0 are left out. Per instance.';

export const GAUGE_SOURCES = Symbol('GaugeSources');
export const GAUGE_READ_TIMEOUT_MS = Symbol('GaugeReadTimeoutMs');
/** Per source and scrape: the scrape answers within about this long, whatever the dependencies do. */
export const DEFAULT_GAUGE_READ_TIMEOUT_MS = 1_000;
