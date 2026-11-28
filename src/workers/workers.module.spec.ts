import { describe, expect, it } from 'bun:test';
import type { OutboxPublishReport } from '../messaging/application/outbox-publisher.ts';
import type { ApplicationLogger, LogFields } from '../shared/application-logger.ts';
import type { RetryPendingReferencesReport } from '../wagering/application/retry-pending-references.contract.ts';
import {
  type BackgroundWorker,
  outboxPublisherPass,
  pendingReferencesPass,
  WorkersModule,
} from './workers.module.ts';
import { DEFAULT_WORKERS_OPTIONS, type WorkersOptions } from './workers.options.ts';

/** Everything that happened, in order: worker calls and log lines. */
type Events = string[];

interface FakeWorker {
  readonly worker: BackgroundWorker;
  /** Ends the stop in progress. */
  finish(): void;
}

function fakeWorker(name: string, events: Events): FakeWorker {
  let finish: () => void = () => {};
  const stopped = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return {
    worker: {
      start: () => {
        events.push(`${name} start`);
      },
      stop: () => {
        events.push(`${name} stop`);
        return stopped;
      },
    },
    finish: () => finish(),
  };
}

function fakeLogger(events: Events) {
  const lines: { fields: LogFields; message: string }[] = [];
  const keep = (fields: LogFields, message: string): void => {
    events.push(`log ${message}`);
    lines.push({ fields, message });
  };
  const logger: ApplicationLogger = { debug: keep, info: keep, warn: keep, error: keep };
  return { logger, lines };
}

function build(options: WorkersOptions = DEFAULT_WORKERS_OPTIONS) {
  const events: Events = [];
  const consumer = fakeWorker('consumer', events);
  const publisher = fakeWorker('publisher', events);
  const references = fakeWorker('references', events);
  const { logger, lines } = fakeLogger(events);
  const module = new WorkersModule(
    consumer.worker,
    publisher.worker,
    references.worker,
    options,
    logger,
  );
  return { module, events, lines, workers: [consumer, publisher, references] };
}

/** Runs every pending promise callback: anything that can settle without I/O has settled after. */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('WorkersModule', () => {
  it('starts every enabled worker and says which ones', () => {
    const { module, events, lines } = build();

    module.onApplicationBootstrap();

    expect(events).toEqual([
      'consumer start',
      'publisher start',
      'references start',
      'log workers started',
    ]);
    expect(lines.at(-1)?.fields).toEqual({
      consumer: true,
      outboxPublisher: true,
      pendingReferences: true,
    });
  });

  it('leaves a disabled worker alone', () => {
    const { module, events, lines } = build({
      ...DEFAULT_WORKERS_OPTIONS,
      consumer: { ...DEFAULT_WORKERS_OPTIONS.consumer, enabled: false },
      pendingReferences: { ...DEFAULT_WORKERS_OPTIONS.pendingReferences, enabled: false },
    });

    module.onApplicationBootstrap();

    expect(events).toEqual(['publisher start', 'log workers started']);
    expect(lines.at(-1)?.fields).toEqual({
      consumer: false,
      outboxPublisher: true,
      pendingReferences: false,
    });
  });

  it('stops the three at the same time and says so before and after', async () => {
    const { module, events, lines, workers } = build();

    const stopping = module.beforeApplicationShutdown('SIGTERM');

    // Every stop is asked for before any of them finished.
    expect(events).toEqual([
      'log workers stopping',
      'consumer stop',
      'publisher stop',
      'references stop',
    ]);
    expect(lines[0]?.fields).toEqual({ signal: 'SIGTERM' });

    workers[0]?.finish();
    workers[2]?.finish();
    await flush();
    expect(events).not.toContain('log workers stopped');

    workers[1]?.finish();
    await stopping;
    expect(events.at(-1)).toBe('log workers stopped');
    expect(lines.at(-1)?.fields).toEqual({ signal: 'SIGTERM' });
  });

  it('stops workers that never started, as on a close without a signal', async () => {
    const { module, events, workers } = build();
    for (const worker of workers) {
      worker.finish();
    }

    await module.beforeApplicationShutdown();

    expect(events).toEqual([
      'log workers stopping',
      'consumer stop',
      'publisher stop',
      'references stop',
      'log workers stopped',
    ]);
  });
});

describe('worker passes', () => {
  const publishing = (claimed: number) => ({
    publishDue: async (): Promise<OutboxPublishReport> => ({
      claimed,
      published: claimed,
      failed: 0,
    }),
  });
  const examining = (examined: number) => ({
    runOnce: async (): Promise<RetryPendingReferencesReport> => ({
      examined,
      processed: 0,
      rejected: 0,
      rescheduled: examined,
      failed: 0,
      skipped: 0,
    }),
  });

  it('runs the publisher again at once only after a full batch', async () => {
    expect(await outboxPublisherPass(publishing(10), 10)()).toBe('BUSY');
    expect(await outboxPublisherPass(publishing(9), 10)()).toBe('IDLE');
    expect(await outboxPublisherPass(publishing(0), 10)()).toBe('IDLE');
  });

  it('runs the reference worker again at once only after a full batch', async () => {
    expect(await pendingReferencesPass(examining(20), 20)()).toBe('BUSY');
    expect(await pendingReferencesPass(examining(19), 20)()).toBe('IDLE');
    expect(await pendingReferencesPass(examining(0), 20)()).toBe('IDLE');
  });

  it('hands the stop request of the loop to the reference worker', async () => {
    const received: (AbortSignal | undefined)[] = [];
    const worker = {
      runOnce: async (stopRequested?: AbortSignal): Promise<RetryPendingReferencesReport> => {
        received.push(stopRequested);
        return { examined: 0, processed: 0, rejected: 0, rescheduled: 0, failed: 0, skipped: 0 };
      },
    };
    const stop = new AbortController();

    await pendingReferencesPass(worker, 20)(stop.signal);

    expect(received).toEqual([stop.signal]);
  });
});
