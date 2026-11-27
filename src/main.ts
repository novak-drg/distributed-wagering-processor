import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.ts';
import { loadConfig } from './config/env.schema.ts';
import { createLogger } from './observability/logging/logger.ts';
import { NestLogger } from './observability/logging/nest-logger.ts';
import { logStartupFailure } from './observability/logging/startup-failure.ts';
import { startTracing } from './observability/tracing/tracing.ts';

async function bootstrap(): Promise<void> {
  const config = loadConfig(process.env);
  const logger = createLogger(config);
  await startTracing(config, logger);

  const app = await NestFactory.create(AppModule.forRoot(config), {
    logger: new NestLogger(logger),
    // A provider that fails to build rejects here instead of ending the process, so the failure
    // gets its fatal line below.
    abortOnError: false,
  });
  app.enableShutdownHooks();
  await app.listen(config.port, '0.0.0.0');
  logger.info({ port: config.port }, 'application listening');
}

bootstrap().catch((error: unknown) => {
  // One JSON line on stderr, written before the exit: names and codes only, never a value.
  logStartupFailure(error);
  process.exit(1);
});
