import type { CounterName, HistogramName } from '../shared/metrics.ts';

export interface MetricDefinition {
  readonly help: string;
  /**
   * Label names the callers use. A counter without labels is exposed as 0 before it is first
   * incremented.
   */
  readonly labels: readonly string[];
}

export interface HistogramDefinition extends MetricDefinition {
  /** Upper bounds in seconds, strictly increasing; +Inf is implicit. */
  readonly buckets: readonly number[];
}

/** 1 ms (an uncontended database round trip) to 10 s (past the 5 s lock timeout). */
export const LATENCY_BUCKETS_SECONDS = [
  0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
] as const;

/** 10 ms to 5 min, the cap of the publication backoff. */
export const LAG_BUCKETS_SECONDS = [
  0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300,
] as const;

const PER_INSTANCE = 'Per instance: sum across instances.';

export const COUNTERS: Readonly<Record<CounterName, MetricDefinition>> = {
  wager_transactions_total: {
    help: `Transactions decided by the apply use case (HTTP and queue), by resulting status and replay. ${PER_INSTANCE}`,
    labels: ['status', 'replay'],
  },
  idempotency_conflicts_total: {
    help: `Submissions refused because the key or the provider transaction id belongs to another payload. ${PER_INSTANCE}`,
    labels: ['conflict'],
  },
  transient_failures_total: {
    help: `Failures a retry can overcome, by reason; LOCK_TIMEOUT, DEADLOCK and SERIALIZATION_FAILURE are lock conflicts, CONNECTION includes a database that stopped answering a query, and IDENTITY_PROVIDER_UNAVAILABLE means the identity provider's keys could not be fetched. ${PER_INSTANCE}`,
    labels: ['reason'],
  },
  wallet_reconciliations_total: {
    help: `Wallet reconciliations run, by result. ${PER_INSTANCE}`,
    labels: ['consistent'],
  },
  wallet_reconciliation_divergences_total: {
    help: `Reconciliations that found the stored balance different from the ledger, or a ledger entry without the counterpart that cancels it. ${PER_INSTANCE}`,
    labels: [],
  },
  duplicate_deliveries_total: {
    help: `Queue deliveries the inbox recognised as already applied. ${PER_INSTANCE}`,
    labels: [],
  },
  queue_message_retries_total: {
    help: `Queue messages released with a backoff for another attempt, by reason; DEAD_LETTER_SEND_FAILED when the dead-letter queue did not accept the message. ${PER_INSTANCE}`,
    labels: ['reason'],
  },
  queue_messages_dead_lettered_total: {
    help: `Queue messages sent to the dead-letter queue, by reason. ${PER_INSTANCE}`,
    labels: ['reason'],
  },
  outbox_events_published_total: {
    help: `Integration events whose publication was confirmed, by event type. ${PER_INSTANCE}`,
    labels: ['event_type'],
  },
  outbox_publish_retries_total: {
    help: `Outbox events whose publication failed and will be tried again, by reason. ${PER_INSTANCE}`,
    labels: ['reason'],
  },
  pending_reference_retries_total: {
    help: `Pending-reference transactions rescheduled because the reference is still missing. ${PER_INSTANCE}`,
    labels: [],
  },
  pending_references_resolved_total: {
    help: `Pending-reference transactions the worker decided, by resulting status. ${PER_INSTANCE}`,
    labels: ['status'],
  },
  wallet_lock_contentions_total: {
    help: `Requests that had to wait for their wallet: they waited in this instance's line for it, every slot of the wallet being taken. ${PER_INSTANCE}`,
    labels: [],
  },
  wallet_lock_waits_total: {
    help: `Wallet row locks (SELECT ... FOR UPDATE) that took 5 ms or more to be answered, a failed one (a lock timeout) included: mostly a wait behind another transaction, in this or in another instance; under load a call nobody blocked can pass 5 ms too, so it is a trend, not an exact count of conflicts. ${PER_INSTANCE}`,
    labels: [],
  },
};

export const HISTOGRAMS: Readonly<Record<HistogramName, HistogramDefinition>> = {
  wager_transaction_processing_seconds: {
    help: `Duration of each run of the apply use case past validation, from its start to its outcome or its failure, a lock or statement timeout included. ${PER_INSTANCE}`,
    labels: [],
    buckets: LATENCY_BUCKETS_SECONDS,
  },
  queue_message_handling_seconds: {
    help: `From the start of a queue message's handling to its applied disposition, by disposition. ${PER_INSTANCE}`,
    labels: ['disposition'],
    buckets: LATENCY_BUCKETS_SECONDS,
  },
  outbox_publish_lag_seconds: {
    help: `From an event's occurrence to its confirmed publication. ${PER_INSTANCE}`,
    labels: [],
    buckets: LAG_BUCKETS_SECONDS,
  },
  wallet_lock_wait_seconds: {
    help: `Time a request waited for its wallet, one observation per wait: in this instance's line for the wallet when every slot of it was taken, and for its row lock (SELECT ... FOR UPDATE), round trip included. ${PER_INSTANCE}`,
    labels: [],
    buckets: LATENCY_BUCKETS_SECONDS,
  },
};
