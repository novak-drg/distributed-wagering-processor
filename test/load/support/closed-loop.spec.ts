import { describe, expect, test } from 'bun:test';
import { type RequestRecord, runClosedLoop } from './closed-loop.ts';
import { errorRateOf } from './repetition.ts';

// The request is fake and its delay is the thing measured, so Bun.sleep here is the workload,
// not a wait for another process.

interface Call {
  readonly worker: number;
  readonly iteration: number;
  readonly start: number;
  end?: number;
}

/** A fake request that answers `answer` after `delayMs(worker, iteration)` and records every call. */
function fakeRequest(
  delayMs: (worker: number, iteration: number) => number,
  answer: (iteration: number) => RequestRecord = () => ({ status: 200, succeeded: true }),
) {
  const calls: Call[] = [];
  const request = async (worker: number, iteration: number): Promise<RequestRecord> => {
    const call: Call = { worker, iteration, start: performance.now() };
    calls.push(call);
    await Bun.sleep(delayMs(worker, iteration));
    call.end = performance.now();
    return answer(iteration);
  };
  return { calls, request };
}

// The loop reads its own clock after the request resolves, a moment later than the fake request
// reads its own, so a call that ends within this margin of an edge can fall on either side of it.
const EDGE_MS = 5;

describe('runClosedLoop', () => {
  test('throughput counts the requests that finished inside the window, whenever they started', async () => {
    // The first request starts in the warm-up and finishes inside the window.
    const { calls, request } = fakeRequest((_, iteration) => (iteration === 0 ? 250 : 20));
    const result = await runClosedLoop({ concurrency: 1, warmupMs: 100, durationMs: 600, request });

    expect(result.windowMs).toBe(600);
    expect(result.windowEndMs - result.windowStartMs).toBeCloseTo(600, 6);
    const endedBetween = (from: number, to: number) =>
      calls.filter((call) => (call.end ?? 0) >= from && (call.end ?? 0) <= to);
    const surelyInside = endedBetween(result.windowStartMs + EDGE_MS, result.windowEndMs - EDGE_MS);
    const possiblyInside = endedBetween(
      result.windowStartMs - EDGE_MS,
      result.windowEndMs + EDGE_MS,
    );
    expect(surelyInside[0]?.iteration).toBe(0);
    expect(result.completedInWindow).toBeGreaterThanOrEqual(surelyInside.length);
    expect(result.completedInWindow).toBeLessThanOrEqual(possiblyInside.length);
    expect(result.httpRequestsCompletedInWindow).toBeGreaterThanOrEqual(surelyInside.length);
    expect(result.httpRequestsCompletedInWindow).toBeLessThanOrEqual(possiblyInside.length);
    // Its latency is not a sample: it started before the window.
    expect(Math.max(...result.samplesMs)).toBeLessThan(250);
    expect(result.samplesMs.length).toBe(calls.length - 1);
    expect(result.requestsSent).toBe(calls.length);
    expect(result.byStatus).toEqual({ '200': result.samplesMs.length });
    expect(result.succeeded).toBe(result.samplesMs.length);
    expect(result.byCode).toEqual({});
  });

  test('a slow failure that started inside the window counts in the statuses and the tail', async () => {
    // Five quick answers, then a 503 that takes longer than what is left of the window.
    const { calls, request } = fakeRequest(
      (_, iteration) => (iteration < 5 ? 20 : 600),
      (iteration) =>
        iteration < 5
          ? { status: 200, succeeded: true }
          : { status: 503, code: 'TEMPORARILY_UNAVAILABLE' },
    );
    const result = await runClosedLoop({ concurrency: 1, warmupMs: 0, durationMs: 400, request });

    expect(calls).toHaveLength(6);
    expect(result.byStatus).toEqual({ '200': 5, '503': 1 });
    expect(result.byCode).toEqual({ TEMPORARILY_UNAVAILABLE: 1 });
    expect(result.succeeded).toBe(5);
    expect(errorRateOf(result.byStatus, new Set([200]))).toBeCloseTo(1 / 6, 9);
    expect(Math.max(...result.samplesMs)).toBeGreaterThanOrEqual(590);
    // It finished after the window: in the tail and in flight at the end, not in the throughput.
    expect(result.inFlightAtEnd).toBe(1);
    expect(result.completedInWindow).toBe(5);
  });

  test('counts the requests running when the window closes and waits for them', async () => {
    const { calls, request } = fakeRequest(() => 50);
    const result = await runClosedLoop({ concurrency: 4, warmupMs: 0, durationMs: 120, request });

    // Each client has one request in flight at any moment, so four are running at the end, unless
    // a timer fires early enough for a call to end right at the edge.
    const endedAfter = (from: number) => calls.filter((call) => (call.end ?? 0) > from);
    expect(result.inFlightAtEnd).toBeGreaterThanOrEqual(
      endedAfter(result.windowEndMs + EDGE_MS).length,
    );
    expect(result.inFlightAtEnd).toBeLessThanOrEqual(
      endedAfter(result.windowEndMs - EDGE_MS).length,
    );
    expect(result.inFlightAtEnd).toBeLessThanOrEqual(4);
    expect(calls.every((call) => call.end !== undefined)).toBe(true);
    expect(new Set(calls.map((call) => call.worker))).toEqual(new Set([0, 1, 2, 3]));
    // Iterations of each client are consecutive from 0.
    for (const worker of [0, 1, 2, 3]) {
      const iterations = calls.filter((call) => call.worker === worker).map((c) => c.iteration);
      expect(iterations).toEqual(iterations.map((_, index) => index));
    }
  });

  test('counts the completions of each second of the window and the requests of an operation', async () => {
    const { request } = fakeRequest(
      () => 40,
      () => ({ status: 200, succeeded: true, requests: 2 }),
    );
    const result = await runClosedLoop({ concurrency: 2, warmupMs: 0, durationMs: 1500, request });

    expect(result.completedPerSecond).toHaveLength(2);
    expect(result.completedPerSecond.every((count) => count > 0)).toBe(true);
    expect(result.completedPerSecond.reduce((sum, count) => sum + count, 0)).toBe(
      result.completedInWindow,
    );
    expect(result.httpRequestsCompletedInWindow).toBe(result.completedInWindow * 2);
  });

  test('a request that throws is a record with status 0 named by the error', async () => {
    let failures = 0;
    const result = await runClosedLoop({
      concurrency: 2,
      warmupMs: 0,
      durationMs: 100,
      request: async (_, iteration) => {
        await Bun.sleep(10);
        if (iteration % 2 === 0) {
          failures += 1;
          throw new TypeError('connection refused');
        }
        return { status: 503, code: 'TEMPORARILY_UNAVAILABLE' };
      },
    });

    expect(failures).toBeGreaterThan(0);
    const total = result.samplesMs.length;
    expect((result.byStatus['0'] ?? 0) + (result.byStatus['503'] ?? 0)).toBe(total);
    expect(result.byStatus['0']).toBeGreaterThan(0);
    expect(result.byCode.TypeError).toBe(result.byStatus['0']);
    expect(result.byCode.TEMPORARILY_UNAVAILABLE).toBe(result.byStatus['503']);
    expect(result.succeeded).toBe(0);
  });

  test('reports the CPU of this process during the window', async () => {
    const result = await runClosedLoop({
      concurrency: 1,
      warmupMs: 0,
      durationMs: 100,
      request: async () => {
        await Bun.sleep(5);
        return { status: 200 };
      },
    });
    expect(result.generatorCpuPercent).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(result.generatorCpuPercent)).toBe(true);
  });

  test('refuses a concurrency below 1 and an empty window', async () => {
    const request = async (): Promise<RequestRecord> => ({ status: 200 });
    await expect(
      runClosedLoop({ concurrency: 0, warmupMs: 0, durationMs: 10, request }),
    ).rejects.toThrow(RangeError);
    await expect(
      runClosedLoop({ concurrency: 1, warmupMs: 0, durationMs: 0, request }),
    ).rejects.toThrow(RangeError);
  });
});
