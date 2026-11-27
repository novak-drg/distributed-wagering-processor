import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Inject, Injectable, type NestMiddleware } from '@nestjs/common';
import { type AppLogger, LOGGER } from './logger.ts';
import { runWithCorrelationId } from './request-context.ts';

// Express sets originalUrl; typing it here avoids a types dependency just for the request shape.
export type HttpRequest = IncomingMessage & { originalUrl?: string };

export const CORRELATION_ID_HEADER = 'x-correlation-id';

// Bounded, printable subset: the id is echoed in a response header and written to every log line.
const VALID_CORRELATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export function resolveCorrelationId(header: string | string[] | undefined): string {
  if (typeof header === 'string' && VALID_CORRELATION_ID.test(header)) {
    return header;
  }
  return randomUUID();
}

/** The scrape path as the router serves it: with or without a trailing slash and a query string. */
const METRICS_PATH = /^\/metrics\/?(?:\?|$)/;

/**
 * Level of the "request completed" line: debug for what is polled every few seconds (health checks
 * and the metrics scrape), info for everything else.
 */
export function requestLogLevel(path: string): 'debug' | 'info' {
  return path.startsWith('/health') || METRICS_PATH.test(path) ? 'debug' : 'info';
}

@Injectable()
export class HttpLoggingMiddleware implements NestMiddleware {
  constructor(@Inject(LOGGER) private readonly logger: AppLogger) {}

  use(req: HttpRequest, res: ServerResponse, next: () => void): void {
    const correlationId = resolveCorrelationId(req.headers[CORRELATION_ID_HEADER]);
    const startedAt = process.hrtime.bigint();
    res.setHeader(CORRELATION_ID_HEADER, correlationId);

    res.on('finish', () => {
      const durationMs = Math.round(Number(process.hrtime.bigint() - startedAt) / 1e4) / 100;
      // Path only: the query string may carry sensitive values.
      const path = (req.originalUrl ?? req.url ?? '').split('?')[0] ?? '';
      const level = requestLogLevel(path);
      // The 'finish' event may fire outside the request's async context, so re-enter it explicitly.
      runWithCorrelationId(correlationId, () => {
        this.logger[level](
          { method: req.method, path, statusCode: res.statusCode, durationMs },
          'request completed',
        );
      });
    });

    runWithCorrelationId(correlationId, next);
  }
}
