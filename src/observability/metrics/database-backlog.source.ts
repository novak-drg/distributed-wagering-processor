import type { MikroORM } from '@mikro-orm/postgresql';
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

/**
 * Outbox backlog and pending references, in one statement bounded by its own statement_timeout, in
 * a transaction of its own: when the time runs out the server cancels the statement and the
 * transaction rolls back, so the connection goes back to the pool.
 */
export class DatabaseBacklogSource implements GaugeSource {
  readonly source = 'postgres';

  constructor(
    private readonly orm: MikroORM,
    private readonly clock: Clock,
    private readonly statementTimeoutMs: number,
  ) {
    // 0 would disable the statement timeout.
    if (!Number.isSafeInteger(statementTimeoutMs) || statementTimeoutMs < 1) {
      throw new RangeError('the statement timeout must be an integer of at least 1 millisecond');
    }
  }

  async read(): Promise<readonly GaugeReading[]> {
    const [row] = await this.orm.em.fork().transactional(async (em) => {
      // is_local = true: the setting ends with the transaction, never stays on the connection.
      await em.execute("SELECT set_config('statement_timeout', ?, true)", [
        String(this.statementTimeoutMs),
      ]);
      return em.execute<BacklogRow[]>(BACKLOG_SQL);
    });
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
}
