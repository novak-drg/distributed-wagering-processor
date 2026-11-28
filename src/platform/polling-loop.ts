import type { ApplicationLogger } from '../shared/application-logger.ts';
import { exponentialBackoffMs } from '../shared/backoff.ts';
import { safeErrorFields } from '../shared/error-fields.ts';

export type PassResult = 'BUSY' | 'IDLE';

export interface PollingLoopOptions {
  /** Worker name in the log lines. */
  readonly name: string;
  /** Pause after an IDLE pass; a BUSY pass is followed at once by the next one. */
  readonly idleDelayMs: number;
  /** Cap of the pause after n consecutive failed passes: min(exponentialBackoffMs(n), cap). */
  readonly maxFailureDelayMs: number;
}

/** Runs `pass` over and over until stop(). A pass that throws is logged and retried with backoff. */
export class PollingLoop {
  /** The running loop, until it has really ended (a pass left running by stop() included). */
  private running: Promise<void> | undefined;
  private stopping = false;
  /** Aborted by stop(), so the pass in progress can end between its steps. */
  private stopRequest = new AbortController();
  /** The stop in progress, shared by every caller of stop() until the loop ends. */
  private stopped: Promise<boolean> | undefined;
  /** Ends the current pause early. */
  private wake: (() => void) | undefined;

  constructor(
    private readonly pass: (stopRequested: AbortSignal) => Promise<PassResult>,
    private readonly options: PollingLoopOptions,
    private readonly logger: ApplicationLogger,
  ) {
    for (const value of [options.idleDelayMs, options.maxFailureDelayMs]) {
      if (!Number.isFinite(value) || value < 0) {
        throw new RangeError('polling delays must be finite and not negative');
      }
    }
  }

  /** Starts the loop; calling it while it runs does nothing. */
  start(): void {
    if (this.running !== undefined) {
      return;
    }
    this.stopping = false;
    this.stopRequest = new AbortController();
    this.running = this.loop().finally(() => {
      this.running = undefined;
      this.stopped = undefined;
    });
  }

  /**
   * Starts no new pass, cuts a pause short and aborts the signal the pass in progress was given.
   * Resolves true when that pass finished within timeoutMs, false when it was left running.
   */
  stop(timeoutMs: number): Promise<boolean> {
    if (this.stopped !== undefined) {
      return this.stopped;
    }
    const running = this.running;
    if (running === undefined) {
      return Promise.resolve(true);
    }
    this.stopping = true;
    this.stopRequest.abort();
    this.wake?.();
    this.stopped = this.waitForEnd(running, timeoutMs);
    return this.stopped;
  }

  private async loop(): Promise<void> {
    let failures = 0;
    while (!this.stopping) {
      let delayMs: number;
      try {
        const result = await this.pass(this.stopRequest.signal);
        failures = 0;
        delayMs = result === 'BUSY' ? 0 : this.options.idleDelayMs;
      } catch (error) {
        failures += 1;
        delayMs = Math.min(exponentialBackoffMs(failures), this.options.maxFailureDelayMs);
        this.logger.warn(
          {
            worker: this.options.name,
            consecutiveFailures: failures,
            retryInMs: delayMs,
            ...safeErrorFields(error),
          },
          'worker pass failed',
        );
      }
      if (!this.stopping) {
        await this.pause(delayMs);
      }
    }
  }

  /** Waits `ms`, or until stop(). A zero pause still yields, so I/O and timers get a turn. */
  private pause(ms: number): Promise<void> {
    if (ms === 0) {
      return new Promise((resolve) => setImmediate(resolve));
    }
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wake = done;
    });
  }

  private async waitForEnd(running: Promise<void>, timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    const finishedInTime = await Promise.race([running.then(() => true), timedOut]);
    clearTimeout(timer);
    this.logger.info({ worker: this.options.name, finishedInTime }, 'worker stopped');
    return finishedInTime;
  }
}
