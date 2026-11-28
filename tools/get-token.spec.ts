import { describe, expect, it } from 'bun:test';
import {
  fetchAccessToken,
  parseTokenArguments,
  TokenRequestError,
  tokenRequest,
  UsageError,
} from './get-token.ts';

describe('parseTokenArguments', () => {
  it('fills the secret and the url from the client and the default port', () => {
    expect(parseTokenArguments(['--client', 'provider-a'])).toEqual({
      clientId: 'provider-a',
      clientSecret: 'provider-a-local-secret',
      baseUrl: 'http://localhost:8080',
    });
  });

  it('takes the host port from KEYCLOAK_HOST_PORT', () => {
    const args = parseTokenArguments(['--client', 'provider-b'], { KEYCLOAK_HOST_PORT: '18080' });
    expect(args.baseUrl).toBe('http://localhost:18080');
  });

  it('reads every option and drops a trailing slash of the url', () => {
    expect(
      parseTokenArguments([
        '--client',
        'provider-a',
        '--secret',
        'other',
        '--url',
        'http://keycloak:8080/',
      ]),
    ).toEqual({ clientId: 'provider-a', clientSecret: 'other', baseUrl: 'http://keycloak:8080' });
  });

  it('requires --client', () => {
    expect(() => parseTokenArguments([])).toThrow(UsageError);
    expect(() => parseTokenArguments(['--client', ''])).toThrow(UsageError);
  });

  it('refuses an empty secret, an unknown option and a url that is not http', () => {
    expect(() => parseTokenArguments(['--client', 'a', '--secret', ''])).toThrow(UsageError);
    expect(() => parseTokenArguments(['--client', 'a', '--realm', 'x'])).toThrow(UsageError);
    expect(() => parseTokenArguments(['--client', 'a', '--url', 'nope'])).toThrow(UsageError);
    expect(() => parseTokenArguments(['--client', 'a', '--url', 'ftp://host'])).toThrow(UsageError);
  });

  it('does not repeat a positional argument, which could be a secret', () => {
    try {
      parseTokenArguments(['--client', 'a', 'hunter2']);
      throw new Error('expected a UsageError');
    } catch (error) {
      expect(error).toBeInstanceOf(UsageError);
      expect((error as Error).message).not.toContain('hunter2');
    }
  });

  it('does not put a secret or a value in a usage error', () => {
    const attempt = () =>
      parseTokenArguments(['--client', 'a', '--secret', 'hunter2', '--url', 'x']);
    expect(attempt).toThrow(UsageError);
    try {
      attempt();
    } catch (error) {
      expect(String((error as Error).message)).not.toContain('hunter2');
    }
  });
});

describe('tokenRequest', () => {
  it('targets the realm token endpoint with client credentials', () => {
    const { url, body } = tokenRequest({
      clientId: 'provider-a',
      clientSecret: 's e/c',
      baseUrl: 'http://localhost:8080',
    });
    expect(url).toBe('http://localhost:8080/realms/wagering/protocol/openid-connect/token');
    const form = new URLSearchParams(body);
    expect(form.get('grant_type')).toBe('client_credentials');
    expect(form.get('client_id')).toBe('provider-a');
    expect(form.get('client_secret')).toBe('s e/c');
  });
});

describe('fetchAccessToken', () => {
  const args = { clientId: 'provider-a', clientSecret: 'x', baseUrl: 'http://localhost:8080' };
  const answering = (status: number, body: unknown): typeof fetch =>
    (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

  it('returns the access token', async () => {
    expect(
      await fetchAccessToken(args, answering(200, { access_token: 'abc', expires_in: 300 })),
    ).toBe('abc');
  });

  it('fails with the status and nothing of the body for a refused client', async () => {
    const error = await fetchAccessToken(
      args,
      answering(401, { error: 'unauthorized_client' }),
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TokenRequestError);
    expect((error as TokenRequestError).status).toBe(401);
    expect((error as TokenRequestError).message).not.toContain('unauthorized_client');
  });

  it('fails when a 200 carries no access token', async () => {
    await expect(
      fetchAccessToken(args, answering(200, { token_type: 'Bearer' })),
    ).rejects.toBeInstanceOf(TokenRequestError);
  });
});
