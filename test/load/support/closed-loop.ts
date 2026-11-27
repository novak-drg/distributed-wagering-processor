// The closed-loop load model: each client sends a request, waits for its answer and sends the
// next one at once. Throughput is the most this concurrency gets; latency includes the queue the
// clients themselves form.
//
// Two populations come out of one window. Throughput counts the requests that finished inside it,
// whenever they started. Latency, statuses and outcomes take every request that started inside it,
// waiting for those still running when it closes, so a slow failure is never left out.

export interface RequestRecord {
  readonly status: number;
  /** The error body's code, or the network error's name when no response came. */
  readonly code?: string;
  /** The answer is the success its operation expects; a 503 or no answer never is. */
  readonly succeeded?: boolean;
  /** HTTP requests the operation sent; 1 when absent. */
  readonly requests?: number;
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
  /** Latency of every request that started inside the window, those that ended after it included. */
  readonly samplesMs: Float64Array;
  /** Statuses and codes of the requests that started inside the window. */
  readonly byStatus: Readonly<Record<string, number>>;
  readonly byCode: Readonly<Record<string, number>>;
  /** Of the requests that started inside the window, those whose record says succeeded. */
  readonly succeeded: number;
  /** Requests that finished inside the window, whenever they started: the throughput. */
  readonly completedInWindow: number;
  /** The HTTP requests of those: more than one when an operation sends several. */
  readonly httpRequestsCompletedInWindow: number;
  /** Requests that finished in each second of the window, in order. */
  readonly completedPerSecond: readonly number[];
  /** Requests running when the window closed; their latency and status are among the samples. */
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

const SECOND_MS = 1_000;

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
  const completedPerSecond = new Array<number>(Math.ceil(durationMs / SECOND_MS)).fill(0);
  let succeeded = 0;
  let completedInWindow = 0;
  let httpRequestsCompletedInWindow = 0;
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
      // The loop starts nothing after the window, so starting at or after its opening is inside.
      if (start >= windowStartMs) {
        samples.push(end - start);
        increment(byStatus, String(record.status));
        if (record.code !== undefined) {
          increment(byCode, record.code);
        }
        if (record.succeeded === true) {
          succeeded += 1;
        }
      }
      if (end >= windowStartMs && end <= windowEndMs) {
        completedInWindow += 1;
        httpRequestsCompletedInWindow += record.requests ?? 1;
        const second = Math.min(
          Math.floor((end - windowStartMs) / SECOND_MS),
          completedPerSecond.length - 1,
        );
        completedPerSecond[second] = (completedPerSecond[second] ?? 0) + 1;
      }
      if (end > windowEndMs) {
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
    succeeded,
    completedInWindow,
    httpRequestsCompletedInWindow,
    completedPerSecond,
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
