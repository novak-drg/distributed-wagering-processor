import { HttpException, HttpStatus } from '@nestjs/common';
import type { ErrorDetail } from './error-body.ts';

/**
 * The readiness check failed: 503 with the readiness report as the body. The one exception whose
 * body the filter sends as it is; every other HttpException follows the error mapping.
 */
export class ReadinessUnavailableException extends HttpException {
  override readonly name = 'ReadinessUnavailableException';

  constructor(report: object) {
    super(report, HttpStatus.SERVICE_UNAVAILABLE);
  }
}

/** The request failed input validation. Mapped to 400 INVALID_REQUEST with `details`. */
export class RequestValidationError extends Error {
  override readonly name = 'RequestValidationError';
  readonly details: readonly ErrorDetail[];

  constructor(details: readonly ErrorDetail[]) {
    super('the request is invalid');
    this.details = details.map(({ field, message }) => ({ field, message }));
  }
}

/** The Idempotency-Key header is missing or empty. Mapped to 400 IDEMPOTENCY_KEY_REQUIRED. */
export class IdempotencyKeyRequiredError extends Error {
  override readonly name = 'IdempotencyKeyRequiredError';

  constructor() {
    super('the Idempotency-Key header is required');
  }
}

/** The ledger cursor is not one this API issued. Mapped to 400 INVALID_CURSOR. */
export class InvalidCursorError extends Error {
  override readonly name = 'InvalidCursorError';

  constructor() {
    super('the cursor is not valid');
  }
}
