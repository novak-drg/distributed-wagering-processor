import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.ts';
import { ConfigError, loadConfig } from './config/env.schema.ts';
import { createLogger } from './observability/logging/logger.ts';
import { NestLogger } from './observability/logging/nest-logger.ts';

async function bootstrap(): Promise<void> {
  const config = loadConfig(process.env);
  const logger = createLogger(config);

  const app = await NestFactory.create(AppModule.forRoot(config), {
    logger: new NestLogger(logger),
  });
  app.enableShutdownHooks();
  await app.listen(config.port, '0.0.0.0');
  logger.info({ port: config.port }, 'application listening');
}

bootstrap().catch((error: unknown) => {
  // ConfigError lists variable names only, so printing its message cannot leak a value.
  const message = error instanceof ConfigError ? error.message : String(error);
  console.error(message);
  process.exit(1);
});
