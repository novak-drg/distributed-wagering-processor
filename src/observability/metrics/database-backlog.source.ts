import type { Clock } from '../../shared/clock.ts';
import type { GaugeReading, GaugeSource } from './gauges.ts';

const BACKLOG_SQL = `SELECT
  (SELECT count(*) FROM outbox_messages WHERE published_at IS NULL)::integer AS "outboxPending",
  (SELECT (extract(epoch FROM min(occurred_at)) * 1000)::float8
     FROM outbox_messages WHERE published_at IS NULL) AS "oldestPendingEpochMs",
  (SELECT count(*) FROM wager_transactions WHERE status = 'PENDING_REFERENCE')::integer AS "pendingReferences"`;

interface BacklogRow {
  readonly outboxPending: number;
  readonly oldestPendingEpochMs: number | null;
  readonly pendingReferences: number;
}

/** A connection of BacklogPool. */
export interface BacklogConnection {
  query<R>(text: string): Promise<{ readonly rows: R[] }>;
  /** With true, the connection is closed instead of going back to the pool. */
  release(destroy?: boolean): void;
}

/** The part of a `pg` pool the source uses. */
export interface BacklogPool {
  connect(): Promise<BacklogConnection>;
}

/**
 * `work`, or a rejection with the signal's reason as soon as `signal` aborts. A value `work` brings
 * after that goes to `late`; a later failure is dropped.
 */
function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal,
  late: (value: T) => void = () => {},
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => {
      work.then(late, () => {});
      reject(signal.reason);
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}

/**
 * Outbox backlog and pending references, in one statement on a pool of its own, whose options bound
 * the statement and the wait for its answer. A connection that failed, or that is still busy when
 * the signal aborts, is closed rather than given back: the next read opens a new one instead of
 * queueing behind an answer that may never come.
 */
export class DatabaseBacklogSource implements GaugeSource {
  readonly source = 'postgres';

  constructor(
    private readonly pool: BacklogPool,
    private readonly clock: Clock,
  ) {}

  async read(signal: AbortSignal): Promise<readonly GaugeReading[]> {
    const row = await this.query(signal);
    if (row === undefined) {
      throw new Error('the backlog query returned no row');
    }
    // The application's clock wrote occurred_at, so the same clock measures the age.
    const oldestAgeSeconds =
      row.oldestPendingEpochMs === null
        ? 0
        : Math.max(0, (this.clock.now().getTime() - row.oldestPendingEpochMs) / 1000);
    return [
      { name: 'outbox_pending_messages', value: row.outboxPending },
      { name: 'outbox_oldest_pending_age_seconds', value: oldestAgeSeconds },
      { name: 'wager_transactions_pending_reference', value: row.pendingReferences },
    ];
  }

  private async query(signal: AbortSignal): Promise<BacklogRow | undefined> {
    const connection = await untilAborted(this.pool.connect(), signal, (late) =>
      late.release(true),
    );
    let answered = false;
    try {
      const { rows } = await untilAborted(connection.query<BacklogRow>(BACKLOG_SQL), signal);
      answered = true;
      return rows[0];
    } finally {
      connection.release(!answered);
    }
  }
}
