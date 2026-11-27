import { describe, expect, it } from 'bun:test';
import { toErrorResponse } from '../exception.filter.ts';
import { RequestValidationError } from '../http-errors.ts';
import { ProviderAccessDeniedError } from './auth-errors.ts';
import { AnonymousAuthenticator } from './authenticator.ts';
import {
  assertIdempotencyKeyNamespace,
  assertProviderAccess,
  canAccessProvider,
} from './provider-access.ts';

describe('canAccessProvider', () => {
  it('is true for a principal bound to no provider, whatever the provider', () => {
    expect(canAccessProvider({ subject: 'anonymous' }, 'provider-a')).toBe(true);
  });

  it('is true for the own provider and false for another one', () => {
    const principal = { subject: 'client-a', providerId: 'provider-a' };
    expect(canAccessProvider(principal, 'provider-a')).toBe(true);
    expect(canAccessProvider(principal, 'provider-b')).toBe(false);
  });
});

describe('assertProviderAccess', () => {
  it('lets a principal bound to no provider act for any provider', () => {
    expect(() => assertProviderAccess({ subject: 'anonymous' }, 'provider-a')).not.toThrow();
  });

  it('lets a principal act for its own provider', () => {
    const principal = { subject: 'client-a', providerId: 'provider-a' };
    expect(() => assertProviderAccess(principal, 'provider-a')).not.toThrow();
  });

  it('refuses a principal bound to another provider', () => {
    const principal = { subject: 'client-a', providerId: 'provider-a' };
    expect(() => assertProviderAccess(principal, 'provider-b')).toThrow(ProviderAccessDeniedError);
  });
});

describe('assertIdempotencyKeyNamespace', () => {
  const principal = { subject: 'client-a', providerId: 'provider-a' };

  /** The error assertIdempotencyKeyNamespace throws for `key`. */
  function refusal(key: string): RequestValidationError {
    try {
      assertIdempotencyKeyNamespace(principal, key);
    } catch (error) {
      if (error instanceof RequestValidationError) {
        return error;
      }
      throw error;
    }
    throw new Error('expected the key to be refused');
  }

  it('lets a principal bound to no provider use any key', () => {
    for (const key of ['provider-a:tx-1', 'provider-b:tx-1', 'no-prefix', 'provider-akey']) {
      expect(() => assertIdempotencyKeyNamespace({ subject: 'anonymous' }, key)).not.toThrow();
    }
  });

  it('lets a principal use a key of its own namespace', () => {
    expect(() => assertIdempotencyKeyNamespace(principal, 'provider-a:tx-1')).not.toThrow();
    expect(() => assertIdempotencyKeyNamespace(principal, 'provider-a:a:b')).not.toThrow();
  });

  it.each([
    ['the key of another provider', 'provider-b:tx-1'],
    ['a key without any prefix', 'tx-1'],
    ['the provider id without the separator', 'provider-akey'],
    ['the provider id as a later segment', 'x:provider-a:tx-1'],
    ['another case of the provider id', 'PROVIDER-A:tx-1'],
  ])('refuses %s', (_label, key) => {
    expect(refusal(key)).toBeInstanceOf(RequestValidationError);
  });

  it('is a 400 INVALID_REQUEST on the Idempotency-Key field that does not repeat the key', () => {
    const error = refusal('provider-b:secret-key-value');

    expect(error.details).toEqual([
      {
        field: 'Idempotency-Key',
        message: 'must start with the provider id of the caller followed by ":"',
      },
    ]);
    const { result } = toErrorResponse(error);
    expect(result.status).toBe(400);
    expect(result.body).toEqual({
      code: 'INVALID_REQUEST',
      message: 'the request is invalid',
      details: error.details,
    });
    expect(JSON.stringify(result.body)).not.toContain('secret-key-value');
  });
});

describe('AnonymousAuthenticator', () => {
  it('returns the anonymous principal, bound to no provider', async () => {
    const principal = await new AnonymousAuthenticator().authenticate();
    expect(principal).toEqual({ subject: 'anonymous' });
    expect(() => assertProviderAccess(principal, 'any-provider')).not.toThrow();
  });
});
