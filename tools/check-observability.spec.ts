import { describe, expect, it } from 'bun:test';
import { betProvider, CheckError } from './check-observability.ts';

/** An unsigned token with `claims` as its payload: the check reads it without verifying it. */
function tokenWith(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'RS256', typ: 'JWT' })}.${part(claims)}.signature`;
}

describe('betProvider', () => {
  it('bets for provider-check without a token, as the anonymous API allows', () => {
    expect(betProvider({})).toBe('provider-check');
  });

  it('bets for the provider the token acts for, so the API does not refuse it', () => {
    expect(betProvider({ token: tokenWith({ provider_id: 'provider-a', typ: 'Bearer' }) })).toBe(
      'provider-a',
    );
  });

  it('takes --provider over the claim of the token', () => {
    const token = tokenWith({ provider_id: 'provider-a' });

    expect(betProvider({ token, provider: 'provider-b' })).toBe('provider-b');
    expect(betProvider({ provider: 'provider-b' })).toBe('provider-b');
  });

  it.each([
    ['without the claim', tokenWith({ sub: 'client' })],
    ['with a claim that is not a provider id', tokenWith({ provider_id: 'a:b' })],
    ['that is not a JWT', 'not-a-token'],
  ])('stops on a token %s, asking for --provider and never repeating it', (_label, token) => {
    expect(() => betProvider({ token })).toThrow(
      new CheckError('the token has no provider_id claim; pass --provider <id>'),
    );
  });

  it('refuses a --provider the API would not accept', () => {
    expect(() => betProvider({ provider: 'a:b' })).toThrow(CheckError);
  });
});
