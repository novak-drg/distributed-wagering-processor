import { describe, expect, it } from 'bun:test';
import type { ApplicationLogger, LogFields } from '../shared/application-logger.ts';
import { type PassResult, PollingLoop, type PollingLoopOptions } from './polling-loop.ts';

const SECRET = 'secret-value-8080';

interface Line {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly fields: LogFields;
  readonly message: string;
}

class CapturingLogger implements ApplicationLogger {
  readonly lines: Line[] = [];
  /** Called after every line is kept. */
  onLine: () => void = () => {};

  debug(fields: LogFields, message: string): void {
    this.keep({ level: 'debug', fields, message });
  }

  info(fields: LogFields, message: string): void {
    this.keep({ level: 'info', fields, message });
  }

  warn(fields: LogFields, message: string): void {
    this.keep({ level: 'warn', fields, message });
  }

  error(fields: LogFields, message: string): void {
    this.keep({ level: 'error', fields, message });
  }

  withMessage(message: string): LogFields[] {
    return this.lines.filter((line) => line.message === message).map((line) => line.fields);
  }

  private keep(line: Line): void {
    this.lines.push(line);
    this.onLine();
  }
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** Lets pending immediates and promise jobs run, `turns` times. */
async function turns(count: number): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function options(overrides: Partial<PollingLoopOptions> = {}): PollingLoopOptions {
  return { name: 'test-worker', idleDelayMs: 60_000, maxFailureDelayMs: 60_000, ...overrides };
}

/** A pass that runs `steps` in order (a result, or an error to throw), then IDLE forever. */
function scripted(steps: readonly (PassResult | Error)[]) {
  const calledAt: number[] = [];
  const reached = new Map<number, Deferred<void>>();
  const pass = async (): Promise<PassResult> => {
    calledAt.push(performance.now());
    reached.get(calledAt.length)?.resolve();
    const step = steps[calledAt.length - 1] ?? 'IDLE';
    if (step instanceof Error) {
      throw step;
    }
    return step;
  };
  /** Resolves once the pass was called `count` times. */
  const calls = (count: number): Promise<void> => {
    if (calledAt.length >= count) {
      return Promise.resolve();
    }
    const waiting = reached.get(count) ?? deferred();
    reached.set(count, waiting);
    return waiting.promise;
  };
  return { pass, calledAt, calls };
}

describe('PollingLoop', () => {
  it('runs the next pass at once after BUSY and pauses after IDLE', async () => {
    const logger = new CapturingLogger();
    const script = scripted(['BUSY', 'BUSY', 'BUSY', 'IDLE']);
    const loop = new PollingLoop(script.pass, options(), logger);

    loop.start();
    await script.calls(4);
    const startedAt = performance.now();
    const finished = await loop.stop(5_000);

    // Had a BUSY pass paused, the fourth pass would have waited a minute.
    expect(script.calledAt).toHaveLength(4);
    expect(finished).toBe(true);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });

  it('waits idleDelayMs between IDLE passes', async () => {
    const script = scripted([]);
    const loop = new PollingLoop(script.pass, options({ idleDelayMs: 40 }), new CapturingLogger());

    loop.start();
    await script.calls(3);
    await loop.stop(5_000);

    const [first, second, third] = script.calledAt;
    expect((second ?? 0) - (first ?? 0)).toBeGreaterThanOrEqual(35);
    expect((third ?? 0) - (second ?? 0)).toBeGreaterThanOrEqual(35);
  });

  it('logs a failed pass with safe fields only and waits 1 s before the next one', async () => {
    const logger = new CapturingLogger();
    const failed = deferred();
    logger.onLine = () => {
      if (logger.withMessage('worker pass failed').length > 0) {
        failed.resolve();
      }
    };
    const error = Object.assign(new Error(`connect failed ${SECRET}`), { code: 'ECONNREFUSED' });
    const script = scripted([error]);
    const loop = new PollingLoop(script.pass, options(), logger);

    loop.start();
    await failed.promise;
    const startedAt = performance.now();
    expect(await loop.stop(5_000)).toBe(true);

    // stop() cut the 1 s pause short: no second pass.
    expect(performance.now() - startedAt).toBeLessThan(500);
    expect(script.calledAt).toHaveLength(1);
    const [line] = logger.withMessage('worker pass failed');
    expect(line).toMatchObject({
      worker: 'test-worker',
      consecutiveFailures: 1,
      retryInMs: 1_000,
      errorName: 'Error',
      code: 'ECONNREFUSED',
    });
    expect(logger.lines.find((entry) => entry.message === 'worker pass failed')?.level).toBe(
      'warn',
    );
    expect(JSON.stringify(logger.lines)).not.toContain(SECRET);
  });

  it('caps the failure pause and counts failures again after a pass that succeeds', async () => {
    const logger = new CapturingLogger();
    const boom = new Error(SECRET);
    const script = scripted([boom, boom, boom, 'IDLE', boom]);
    const loop = new PollingLoop(
      script.pass,
      options({ idleDelayMs: 1, maxFailureDelayMs: 1 }),
      logger,
    );

    loop.start();
    await script.calls(6);
    await loop.stop(5_000);

    const failures = logger.withMessage('worker pass failed');
    expect(failures.map((fields) => fields.consecutiveFailures)).toEqual([1, 2, 3, 1]);
    expect(failures.map((fields) => fields.retryInMs)).toEqual([1, 1, 1, 1]);
  });

  it('lets the pass in progress finish and starts no new one', async () => {
    const logger = new CapturingLogger();
    const release = deferred<PassResult>();
    let calls = 0;
    const loop = new PollingLoop(
      () => {
        calls += 1;
        return release.promise;
      },
      options({ idleDelayMs: 0 }),
      logger,
    );

    loop.start();
    const stopping = loop.stop(5_000);
    release.resolve('BUSY');

    expect(await stopping).toBe(true);
    expect(calls).toBe(1);
    expect(logger.withMessage('worker stopped')).toEqual([
      { worker: 'test-worker', finishedInTime: true },
    ]);
  });

  it('aborts the signal the pass in progress was given, and gives the next run of the loop a new one', async () => {
    const release = deferred<PassResult>();
    const signals: AbortSignal[] = [];
    const loop = new PollingLoop(
      (stopRequested) => {
        signals.push(stopRequested);
        return signals.length === 1 ? release.promise : Promise.resolve('IDLE');
      },
      options({ idleDelayMs: 0 }),
      new CapturingLogger(),
    );

    loop.start();
    await turns(1);
    expect(signals[0]?.aborted).toBe(false);
    const stopping = loop.stop(5_000);
    expect(signals[0]?.aborted).toBe(true);
    release.resolve('IDLE');
    expect(await stopping).toBe(true);

    loop.start();
    for (let attempt = 0; attempt < 100 && signals.length === 1; attempt += 1) {
      await turns(1);
    }
    expect(signals[1]?.aborted).toBe(false);
    expect(await loop.stop(5_000)).toBe(true);
  });

  it('answers false when the pass outlives the timeout, and can start again once it ended', async () => {
    const logger = new CapturingLogger();
    const release = deferred<PassResult>();
    let calls = 0;
    const loop = new PollingLoop(
      () => {
        calls += 1;
        return calls === 1 ? release.promise : Promise.resolve('IDLE');
      },
      options(),
      logger,
    );

    loop.start();
    expect(await loop.stop(20)).toBe(false);
    expect(logger.withMessage('worker stopped')).toEqual([
      { worker: 'test-worker', finishedInTime: false },
    ]);

    // The pass left running still counts as running: start() does nothing until it ends.
    loop.start();
    expect(calls).toBe(1);

    release.resolve('BUSY');
    for (let attempt = 0; attempt < 100 && calls === 1; attempt += 1) {
      await turns(1);
      loop.start();
    }
    expect(calls).toBe(2);
    expect(await loop.stop(5_000)).toBe(true);
  });

  it('runs one loop however often start() is called', async () => {
    const release = deferred<PassResult>();
    let calls = 0;
    const loop = new PollingLoop(
      () => {
        calls += 1;
        return release.promise;
      },
      options(),
      new CapturingLogger(),
    );

    loop.start();
    loop.start();
    loop.start();

    expect(calls).toBe(1);
    release.resolve('IDLE');
    expect(await loop.stop(5_000)).toBe(true);
  });

  it('shares one stop between callers and logs it once', async () => {
    const logger = new CapturingLogger();
    const script = scripted([]);
    const loop = new PollingLoop(script.pass, options(), logger);

    loop.start();
    await script.calls(1);
    const first = loop.stop(5_000);
    const second = loop.stop(5_000);

    expect(second).toBe(first);
    expect(await first).toBe(true);
    expect(logger.withMessage('worker stopped')).toHaveLength(1);
  });

  it('does nothing when stopped without having started', async () => {
    const logger = new CapturingLogger();
    const loop = new PollingLoop(async () => 'IDLE', options(), logger);

    expect(await loop.stop(5_000)).toBe(true);
    expect(logger.lines).toEqual([]);
  });

  it.each([
    ['a negative idle delay', { idleDelayMs: -1 }],
    ['an infinite failure cap', { maxFailureDelayMs: Number.POSITIVE_INFINITY }],
    ['a NaN idle delay', { idleDelayMs: Number.NaN }],
  ])('refuses %s', (_label, overrides) => {
    expect(
      () => new PollingLoop(async () => 'IDLE', options(overrides), new CapturingLogger()),
    ).toThrow(RangeError);
  });
});
