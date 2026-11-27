import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../../src/app.module.ts';
import type { AppConfig } from '../../../src/config/env.schema.ts';
import {
  TRANSACTION_RUNNER_OPTIONS,
  type TransactionRunnerOptions,
} from '../../../src/database/mikro-orm-transaction-runner.ts';
import { AUTHENTICATOR, type Authenticator } from '../../../src/http/auth/authenticator.ts';
import { createLogger, LOGGER } from '../../../src/observability/logging/logger.ts';
import { InMemoryMetrics } from '../../../src/platform/in-memory-metrics.ts';

/** One log line as the application wrote it: a JSON object. */
export type LogRecord = Readonly<Record<string, unknown>>;

/** A pino destination that keeps every line in memory, in order, as written and parsed. */
export class LogCapture {
  readonly raw: string[] = [];

  write(chunk: string): void {
    for (const line of chunk.split('\n')) {
      if (line !== '') {
        this.raw.push(line);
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

export interface StartAppOptions {
  /** Replaces LOGGER with a logger at level debug that writes every line here. */
  readonly logs?: LogCapture;
  /** Replaces the runner's transaction timeouts. */
  readonly transactionRunnerOptions?: TransactionRunnerOptions;
  /** Replaces the anonymous authenticator. */
  readonly authenticator?: Authenticator;
}

export interface RunningApp {
  readonly baseUrl: string;
  /** The instance behind METRICS: what the application recorded so far. */
  readonly metrics: InMemoryMetrics;
  close(): Promise<void>;
}

/** Boots the real application in-process on an ephemeral port. */
export async function startApp(
  config: AppConfig,
  options: StartAppOptions = {},
): Promise<RunningApp> {
  let builder = Test.createTestingModule({ imports: [AppModule.forRoot(config)] });
  if (options.logs !== undefined) {
    builder = builder
      .overrideProvider(LOGGER)
      .useValue(createLogger({ logLevel: 'debug', serviceName: config.serviceName }, options.logs));
  }
  if (options.transactionRunnerOptions !== undefined) {
    builder = builder
      .overrideProvider(TRANSACTION_RUNNER_OPTIONS)
      .useValue(options.transactionRunnerOptions);
  }
  if (options.authenticator !== undefined) {
    builder = builder.overrideProvider(AUTHENTICATOR).useValue(options.authenticator);
  }
  const moduleRef = await builder.compile();
  const app: INestApplication = moduleRef.createNestApplication({ logger: false });
  app.enableShutdownHooks();
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    metrics: app.get(InMemoryMetrics),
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
