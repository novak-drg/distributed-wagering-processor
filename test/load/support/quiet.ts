import type { TestDatabase } from '../../integration/support/database.ts';
import { pollUntil } from '../../integration/support/poll.ts';
import type { TestQueues } from '../../integration/support/queues.ts';

// The end of a repetition is a state, not a delay: nothing left to publish, to settle or to
// consume.

const QUIET_INTERVAL_MS = 100;
const OUTBOX_INTERVAL_MS = 50;

interface Activity {
  unpublished: number;
  pending: number;
  visible?: number;
  notVisible?: number;
}

/** Polls until the outbox is published, nothing is PENDING or PENDING_REFERENCE and the wager queue is empty. */
export async function waitForQuiet(
  db: TestDatabase,
  queues: TestQueues,
  timeoutMs: number,
): Promise<void> {
  let last: Activity | undefined;
  try {
    await pollUntil(
      'the outbox published, no transaction PENDING or PENDING_REFERENCE, the wager queue empty',
      async () => {
        const [row] = await db.sql<Activity>(
          `SELECT (SELECT count(*)::integer FROM outbox_messages WHERE published_at IS NULL) AS unpublished,
                  (SELECT count(*)::integer FROM wager_transactions
                    WHERE status IN ('PENDING', 'PENDING_REFERENCE')) AS pending`,
        );
        if (row === undefined) {
          return undefined;
        }
        last = row;
        if (row.unpublished !== 0 || row.pending !== 0) {
          return undefined;
        }
        const counts = await queues.counts('queue');
        last = { ...row, ...counts };
        return counts.visible === 0 && counts.notVisible === 0 ? true : undefined;
      },
      { timeoutMs, intervalMs: QUIET_INTERVAL_MS },
    );
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; last seen: ${JSON.stringify(last)}`,
    );
  }
}

/** The number of outbox rows not published yet: what the outbox_pending_messages gauge counts. */
export async function unpublishedOutboxRows(db: TestDatabase): Promise<number> {
  const [row] = await db.sql<{ unpublished: number }>(
    'SELECT count(*)::integer AS unpublished FROM outbox_messages WHERE published_at IS NULL',
  );
  if (row === undefined) {
    throw new Error('the outbox count returned no row');
  }
  return row.unpublished;
}

/**
 * Polls until no outbox row is left unpublished and resolves with performance.now() of the first
 * poll that saw none.
 */
export async function waitForOutboxPublished(db: TestDatabase, timeoutMs: number): Promise<number> {
  return pollUntil(
    'every outbox row published',
    async () => ((await unpublishedOutboxRows(db)) === 0 ? performance.now() : undefined),
    { timeoutMs, intervalMs: OUTBOX_INTERVAL_MS },
  );
}
