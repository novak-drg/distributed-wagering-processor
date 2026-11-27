import { describe, expect, it } from 'bun:test';
import { runWithCorrelationId } from '../observability/logging/request-context.ts';
import { errorBody, errorResult } from './error-body.ts';

describe('errorBody', () => {
  it('carries the correlation id of the request', () => {
    const body = runWithCorrelationId('corr-1', () => errorBody('WALLET_NOT_FOUND', 'gone'));
    expect(body).toEqual({ code: 'WALLET_NOT_FOUND', message: 'gone', correlationId: 'corr-1' });
  });

  it('includes details only when given', () => {
    const details = [{ field: 'kind', message: 'is required' }];
    const body = runWithCorrelationId('corr-2', () =>
      errorBody('INVALID_REQUEST', 'invalid', details),
    );
    expect(body).toEqual({
      code: 'INVALID_REQUEST',
      message: 'invalid',
      details,
      correlationId: 'corr-2',
    });
    expect(Object.keys(errorBody('INTERNAL_ERROR', 'x'))).not.toContain('details');
  });

  it('omits the correlation id outside a request', () => {
    expect(errorBody('INTERNAL_ERROR', 'x')).toEqual({ code: 'INTERNAL_ERROR', message: 'x' });
  });
});

describe('errorResult', () => {
  it('pairs the status with the error body', () => {
    const result = runWithCorrelationId('corr-3', () =>
      errorResult(409, 'WALLET_ALREADY_EXISTS', 'exists'),
    );
    expect(result).toEqual({
      status: 409,
      body: { code: 'WALLET_ALREADY_EXISTS', message: 'exists', correlationId: 'corr-3' },
    });
  });
});
