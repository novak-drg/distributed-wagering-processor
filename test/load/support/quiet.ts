import type { TestDatabase } from '../../integration/support/database.ts';
import { pollUntil } from '../../integration/support/poll.ts';
import type { TestQueues } from '../../integration/support/queues.ts';

// The end of a repetition is a state, not a delay: nothing left to publish, to settle or to
// consume. A long drain is not a failure while it moves: a wait fails only after a stretch with
// no progress at all, or at a ceiling far above any drain of this plan.

const QUIET_INTERVAL_MS = 100;
const OUTBOX_INTERVAL_MS = 50;

export interface QuietLimits {
  /** How long a wait goes on without any progress before it fails. */
  readonly stallMs: number;
  /** The most a wait ever takes, progress or not. */
  readonly ceilingMs: number;
}

export const QUIET_LIMITS: QuietLimits = { stallMs: 30_000, ceilingMs: 15 * 60_000 };

/** What a wait watches; a count a reading leaves out is not compared. */
export interface Backlog {
  /** Outbox rows not published yet. */
  readonly unpublished?: number;
  /** Messages of the wager queue, visible and in flight. */
  readonly queued?: number;
  /** Transactions settled so far (or messages processed): grows while work is applied. */
  readonly settled?: number;
}

/** A wait for quiet that ended without it: no progress for too long, or the ceiling reached. */
export class QuietTimeoutError extends Error {
  override readonly name = 'QuietTimeoutError';
}

/**
 * The best of each count seen so far. Progress is a backlog below its lowest or a settled count
 * above its highest, so counts going up and down again do not pass for progress.
 */
export class ProgressTracker {
  private lowestUnpublished = Number.POSITIVE_INFINITY;
  private lowestQueued = Number.POSITIVE_INFINITY;
  private highestSettled = Number.NEGATIVE_INFINITY;

  /** Whether this reading moved a count past its best; the first reading always does. */
  progressed(reading: Backlog): boolean {
    let moved = false;
    if (reading.unpublished !== undefined && reading.unpublished < this.lowestUnpublished) {
      this.lowestUnpublished = reading.unpublished;
      moved = true;
    }
    if (reading.queued !== undefined && reading.queued < this.lowestQueued) {
      this.lowestQueued = reading.queued;
      moved = true;
    }
    if (reading.settled !== undefined && reading.settled > this.highestSettled) {
      this.highestSettled = reading.settled;
      moved = true;
    }
    return moved;
  }
}

/**
 * Polls `read` every `intervalMs` until `done` holds and resolves with that reading. Throws
 * QuietTimeoutError after `limits.stallMs` without progress, or at `limits.ceilingMs`; an error of
 * `read` itself goes through as it is.
 */
export async function pollWhileProgressing<T extends Backlog>(
  description: string,
  read: () => Promise<T>,
  done: (reading: T) => boolean,
  limits: QuietLimits,
  intervalMs: number,
): Promise<T> {
  const tracker = new ProgressTracker();
  let lastProgressAt = Date.now();
  let last: T | undefined;
  try {
    return await pollUntil(
      description,
      async () => {
        const reading = await read();
        last = reading;
        if (done(reading)) {
          return reading;
        }
        if (tracker.progressed(reading)) {
          lastProgressAt = Date.now();
        } else if (Date.now() - lastProgressAt >= limits.stallMs) {
          throw new QuietTimeoutError(
            `no progress for ${limits.stallMs} ms waiting for: ${description}; last seen: ${JSON.stringify(last)}`,
          );
        }
        return undefined;
      },
      { timeoutMs: limits.ceilingMs, intervalMs },
    );
  } catch (error) {
    if (error instanceof QuietTimeoutError || last === undefined) {
      throw error;
    }
    if (error instanceof Error && error.message.startsWith('Timed out after')) {
      throw new QuietTimeoutError(`${error.message}; last seen: ${JSON.stringify(last)}`);
    }
    throw error;
  }
}

interface Activity extends Backlog {
  readonly unpublished: number;
  readonly pending: number;
  readonly settled: number;
  readonly queued: number;
}

/**
 * Polls until the outbox is published, nothing is PENDING or PENDING_REFERENCE and the wager queue
 * is empty, while outbox rows get published, queue messages consumed or transactions settled.
 */
export async function waitForQuiet(
  db: TestDatabase,
  queues: TestQueues,
  limits: QuietLimits = QUIET_LIMITS,
): Promise<void> {
  await pollWhileProgressing(
    'the outbox published, no transaction PENDING or PENDING_REFERENCE, the wager queue empty',
    async (): Promise<Activity> => {
      const [[row], counts] = await Promise.all([
        db.sql<{ unpublished: number; pending: number; settled: number }>(
          `SELECT (SELECT count(*)::integer FROM outbox_messages WHERE published_at IS NULL) AS unpublished,
                  count(*) FILTER (WHERE status IN ('PENDING', 'PENDING_REFERENCE'))::integer AS pending,
                  count(*) FILTER (WHERE processed_at IS NOT NULL)::integer AS settled
             FROM wager_transactions`,
        ),
        queues.counts('queue'),
      ]);
      if (row === undefined) {
        throw new Error('the activity count returned no row');
      }
      return { ...row, queued: counts.visible + counts.notVisible };
    },
    (activity) => activity.unpublished === 0 && activity.pending === 0 && activity.queued === 0,
    limits,
    QUIET_INTERVAL_MS,
  );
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
 * Polls until no outbox row is left unpublished, while rows keep getting published, and resolves
 * with performance.now() of the first poll that saw none.
 */
export async function waitForOutboxPublished(
  db: TestDatabase,
  limits: QuietLimits = QUIET_LIMITS,
): Promise<number> {
  const reading = await pollWhileProgressing(
    'every outbox row published',
    async () => ({ unpublished: await unpublishedOutboxRows(db), at: performance.now() }),
    (outbox) => outbox.unpublished === 0,
    limits,
    OUTBOX_INTERVAL_MS,
  );
  return reading.at;
}
