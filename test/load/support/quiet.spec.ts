import { describe, expect, test } from 'bun:test';
import { type Backlog, ProgressTracker, pollWhileProgressing, QuietTimeoutError } from './quiet.ts';

/** A read that returns the readings in order, the last one again once they run out. */
function readings(...sequence: Backlog[]): () => Promise<Backlog> {
  let index = 0;
  return async () => {
    const reading = sequence[Math.min(index, sequence.length - 1)] as Backlog;
    index += 1;
    return reading;
  };
}

const empty = (reading: Backlog): boolean => reading.unpublished === 0;
const INTERVAL_MS = 5;

describe('ProgressTracker', () => {
  test('progress is a backlog below its lowest or a settled count above its highest', () => {
    const tracker = new ProgressTracker();
    expect(tracker.progressed({ unpublished: 10, queued: 4, settled: 100 })).toBe(true);
    expect(tracker.progressed({ unpublished: 10, queued: 4, settled: 100 })).toBe(false);
    expect(tracker.progressed({ unpublished: 9, queued: 4, settled: 100 })).toBe(true);
    expect(tracker.progressed({ unpublished: 12, queued: 3, settled: 100 })).toBe(true);
    expect(tracker.progressed({ unpublished: 12, queued: 3, settled: 101 })).toBe(true);
    // Back up and down again to where it was: not past its best, so no progress.
    expect(tracker.progressed({ unpublished: 9, queued: 3, settled: 101 })).toBe(false);
  });
});

describe('pollWhileProgressing', () => {
  test('a drain longer than the stall limit passes while it keeps moving', async () => {
    // One fewer pending every third reading: 33 readings, well past the 100 ms limit in total.
    const sequence = Array.from({ length: 33 }, (_, index) => ({
      unpublished: 10 - Math.floor(index / 3),
    }));
    const started = Date.now();
    const reading = await pollWhileProgressing(
      'a slow drain',
      readings(...sequence),
      empty,
      { stallMs: 100, ceilingMs: 5_000 },
      INTERVAL_MS,
    );
    expect(reading.unpublished).toBe(0);
    expect(Date.now() - started).toBeGreaterThan(100);
  });

  test('fails once nothing moved for the stall limit', async () => {
    await expect(
      pollWhileProgressing(
        'a stuck outbox',
        readings({ unpublished: 5 }),
        empty,
        { stallMs: 40, ceilingMs: 5_000 },
        INTERVAL_MS,
      ),
    ).rejects.toThrow(/^no progress for 40 ms waiting for: a stuck outbox; last seen: /);
  });

  test('a backlog going up and down is not progress', async () => {
    const sequence = Array.from({ length: 200 }, (_, index) => ({
      unpublished: index % 2 === 0 ? 5 : 6,
    }));
    await expect(
      pollWhileProgressing(
        'an outbox that comes and goes',
        readings(...sequence),
        empty,
        { stallMs: 40, ceilingMs: 5_000 },
        INTERVAL_MS,
      ),
    ).rejects.toBeInstanceOf(QuietTimeoutError);
  });

  test('transactions being applied are progress while the backlog stays', async () => {
    const sequence: Backlog[] = [
      ...Array.from({ length: 30 }, (_, index) => ({ unpublished: 3, settled: index })),
      { unpublished: 0, settled: 30 },
    ];
    const started = Date.now();
    const reading = await pollWhileProgressing(
      'a queue being consumed',
      readings(...sequence),
      empty,
      { stallMs: 100, ceilingMs: 5_000 },
      INTERVAL_MS,
    );
    expect(reading.settled).toBe(30);
    expect(Date.now() - started).toBeGreaterThan(100);
  });

  test('stops at the ceiling even while it moves', async () => {
    let settled = 0;
    await expect(
      pollWhileProgressing(
        'endless work',
        async () => {
          settled += 1;
          return { unpublished: 1, settled };
        },
        empty,
        { stallMs: 1_000, ceilingMs: 60 },
        INTERVAL_MS,
      ),
    ).rejects.toThrow(/^Timed out after 60ms waiting for: endless work; last seen: /);
  });

  test('an error of the read itself goes through as it is', async () => {
    await expect(
      pollWhileProgressing(
        'a broken read',
        async () => {
          throw new RangeError('no database');
        },
        empty,
        { stallMs: 40, ceilingMs: 5_000 },
        INTERVAL_MS,
      ),
    ).rejects.toBeInstanceOf(RangeError);
  });
});
