import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.ts';
import { loadConfig } from './config/env.schema.ts';
import { DrainingExpressAdapter } from './http/draining-express-adapter.ts';
import {
  ESCAPED_ERROR_MESSAGE,
  installEscapedErrorHandlers,
} from './observability/logging/escaped-error.ts';
import { type AppLogger, createLogger, flushLogs } from './observability/logging/logger.ts';
import { NestLogger } from './observability/logging/nest-logger.ts';
import { logStartupFailure } from './observability/logging/startup-failure.ts';
import { startTracing } from './observability/tracing/tracing.ts';

// Log lines are written asynchronously. Every end goes through process.exit (after the shutdown
// hooks, after a failed hook, after a failed start), and what is still queued is written,
// synchronously, as it exits; the last shutdown hook first waits for the write in flight.
process.once('exit', flushLogs);

let logger: AppLogger | undefined;

// An error nothing caught leaves through the safe fields, not in the runtime's own format, which
// may carry the text of a driver error. Before the logger exists (no valid configuration yet) the
// line is the one of a failed start.
installEscapedErrorHandlers(
  process,
  (error, fields) =>
    logger === undefined ? logStartupFailure(error) : logger.fatal(fields, ESCAPED_ERROR_MESSAGE),
  (code) => process.exit(code),
);

async function bootstrap(): Promise<void> {
  const config = loadConfig(process.env);
  logger = createLogger(config);
  await startTracing(config, logger);

  // Its close lets the requests in progress answer and ends the keep-alive connections that
  // clients keep reusing, which would otherwise hold the shutdown until the SIGKILL.
  const httpAdapter = new DrainingExpressAdapter(logger);
  const app = await NestFactory.create(AppModule.forRoot(config), httpAdapter, {
    logger: new NestLogger(logger),
    // A provider that fails to build rejects here instead of ending the process, so the failure
    // gets its fatal line below.
    abortOnError: false,
  });
  // After the shutdown hooks, exit 0 at once (1 if a hook failed): an export still pending (a
  // collector that drops packets) must not hold the process. flushLogs runs on the way out.
  app.enableShutdownHooks([], { useProcessExit: true });
  await app.listen(config.port, '0.0.0.0');
  logger.info({ port: config.port }, 'application listening');
}

bootstrap().catch((error: unknown) => {
  // One JSON line on stderr, written before the exit: names and codes only, never a value.
  logStartupFailure(error);
  process.exit(1);
});
