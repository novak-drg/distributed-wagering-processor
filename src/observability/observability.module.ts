import type { SQSClient } from '@aws-sdk/client-sqs';
import { MikroORM } from '@mikro-orm/postgresql';
import {
  Global,
  Inject,
  type MiddlewareConsumer,
  Module,
  type NestModule,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { APP_CONFIG } from '../config/config.module.ts';
import type { AppConfig } from '../config/env.schema.ts';
import { SQS_CLIENT } from '../messaging/sqs/sqs.module.ts';
import { PostgresChecker, SqsChecker } from './health/checkers.ts';
import { HealthController } from './health/health.controller.ts';
import {
  DEFAULT_HEALTH_CHECK_TIMEOUT_MS,
  HEALTH_CHECK_TIMEOUT_MS,
  HealthService,
  POSTGRES_CHECKER,
  SQS_CHECKER,
} from './health/health.service.ts';
import { HttpLoggingMiddleware } from './logging/http-logging.middleware.ts';
import { type AppLogger, createLogger, drainLogs, LOGGER } from './logging/logger.ts';
import { HttpTracingMiddleware } from './tracing/http-tracing.middleware.ts';
import { stopTracing } from './tracing/tracing.ts';

@Global()
@Module({
  controllers: [HealthController],
  providers: [
    {
      provide: LOGGER,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => createLogger(config),
    },
    {
      provide: POSTGRES_CHECKER,
      inject: [MikroORM],
      useFactory: (orm: MikroORM) => new PostgresChecker(orm),
    },
    {
      provide: SQS_CHECKER,
      inject: [SQS_CLIENT, APP_CONFIG],
      // Without the DLQ the consumer cannot dead-letter, without the events queue nothing publishes.
      useFactory: (client: SQSClient, config: AppConfig) =>
        new SqsChecker(client, [
          config.sqs.wagerQueueName,
          config.sqs.wagerDlqName,
          config.sqs.eventsQueueName,
        ]),
    },
    { provide: HEALTH_CHECK_TIMEOUT_MS, useValue: DEFAULT_HEALTH_CHECK_TIMEOUT_MS },
    HealthService,
    HttpLoggingMiddleware,
  ],
  exports: [LOGGER],
})
export class ObservabilityModule implements NestModule, OnApplicationShutdown {
  constructor(
    @Inject(LOGGER) private readonly logger: AppLogger,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  configure(consumer: MiddlewareConsumer): void {
    // In this order: the logging middleware and the handler run inside the request's span.
    const middleware = this.config.tracing.enabled
      ? [HttpTracingMiddleware, HttpLoggingMiddleware]
      : [HttpLoggingMiddleware];
    consumer.apply(...middleware).forRoutes('*');
  }

  async onApplicationShutdown(signal?: string): Promise<void> {
    // At most STOP_TRACING_TIMEOUT_MS (2 s), whatever the collector does; a no-op without tracing.
    await stopTracing(this.logger);
    this.logger.info({ signal }, 'shutdown hook executed');
    // The last line of the shutdown, and process.exit follows the hooks: it waits until this line,
    // still in flight, is written (at most DRAIN_LOGS_TIMEOUT_MS).
    await drainLogs();
  }
}
