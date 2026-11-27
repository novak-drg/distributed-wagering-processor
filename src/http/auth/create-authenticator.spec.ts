import { afterAll, describe, expect, it } from 'bun:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { ApplicationLogger } from '../../shared/application-logger.ts';
import { UnauthenticatedError } from './auth-errors.ts';
import { AnonymousAuthenticator } from './authenticator.ts';
import { authenticationLogFields, createAuthenticator } from './create-authenticator.ts';
import { OidcAuthenticator } from './oidc-authenticator.ts';

const ISSUER = 'http://issuer.test/realms/wagering';
const AUDIENCE = 'wagering-api';

const silent: ApplicationLogger = { debug() {}, info() {}, warn() {}, error() {} };

const signing = await generateKeyPair('RS256');
const jwks = {
  keys: [{ ...(await exportJWK(signing.publicKey)), kid: 'signing-key', alg: 'RS256', use: 'sig' }],
};

/** A key set server that counts the requests it gets. */
let requests = 0;
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch: () => {
    requests += 1;
    return Response.json(jwks);
  },
});

afterAll(() => {
  server.stop(true);
});

const oidcSettings = {
  mode: 'oidc',
  issuer: ISSUER,
  audience: AUDIENCE,
  jwksUrl: new URL('/certs', server.url).href,
} as const;

describe('createAuthenticator', () => {
  it('gives the anonymous authenticator in anonymous mode', () => {
    expect(createAuthenticator({ mode: 'anonymous' }, silent)).toBeInstanceOf(
      AnonymousAuthenticator,
    );
  });

  it('gives the OIDC authenticator in oidc mode, without fetching the keys', async () => {
    const before = requests;

    const authenticator = createAuthenticator(oidcSettings, silent);
    // A refusal before any token is read needs no key either.
    const refused = await authenticator.authenticate({ headers: {} }).catch((error) => error);

    expect(authenticator).toBeInstanceOf(OidcAuthenticator);
    expect(refused).toBeInstanceOf(UnauthenticatedError);
    expect(requests).toBe(before);
  });

  it('fetches the keys from the configured URL on the first token, then keeps them', async () => {
    const authenticator = createAuthenticator(oidcSettings, silent);
    const token = await new SignJWT({ provider_id: 'provider-a', typ: 'Bearer' })
      .setProtectedHeader({ alg: 'RS256', kid: 'signing-key' })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setSubject('service-account-provider-a')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(signing.privateKey);
    const headers = { authorization: `Bearer ${token}` };
    const before = requests;

    expect(await authenticator.authenticate({ headers })).toEqual({
      subject: 'service-account-provider-a',
      providerId: 'provider-a',
    });
    expect(await authenticator.authenticate({ headers })).toEqual({
      subject: 'service-account-provider-a',
      providerId: 'provider-a',
    });
    expect(requests).toBe(before + 1);
  });
});

describe('authenticationLogFields', () => {
  it('names the mode, and in oidc mode the issuer and audience but not the key set URL', () => {
    expect(authenticationLogFields({ mode: 'anonymous' })).toEqual({ mode: 'anonymous' });
    expect(authenticationLogFields(oidcSettings)).toEqual({
      mode: 'oidc',
      issuer: ISSUER,
      audience: AUDIENCE,
    });
  });
});
