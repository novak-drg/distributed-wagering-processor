import type { TestDatabase } from '../../integration/support/database.ts';
import { pollUntil } from '../../integration/support/poll.ts';

// What PostgreSQL shows of the instances: each one sends its name as application_name
// (PGAPPNAME), so pg_stat_activity tells which process a session belongs to.

/**
 * Below the 5 s lock_timeout of the instances and the 5 s visibility of the test queues: past it,
 * lock timeouts and redeliveries would change the exact counts a test asserts.
 */
const WAITERS_TIMEOUT_MS = 4_000;
const WAITERS_INTERVAL_MS = 5;
const SESSIONS_GONE_TIMEOUT_MS = 10_000;
const SESSIONS_GONE_INTERVAL_MS = 10;

interface WaitingRow {
  application_name: string;
  waiting: number;
  blockedByHolder: number;
}

/**
 * Polls pg_stat_activity of this database until sessions waiting for a lock come from every one of
 * `instances` (by application_name) and at least one of them is blocked by `holderPid`. Resolves
 * with the number of waiting sessions per instance.
 */
export async function waitForWaitersFrom(
  db: TestDatabase,
  holderPid: number,
  instances: readonly string[],
): Promise<Record<string, number>> {
  let last: WaitingRow[] = [];
  try {
    return await pollUntil(
      `sessions waiting for a lock from ${instances.join(', ')}, one blocked by backend ${holderPid}`,
      async () => {
        last = await db.sql<WaitingRow>(
          `SELECT application_name,
                  count(*)::integer AS waiting,
                  count(*) FILTER (WHERE ?::integer = ANY(pg_blocking_pids(pid)))::integer AS "blockedByHolder"
             FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
            GROUP BY application_name`,
          [holderPid],
        );
        const ours = last.filter((row) => instances.includes(row.application_name));
        const everyOne = instances.every((name) =>
          ours.some((row) => row.application_name === name && row.waiting > 0),
        );
        if (!everyOne || !ours.some((row) => row.blockedByHolder > 0)) {
          return undefined;
        }
        return Object.fromEntries(ours.map((row) => [row.application_name, row.waiting]));
      },
      { timeoutMs: WAITERS_TIMEOUT_MS, intervalMs: WAITERS_INTERVAL_MS },
    );
  } catch (error) {
    const seen = last.map((row) => `${row.application_name || '(none)'}: ${row.waiting}`);
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; last seen: ${seen.join(', ') || 'no session waiting'}`,
    );
  }
}

/** Sessions of `instance` (by application_name) blocked by `holderPid` right now, read once. */
export async function sessionsBlockedBy(
  db: TestDatabase,
  holderPid: number,
  instance: string,
): Promise<number> {
  const [row] = await db.sql<{ blocked: number }>(
    `SELECT count(*)::integer AS blocked
       FROM pg_stat_activity
      WHERE datname = current_database() AND application_name = ?
        AND ?::integer = ANY(pg_blocking_pids(pid))`,
    [instance, holderPid],
  );
  return row?.blocked ?? 0;
}

/** Polls until no session of these instances is left in the database. */
export async function waitForSessionsGone(
  db: TestDatabase,
  instances: readonly string[],
): Promise<void> {
  if (instances.length === 0) {
    return;
  }
  await pollUntil(
    `no session left of ${instances.join(', ')}`,
    async () => {
      const [row] = await db.sql<{ sessions: number }>(
        `SELECT count(*)::integer AS sessions
           FROM pg_stat_activity
          WHERE datname = current_database()
            AND application_name IN (${instances.map(() => '?').join(', ')})`,
        instances,
      );
      return row?.sessions === 0 ? true : undefined;
    },
    { timeoutMs: SESSIONS_GONE_TIMEOUT_MS, intervalMs: SESSIONS_GONE_INTERVAL_MS },
  );
}
