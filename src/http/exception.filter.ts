import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  Inject,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { z } from 'zod';
import {
  CORRELATION_ID_HEADER,
  requestLogLevel,
  resolveCorrelationId,
} from '../observability/logging/http-logging.middleware.ts';
import { type AppLogger, LOGGER } from '../observability/logging/logger.ts';
import {
  getCorrelationId,
  runWithCorrelationId,
} from '../observability/logging/request-context.ts';
import { safeErrorFields } from '../shared/error-fields.ts';
import {
  InvalidCommandError,
  TransientFailureError,
  type TransientFailureReason,
} from '../shared/errors.ts';
import { METRICS, type Metrics } from '../shared/metrics.ts';
import { ProviderAccessDeniedError, UnauthenticatedError } from './auth/auth-errors.ts';
import { errorResult } from './error-body.ts';
import {
  IdempotencyKeyRequiredError,
  InvalidCursorError,
  ReadinessUnavailableException,
  RequestValidationError,
} from './http-errors.ts';
import type { HttpResult } from './http-result.ts';
import { zodErrorDetails } from './validation.ts';

/** The line logged about a 5xx answer. */
export interface ErrorLog {
  /** warn for a transient failure, which a retry overcomes; error for anything else. */
  level: 'warn' | 'error';
  /** Safe fields only, never the error message, detail or the request body. */
  fields: Record<string, unknown>;
}

/** How one thrown value is answered, and what is logged about it (5xx only). */
export interface ErrorResponse {
  result: HttpResult;
  /** Present for 5xx. */
  log?: ErrorLog;
  /** Present for a transient failure: the label of transient_failures_total. */
  transientReason?: TransientFailureReason;
}

// Keys of the body NestJS builds for its own exceptions, as in
// { statusCode: 404, message: 'Cannot GET /x', error: 'Not Found' }.
const FRAMEWORK_BODY_KEYS = new Set(['statusCode', 'message', 'error']);

function isFrameworkBody(body: unknown, status: number): boolean {
  if (typeof body !== 'object' || body === null) {
    return true;
  }
  return (
    (body as Record<string, unknown>).statusCode === status &&
    Object.keys(body).every((key) => FRAMEWORK_BODY_KEYS.has(key))
  );
}

/** The body-parser error type ('entity.parse.failed', 'entity.too.large', ...), if any. */
function bodyParserType(cause: unknown): string | undefined {
  if (typeof cause !== 'object' || cause === null) {
    return undefined;
  }
  const type: unknown = (cause as Record<string, unknown>).type;
  return typeof type === 'string' ? type : undefined;
}

function internalError(error: unknown): ErrorResponse {
  return {
    result: errorResult(500, 'INTERNAL_ERROR', 'an unexpected error occurred'),
    log: { level: 'error', fields: safeErrorFields(error) },
  };
}

/**
 * Every HttpException but the readiness one: NestJS's own and any other. Express and body-parser
 * errors arrive wrapped by the adapter with the original as `cause`; their messages can repeat
 * part of the request, so none is passed on, and no body of an HttpException goes out as it is.
 */
function fromHttpException(error: HttpException): ErrorResponse {
  const status = error.getStatus();
  const body = error.getResponse();
  if (error.cause !== undefined) {
    if (status === 413) {
      return {
        result: errorResult(413, 'PAYLOAD_TOO_LARGE', 'the request body is larger than allowed'),
      };
    }
    if (bodyParserType(error.cause) === 'entity.parse.failed') {
      return { result: errorResult(400, 'MALFORMED_JSON', 'the request body is not valid JSON') };
    }
    if (status >= 400 && status < 500) {
      return { result: errorResult(400, 'INVALID_REQUEST', 'the request could not be read') };
    }
    return internalError(error);
  }
  // The router's "Cannot GET /x" carries the framework body; a 404 with any other body is unknown.
  if (status === 404 && isFrameworkBody(body, status)) {
    return {
      result: errorResult(404, 'ROUTE_NOT_FOUND', 'no route matches this method and path'),
    };
  }
  return internalError(error);
}

