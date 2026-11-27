import { describe, expect, test } from 'bun:test';
import { type RequestRecord, runClosedLoop } from './closed-loop.ts';

// The request is fake and its delay is the thing measured, so Bun.sleep here is the workload,
// not a wait for another process.

interface Call {
  readonly worker: number;
  readonly iteration: number;
  readonly start: number;
  end?: number;
}

/** A fake request that answers 200 after `delayMs(worker, iteration)` and records every call. */
function fakeRequest(delayMs: (worker: number, iteration: number) => number) {
  const calls: Call[] = [];
  const request = async (worker: number, iteration: number): Promise<RequestRecord> => {
    const call: Call = { worker, iteration, start: performance.now() };
    calls.push(call);
    await Bun.sleep(delayMs(worker, iteration));
    call.end = performance.now();
    return { status: 200 };
  };
  return { calls, request };
}

describe('runClosedLoop', () => {
  test('samples only the requests that started and finished inside the window', async () => {
    // The first request spans the start of the window; the later ones are short.
    const { calls, request } = fakeRequest((_, iteration) => (iteration === 0 ? 250 : 20));
    const result = await runClosedLoop({
      concurrency: 1,
      warmupMs: 100,
      durationMs: 600,
      request,
    });

    expect(result.windowMs).toBe(600);
    expect(result.windowEndMs - result.windowStartMs).toBeCloseTo(600, 6);
    expect(result.samplesMs.length).toBeGreaterThan(0);
    // The long first request is left out; every sample is one of the short ones.
    expect(Math.max(...result.samplesMs)).toBeLessThan(250);
    // Every call is the first one, a sample or the one in flight at the end.
    expect(result.inFlightAtEnd).toBe(1);
    expect(calls.length).toBe(result.samplesMs.length + 2);
    expect(result.requestsSent).toBe(calls.length);
    expect(result.byStatus).toEqual({ '200': result.samplesMs.length });
    expect(result.byCode).toEqual({});
  });

  test('counts the requests running when the window closes and waits for them', async () => {
    const { calls, request } = fakeRequest(() => 50);
    const result = await runClosedLoop({ concurrency: 4, warmupMs: 0, durationMs: 120, request });

    // Each client has one request in flight at any moment, so four are running at the end.
    expect(result.inFlightAtEnd).toBe(4);
    expect(calls.every((call) => call.end !== undefined)).toBe(true);
    expect(calls.filter((call) => (call.end ?? 0) > result.windowEndMs)).toHaveLength(4);
    expect(new Set(calls.map((call) => call.worker))).toEqual(new Set([0, 1, 2, 3]));
    // Iterations of each client are consecutive from 0.
    for (const worker of [0, 1, 2, 3]) {
      const iterations = calls.filter((call) => call.worker === worker).map((c) => c.iteration);
      expect(iterations).toEqual(iterations.map((_, index) => index));
    }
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
