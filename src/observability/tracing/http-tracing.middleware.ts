import type { ServerResponse } from 'node:http';
import { Injectable, type NestMiddleware } from '@nestjs/common';
import {
  context,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  type Tracer,
  trace,
} from '@opentelemetry/api';
import type { HttpRequest } from '../logging/http-logging.middleware.ts';

/**
 * Looked up on every use: a tracer kept from before a registration stays tied to the provider of
 * that time, so after a test unregisters and registers again its spans would go nowhere.
 */
const tracer = (): Tracer => trace.getTracer('wagering.http');

/** Any other method a client sends is recorded as _OTHER, so span names stay a short list. */
const KNOWN_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
  'CONNECT',
  'TRACE',
]);

/** Polled paths, never traced: the health checks and the metrics scrape. */
export function isUntracedPath(path: string): boolean {
  return path.startsWith('/health') || path === '/metrics' || path.startsWith('/metrics/');
}

/** Express sets `route` once a route matched; its `path` is the route template, without ids. */
type RoutedRequest = HttpRequest & { route?: { path?: unknown } };

// A template that is a wildcard alone (`/{*all}`, `/*path`, `*`, `(.*)`) is the mount of a
// middleware for every path, such as MikroORM's request context: Express leaves it in `route`
// when no route of the application matched.
const CATCH_ALL = /^\/?(?:\*\w*|\{\*\w*\}|\(\.\*\))$/;

/** The route template the request matched, if a route of the application did. */
export function matchedRoute(req: RoutedRequest): string | undefined {
  const path = req.route?.path;
  return typeof path === 'string' && !CATCH_ALL.test(path) ? path : undefined;
}

/**
 * One SERVER span per request, continuing the caller's W3C traceparent. Named after the route
 * template on finish; the path itself (which carries ids) is not recorded.
 *
 * The response is bound to the span's context, so the listeners added to it later (the
 * "request completed" line of the logging middleware) run inside the trace, although 'finish'
 * may fire outside the request's async context.
 */
@Injectable()
export class HttpTracingMiddleware implements NestMiddleware {
  use(req: RoutedRequest, res: ServerResponse, next: () => void): void {
    const path = (req.originalUrl ?? req.url ?? '').split('?')[0] ?? '';
    if (isUntracedPath(path)) {
      next();
      return;
    }
    const method =
      req.method !== undefined && KNOWN_METHODS.has(req.method) ? req.method : '_OTHER';
    const parent = propagation.extract(ROOT_CONTEXT, req.headers);
    const span = tracer().startSpan(
      method,
      { kind: SpanKind.SERVER, attributes: { 'http.request.method': method } },
      parent,
    );
    const active = trace.setSpan(parent, span);
    let ended = false;
    const end = (): void => {
      if (ended) {
        return;
      }
      ended = true;
      const route = matchedRoute(req);
      if (route !== undefined) {
        span.setAttribute('http.route', route);
        span.updateName(`${method} ${route}`);
      }
      if (res.writableFinished) {
        span.setAttribute('http.response.status_code', res.statusCode);
        // 4xx is a correct answer to a wrong request; only a server failure is an error.
        if (res.statusCode >= 500) {
          span.setStatus({ code: SpanStatusCode.ERROR });
        }
      } else {
        span.setAttribute('error.type', 'aborted');
        span.setStatus({ code: SpanStatusCode.ERROR });
      }
      span.end();
    };
    context.bind(active, res);
    res.once('finish', end);
    res.once('close', end);
    context.with(active, next);
  }
}