/** Maps anything thrown while handling a request to its status, error body and log fields. */
export function toErrorResponse(error: unknown): ErrorResponse {
  if (error instanceof TransientFailureError) {
    return {
      result: {
        ...errorResult(
          503,
          'TEMPORARILY_UNAVAILABLE',
          'the service is temporarily unavailable; retry the same request with the same Idempotency-Key',
        ),
        headers: { 'Retry-After': '1' },
      },
      // Expected under contention and while a dependency is down; the metric raises the alarm.
      log: { level: 'warn', fields: safeErrorFields(error) },
      transientReason: error.reason,
    };
  }
  if (error instanceof RequestValidationError) {
    return { result: errorResult(400, 'INVALID_REQUEST', error.message, error.details) };
  }
  if (error instanceof z.core.$ZodError) {
    return {
      result: errorResult(400, 'INVALID_REQUEST', 'the request is invalid', zodErrorDetails(error)),
    };
  }
  if (error instanceof IdempotencyKeyRequiredError) {
    return { result: errorResult(400, 'IDEMPOTENCY_KEY_REQUIRED', error.message) };
  }
  if (error instanceof InvalidCursorError) {
    return { result: errorResult(400, 'INVALID_CURSOR', error.message) };
  }
  if (error instanceof InvalidCommandError) {
    // The message comes from a domain error, which never repeats input values.
    return { result: errorResult(400, 'INVALID_REQUEST', error.message) };
  }
  if (error instanceof UnauthenticatedError) {
    return { result: errorResult(401, 'UNAUTHENTICATED', error.message) };
  }
  if (error instanceof ProviderAccessDeniedError) {
    return { result: errorResult(403, 'PROVIDER_ACCESS_DENIED', error.message) };
  }
  if (error instanceof ReadinessUnavailableException) {
    // The readiness report, built by our own code, is the body of /health/ready.
    return { result: { status: error.getStatus(), body: error.getResponse() } };
  }
  if (error instanceof HttpException) {
    return fromHttpException(error);
  }
  // A PersistenceError and a DomainError that escaped a use case are logged with their code (and
  // constraint), which safeErrorFields keeps.
  return internalError(error);
}

interface HttpRequestLike {
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly method?: string;
  readonly url?: string;
  readonly originalUrl?: string;
}

/** Path only: the query string may carry sensitive values. */
function pathOf(request: HttpRequestLike): string {
  return (request.originalUrl ?? request.url ?? '').split('?')[0] ?? '';
}

/** The `code` of a 4xx error body, which names the refusal; undefined for any other answer. */
function refusalCode(result: HttpResult): string | undefined {
  if (result.status < 400 || result.status >= 500) {
    return undefined;
  }
  const { body } = result;
  const code = typeof body === 'object' && body !== null ? Reflect.get(body, 'code') : undefined;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Global filter: every error of an HTTP request leaves through here with the single error body.
 * Use-case outcomes (results, conflicts, not found) are values mapped by the presenters, not here.
 */
@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  constructor(
    @Inject(LOGGER) private readonly logger: AppLogger,
    @Inject(METRICS) private readonly metrics: Metrics,
    private readonly adapterHost: HttpAdapterHost,
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    if (host.getType() !== 'http') {
      throw exception;
    }
    const http = host.switchToHttp();
    const response: unknown = http.getResponse();
    const request = http.getRequest<HttpRequestLike>();
    if (getCorrelationId() !== undefined) {
      this.respond(exception, request, response);
      return;
    }
    // Errors raised before the logging middleware ran (the body parser, a malformed path) have no
    // correlation id yet, and the middleware never writes their "request completed" line.
    const correlationId = resolveCorrelationId(request.headers[CORRELATION_ID_HEADER]);
    runWithCorrelationId(correlationId, () => {
      const adapter = this.adapterHost.httpAdapter;
      if (!adapter.isHeadersSent(response)) {
        adapter.setHeader(response, CORRELATION_ID_HEADER, correlationId);
      }
      const statusCode = this.respond(exception, request, response);
      if (statusCode !== undefined) {
        this.logCompletion(request, statusCode);
      }
    });
  }

  /** The line of the logging middleware, without the duration: the start time is unknown here. */
  private logCompletion(request: HttpRequestLike, statusCode: number): void {
    const path = pathOf(request);
    this.logger[requestLogLevel(path)](
      { method: request.method, path, statusCode },
      'request completed',
    );
  }

  /**
   * One line per client error answered here, at the level of the request's completion line: the
   * status and the code of the error body. Never its message or details, which may name fields of
   * the request. Only the refusals that pass through this filter get it: a 4xx that a presenter
   * builds from a use-case outcome (the 409 of a conflict, the 404 of a missing wallet) is
   * returned, not thrown, and has only its `request completed` line.
   */
  private logRefusal(request: HttpRequestLike, result: HttpResult): void {
    const code = refusalCode(result);
    if (code !== undefined) {
      this.logger[requestLogLevel(pathOf(request))](
        { statusCode: result.status, code },
        'request refused',
      );
    }
  }

  /** Sends the error response; returns its status, or undefined when headers were already sent. */
  private respond(
    exception: unknown,
    request: HttpRequestLike,
    response: unknown,
  ): number | undefined {
    const { result, log, transientReason } = toErrorResponse(exception);
    if (transientReason !== undefined) {
      this.metrics.increment('transient_failures_total', { reason: transientReason });
    }
    if (log !== undefined) {
      this.logger[log.level](log.fields, 'request failed with a server error');
    }
    const adapter = this.adapterHost.httpAdapter;
    if (adapter.isHeadersSent(response)) {
      adapter.end(response);
      return undefined;
    }
    for (const [name, value] of Object.entries(result.headers ?? {})) {
      adapter.setHeader(response, name, value);
    }
    adapter.reply(response, result.body, result.status);
    this.logRefusal(request, result);
    return result.status;
  }
}
