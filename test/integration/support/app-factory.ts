import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../../src/app.module.ts';
import type { AppConfig } from '../../../src/config/env.schema.ts';
import {
  DEFAULT_TRANSACTION_RUNNER_OPTIONS,
  TRANSACTION_RUNNER_OPTIONS,
  type TransactionRunnerOptions,
} from '../../../src/database/mikro-orm-transaction-runner.ts';
import { AUTHENTICATOR, type Authenticator } from '../../../src/http/auth/authenticator.ts';
import { createLogger, LOGGER } from '../../../src/observability/logging/logger.ts';
import { GAUGE_READ_TIMEOUT_MS } from '../../../src/observability/metrics/gauges.ts';
import { PrometheusMetrics } from '../../../src/platform/prometheus-metrics.ts';
import {
  WALLET_ADMISSION_OPTIONS,
  walletSlotsFor,
} from '../../../src/wagering/application/wallet-admission.ts';
import {
  DEFAULT_WORKERS_OPTIONS,
  WORKERS_OPTIONS,
  type WorkersOptions,
} from '../../../src/workers/workers.options.ts';
import { noteLogProducer, recordLogLine } from './log-hygiene.ts';

/** One log line as the application wrote it: a JSON object. */
export type LogRecord = Readonly<Record<string, unknown>>;

/**
 * A pino destination that keeps every line in memory, in order, as written and parsed. Each line
 * is also recorded for the log sweep of the run.
 */
export class LogCapture {
  readonly raw: string[] = [];

  write(chunk: string): void {
    for (const line of chunk.split('\n')) {
      if (line !== '') {
        this.raw.push(line);
        recordLogLine('app', line);
      }
    }
  }

  get records(): LogRecord[] {
    return this.raw.map((line) => JSON.parse(line) as LogRecord);
  }

  /** The records with this `msg`. */
  withMessage(message: string): LogRecord[] {
    return this.records.filter((record) => record.msg === message);
  }
}

/** The default worker options with every worker disabled: what startApp uses without `workers`. */
export const DISABLED_WORKERS_OPTIONS: WorkersOptions = {
  ...DEFAULT_WORKERS_OPTIONS,
  consumer: { ...DEFAULT_WORKERS_OPTIONS.consumer, enabled: false },
  outboxPublisher: { ...DEFAULT_WORKERS_OPTIONS.outboxPublisher, enabled: false },
  pendingReferences: { ...DEFAULT_WORKERS_OPTIONS.pendingReferences, enabled: false },
};

/** Changes to DISABLED_WORKERS_OPTIONS, role by role. */
export interface WorkersOverrides {
  readonly consumer?: Partial<WorkersOptions['consumer']>;
  readonly outboxPublisher?: Partial<WorkersOptions['outboxPublisher']>;
  readonly pendingReferences?: Partial<WorkersOptions['pendingReferences']>;
  readonly stopTimeoutMs?: number;
  readonly maxFailureDelayMs?: number;
}

/**
 * Worker options for startApp: every worker disabled except what `overrides` changes, as in
 * `workersOptions({ consumer: { enabled: true, drainTimeoutMs: 300 } })`.
 */
export function workersOptions(overrides: WorkersOverrides = {}): WorkersOptions {
  const base = DISABLED_WORKERS_OPTIONS;
  return {
    consumer: { ...base.consumer, ...overrides.consumer },
    outboxPublisher: { ...base.outboxPublisher, ...overrides.outboxPublisher },
    pendingReferences: { ...base.pendingReferences, ...overrides.pendingReferences },
    stopTimeoutMs: overrides.stopTimeoutMs ?? base.stopTimeoutMs,
    maxFailureDelayMs: overrides.maxFailureDelayMs ?? base.maxFailureDelayMs,
  };
}

export interface StartAppOptions {
  /**
   * Replaces LOGGER with a logger at level debug that writes every line here. Without it startApp
   * writes them, at debug too, to a LogCapture of its own, so every line still reaches the sweep.
   */
  readonly logs?: LogCapture;
  /** Replaces the runner's transaction timeouts. */
  readonly transactionRunnerOptions?: TransactionRunnerOptions;
  /** Replaces the anonymous authenticator. */
  readonly authenticator?: Authenticator;
  /**
   * Replaces WORKERS_OPTIONS. Without it every worker is disabled, so a test never reads or writes
   * the project's queues by accident.
   */
  readonly workers?: WorkersOptions;
  /** Replaces GAUGE_READ_TIMEOUT_MS, the time each gauge source gets per scrape. */
  readonly gaugeReadTimeoutMs?: number;
  /** Runs of one wallet that may hold a connection at once; the application's number by default. */
  readonly walletSlots?: number;
  /**
   * How long a run waits in its wallet's line for a slot before it fails as LOCK_TIMEOUT; the
   * application's deadline by default, the runner's default lock timeout (5 s).
   */
  readonly walletWaitTimeoutMs?: number;
}

export interface RunningApp {
  readonly baseUrl: string;
  /** The instance behind METRICS: what the application recorded so far. */
  readonly metrics: PrometheusMetrics;
  close(): Promise<void>;
}

/** Boots the real application in-process on an ephemeral port. */
export async function startApp(
  config: AppConfig,
  options: StartAppOptions = {},
): Promise<RunningApp> {
  noteLogProducer();
  const logs = options.logs ?? new LogCapture();
  let builder = Test.createTestingModule({ imports: [AppModule.forRoot(config)] })
    .overrideProvider(LOGGER)
    .useValue(
      createLogger(
        { logLevel: 'debug', serviceName: config.serviceName, tracing: config.tracing },
        logs,
      ),
    );
  if (options.transactionRunnerOptions !== undefined) {
    builder = builder
      .overrideProvider(TRANSACTION_RUNNER_OPTIONS)
      .useValue(options.transactionRunnerOptions);
  }
  if (options.authenticator !== undefined) {
    builder = builder.overrideProvider(AUTHENTICATOR).useValue(options.authenticator);
  }
  if (options.gaugeReadTimeoutMs !== undefined) {
    builder = builder.overrideProvider(GAUGE_READ_TIMEOUT_MS).useValue(options.gaugeReadTimeoutMs);
  }
  if (options.walletSlots !== undefined || options.walletWaitTimeoutMs !== undefined) {
    // What is not given keeps the application's own value (wagering.module.ts).
    builder = builder.overrideProvider(WALLET_ADMISSION_OPTIONS).useValue({
      slotsPerWallet: options.walletSlots ?? walletSlotsFor(config.databasePool.maxConnections),
      waitTimeoutMs:
        options.walletWaitTimeoutMs ?? DEFAULT_TRANSACTION_RUNNER_OPTIONS.lockTimeoutMs,
    });
  }
  // Always overridden: the application's own default starts every worker.
  builder = builder
    .overrideProvider(WORKERS_OPTIONS)
    .useValue(options.workers ?? DISABLED_WORKERS_OPTIONS);
  const moduleRef = await builder.compile();
  const app: INestApplication = moduleRef.createNestApplication({ logger: false });
  app.enableShutdownHooks();
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    metrics: app.get(PrometheusMetrics),
    close: () => app.close(),
  };
}

/** Returns a TCP port with nothing listening on it. */
export async function findClosedPort(): Promise<number> {
  const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const { port } = listener;
  listener.stop(true);
  return port;
}
