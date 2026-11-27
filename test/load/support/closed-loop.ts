// The closed-loop load model: each client sends a request, waits for its answer and sends the
// next one at once. Throughput is the most this concurrency gets; latency includes the queue the
// clients themselves form.

export interface RequestRecord {
  readonly status: number;
  /** The error body's code, or the network error's name when no response came. */
  readonly code?: string;
}

export interface ClosedLoopOptions {
  readonly concurrency: number;
  readonly warmupMs: number;
  readonly durationMs: number;
  /** One request of one client; never throws (a network error is a record with status 0). */
  readonly request: (worker: number, iteration: number) => Promise<RequestRecord>;
}

export interface ClosedLoopResult {
  readonly windowMs: number;
  /** performance.now() when the measured window opened and closed. */
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  /** Latency of every request that started and finished inside the window, in milliseconds. */
  readonly samplesMs: Float64Array;
  readonly byStatus: Readonly<Record<string, number>>;
  readonly byCode: Readonly<Record<string, number>>;
  /** Requests still running when the window closed; resolved later by the correctness checks. */
  readonly inFlightAtEnd: number;
  /** CPU of this process during the window, in percent of one core. */
  readonly generatorCpuPercent: number;
  /** Every request sent, warm-up and those in flight at the end included. */
  readonly requestsSent: number;
}

/** The record of a request that threw anyway: no response, named by the error. */
export function recordOfThrown(error: unknown): RequestRecord {
  return { status: 0, code: error instanceof Error ? error.name : typeof error };
}

function increment(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

/**
 * Runs `concurrency` clients back to back: each sends its next request as soon as the last
 * answered. No request starts once the window has closed; the promise resolves when the requests
 * still running then have finished, so nothing the clients sent is left behind.
 */
export async function runClosedLoop(options: ClosedLoopOptions): Promise<ClosedLoopResult> {
  const { concurrency, warmupMs, durationMs, request } = options;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new RangeError('concurrency must be a whole number of at least 1');
  }
  if (!(warmupMs >= 0 && durationMs > 0)) {
    throw new RangeError('the warm-up must be at least 0 ms and the window above 0 ms');
  }
  const startedAt = performance.now();
  const windowStartMs = startedAt + warmupMs;
  const windowEndMs = windowStartMs + durationMs;

  const samples: number[] = [];
  const byStatus: Record<string, number> = {};
  const byCode: Record<string, number> = {};
  let inFlightAtEnd = 0;
  let requestsSent = 0;

  // CPU at the edges of the window, read by timers so a slow request does not delay the reading.
  let cpuAtStart: CpuReading | undefined;
  let cpuAtEnd: CpuReading | undefined;
  const startTimer = setTimeout(() => {
    cpuAtStart = { usage: process.cpuUsage(), at: performance.now() };
  }, warmupMs);
  const endTimer = setTimeout(() => {
    cpuAtEnd = { usage: process.cpuUsage(), at: performance.now() };
  }, warmupMs + durationMs);

  const client = async (worker: number): Promise<void> => {
    let iteration = 0;
    while (performance.now() < windowEndMs) {
      const start = performance.now();
      requestsSent += 1;
      let record: RequestRecord;
      try {
        record = await request(worker, iteration);
      } catch (error) {
        record = recordOfThrown(error);
      }
      const end = performance.now();
      iteration += 1;
      if (start >= windowStartMs && end <= windowEndMs) {
        samples.push(end - start);
        increment(byStatus, String(record.status));
        if (record.code !== undefined) {
          increment(byCode, record.code);
        }
      } else if (end > windowEndMs) {
        inFlightAtEnd += 1;
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: concurrency }, (_, worker) => client(worker)));
  } finally {
    clearTimeout(startTimer);
    clearTimeout(endTimer);
  }

  // A timer that had not fired by the end of the loop reads now.
  const now: CpuReading = { usage: process.cpuUsage(), at: performance.now() };
  const first = cpuAtStart ?? now;
  const last = cpuAtEnd ?? now;
  const cpuMicros = cpuDelta(first.usage, last.usage);
  const wallMicros = (last.at - first.at) * 1000;

  return {
    windowMs: durationMs,
    windowStartMs,
    windowEndMs,
    samplesMs: Float64Array.from(samples),
    byStatus,
    byCode,
    inFlightAtEnd,
    generatorCpuPercent: wallMicros > 0 ? (cpuMicros / wallMicros) * 100 : 0,
    requestsSent,
  };
}

type CpuUsage = ReturnType<typeof process.cpuUsage>;

interface CpuReading {
  readonly usage: CpuUsage;
  /** performance.now() of the reading. */
  readonly at: number;
}

/** User plus system CPU between two readings, in microseconds. */
function cpuDelta(from: CpuUsage, to: CpuUsage): number {
  return to.user - from.user + (to.system - from.system);
}
