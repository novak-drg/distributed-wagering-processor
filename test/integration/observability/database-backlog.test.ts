import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { DatabaseBacklogSource } from '../../../src/observability/metrics/database-backlog.source.ts';
import { createMetricsPool } from '../../../src/observability/metrics/metrics-database-pool.ts';
import type { ApplicationLogger } from '../../../src/shared/application-logger.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';

// The database gauges over the real schema, on the gauges' own pool: the outbox gauges count and
// age only the events still unpublished, whatever the published ones around them.

const NOW = new Date('2026-11-27T12:00:00.000Z');
const silent: ApplicationLogger = { debug() {}, info() {}, warn() {}, error() {} };

/** An instant `seconds` before NOW. */
const before = (seconds: number): string => new Date(NOW.getTime() - seconds * 1_000).toISOString();

let db: TestDatabase;
let pool: ReturnType<typeof createMetricsPool> | undefined;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  try {
    await pool?.end();
  } finally {
    await db?.drop();
  }
});

async function insertEvent(occurredAt: string, publishedAt: string | null): Promise<void> {
  await db.sql(
    `INSERT INTO outbox_messages (id, aggregate_id, event_type, payload, occurred_at, attempts, published_at)
     VALUES (?::uuid, ?::uuid, 'WalletOpened', '{}'::jsonb, ?::timestamptz, 0, ?::timestamptz)`,
    [Bun.randomUUIDv7(), Bun.randomUUIDv7(), occurredAt, publishedAt],
  );
}

describe('the database gauges with published and pending events mixed', () => {
  it('count only the pending events, and age the oldest pending one, not the oldest event', async () => {
    // The oldest and the newest events are published; the two between them are pending.
    await insertEvent(before(3_600), before(3_590));
    await insertEvent(before(600), null);
    await insertEvent(before(300), null);
    await insertEvent(before(60), before(59));
    pool = createMetricsPool(db.config.database, 1_000, silent);
    const source = new DatabaseBacklogSource(pool, { now: () => new Date(NOW) });

    const readings = await source.read(new AbortController().signal);

    expect(readings).toEqual([
      { name: 'outbox_pending_messages', value: 2 },
      { name: 'outbox_oldest_pending_age_seconds', value: 600 },
      { name: 'wager_transactions_pending_reference', value: 0 },
    ]);
  });
});
