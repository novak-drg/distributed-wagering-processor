import { describe, expect, it } from 'bun:test';
import { ProviderAccessDeniedError } from './auth-errors.ts';
import { AnonymousAuthenticator } from './authenticator.ts';
import { assertProviderAccess, canAccessProvider } from './provider-access.ts';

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

describe('AnonymousAuthenticator', () => {
  it('returns the anonymous principal, bound to no provider', async () => {
    const principal = await new AnonymousAuthenticator().authenticate();
    expect(principal).toEqual({ subject: 'anonymous' });
    expect(() => assertProviderAccess(principal, 'any-provider')).not.toThrow();
  });
});
