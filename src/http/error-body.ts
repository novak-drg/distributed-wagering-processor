import { getCorrelationId } from '../observability/logging/request-context.ts';
import type { HttpResult } from './http-result.ts';

/** Every `code` an error body can carry. */
export type ErrorCode =
  | 'INVALID_REQUEST'
  | 'MALFORMED_JSON'
  | 'IDEMPOTENCY_KEY_REQUIRED'
  | 'INVALID_CURSOR'
  | 'IDEMPOTENCY_KEY_CONFLICT'
  | 'EXTERNAL_TRANSACTION_ID_CONFLICT'
  | 'WALLET_ALREADY_EXISTS'
  | 'WALLET_NOT_FOUND'
  | 'TRANSACTION_NOT_FOUND'
  | 'ROUTE_NOT_FOUND'
  | 'PAYLOAD_TOO_LARGE'
  | 'TEMPORARILY_UNAVAILABLE'
  | 'UNAUTHENTICATED'
  | 'PROVIDER_ACCESS_DENIED'
  | 'INTERNAL_ERROR';

/** One problem with one input field. The message names the rule, never the received value. */
export interface ErrorDetail {
  field: string;
  message: string;
}

/** The single error body of every endpoint. */
export interface ErrorBody {
  code: ErrorCode;
  message: string;
  details?: ErrorDetail[];
  /** Omitted only outside a request, where there is no correlation id. */
  correlationId?: string;
}

export function errorBody(
  code: ErrorCode,
  message: string,
  details?: readonly ErrorDetail[],
): ErrorBody {
  const body: ErrorBody = { code, message };
  if (details !== undefined) {
    body.details = details.map(({ field, message: detail }) => ({ field, message: detail }));
  }
  const correlationId = getCorrelationId();
  if (correlationId !== undefined) {
    body.correlationId = correlationId;
  }
  return body;
}

export function errorResult(
  status: number,
  code: ErrorCode,
  message: string,
  details?: readonly ErrorDetail[],
): HttpResult {
  return { status, body: errorBody(code, message, details) };
}
