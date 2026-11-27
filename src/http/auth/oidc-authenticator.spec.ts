import { describe, expect, it } from 'bun:test';
import {
  base64url,
  createLocalJWKSet,
  errors,
  exportJWK,
  generateKeyPair,
  type JWTPayload,
  type JWTVerifyGetKey,
  SignJWT,
} from 'jose';
import type { ApplicationLogger, LogFields } from '../../shared/application-logger.ts';
import { TransientFailureError } from '../../shared/errors.ts';
import { UnauthenticatedError } from './auth-errors.ts';
import type { AuthenticationRequest } from './authenticator.ts';
import { MAX_TOKEN_LENGTH, OidcAuthenticator } from './oidc-authenticator.ts';

const ISSUER = 'http://issuer.test/realms/wagering';
const AUDIENCE = 'wagering-api';
const KID = 'signing-key';
const SUBJECT = 'service-account-provider-a';

const signing = await generateKeyPair('RS256');
const stranger = await generateKeyPair('RS256');
const keySet = createLocalJWKSet({
  keys: [{ ...(await exportJWK(signing.publicKey)), kid: KID, alg: 'RS256', use: 'sig' }],
});

interface LogLine {
  readonly level: string;
  readonly fields: LogFields;
  readonly message: string;
}

class CapturingLogger implements ApplicationLogger {
  readonly lines: LogLine[] = [];

  debug(fields: LogFields, message: string): void {
    this.lines.push({ level: 'debug', fields, message });
  }

  info(fields: LogFields, message: string): void {
    this.lines.push({ level: 'info', fields, message });
  }

  warn(fields: LogFields, message: string): void {
    this.lines.push({ level: 'warn', fields, message });
  }

  error(fields: LogFields, message: string): void {
    this.lines.push({ level: 'error', fields, message });
  }
}

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

/** The claims of a valid provider-a token; a claim given as undefined is left out. */
function claims(overrides: Record<string, unknown> = {}): JWTPayload {
  const now = nowSeconds();
  return {
    iss: ISSUER,
    aud: AUDIENCE,
    sub: SUBJECT,
    iat: now,
    exp: now + 300,
    provider_id: 'provider-a',
    ...overrides,
  };
}

interface SignOptions {
  readonly key?: CryptoKey;
  readonly kid?: string;
}

/** An RS256 token over `payload`, signed with the provider's key unless told otherwise. */
function sign(payload: JWTPayload = claims(), options: SignOptions = {}): Promise<string> {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: options.kid ?? KID })
    .sign(options.key ?? signing.privateKey);
}

/** A compact token with any header and no real signature. */
function unsigned(header: Record<string, unknown>, payload: JWTPayload): string {
  const part = (value: unknown) => base64url.encode(JSON.stringify(value));
  return `${part(header)}.${part(payload)}.`;
}

function setup(keys: JWTVerifyGetKey = keySet) {
  const logger = new CapturingLogger();
  const authenticator = new OidcAuthenticator(keys, { issuer: ISSUER, audience: AUDIENCE }, logger);
  return { logger, authenticator };
}

/** The key function of an identity provider whose keys cannot be fetched. */
function failingKeys(error: unknown): JWTVerifyGetKey {
  return async () => {
    throw error;
  };
}

/** A request with `authorization: Bearer <token>`. */
const bearer = (token: string): AuthenticationRequest => ({
  headers: { authorization: `Bearer ${token}` },
});

/** A request with this authorization header, or none. */
const withHeader = (authorization?: string | string[]): AuthenticationRequest => ({
  headers: authorization === undefined ? {} : { authorization },
});

/** Authenticates, expects a refusal with one debug line, and returns the fields of that line. */
async function refusalOf(
  request: AuthenticationRequest,
  keys?: JWTVerifyGetKey,
): Promise<LogFields> {
  const { logger, authenticator } = setup(keys);
  const error = await authenticator.authenticate(request).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(UnauthenticatedError);
  expect(logger.lines).toHaveLength(1);
  const [line] = logger.lines;
  expect(line?.level).toBe('debug');
  expect(line?.message).toBe('authentication refused');
  return line?.fields ?? {};
}

describe('OidcAuthenticator accepts', () => {
  it('a valid token, as its subject bound to its provider', async () => {
    const { logger, authenticator } = setup();

    const principal = await authenticator.authenticate(bearer(await sign()));

    expect(principal).toEqual({ subject: SUBJECT, providerId: 'provider-a' });
    expect(logger.lines).toEqual([]);
  });

  it('an audience list that holds this API', async () => {
    const token = await sign(claims({ aud: ['account', AUDIENCE] }));

    expect(await setup().authenticator.authenticate(bearer(token))).toEqual({
      subject: SUBJECT,
      providerId: 'provider-a',
    });
  });

  it('the scheme in any case', async () => {
    const token = await sign();

    for (const scheme of ['bearer', 'BEARER', 'bEaReR']) {
      const headers = { authorization: `${scheme} ${token}` };
      expect((await setup().authenticator.authenticate({ headers })).providerId).toBe('provider-a');
    }
  });

  it('a token that expired within the 5 s clock tolerance', async () => {
    const token = await sign(claims({ exp: nowSeconds() - 2 }));

    expect((await setup().authenticator.authenticate(bearer(token))).providerId).toBe('provider-a');
  });

  it('a provider id of 100 characters', async () => {
    const providerId = 'p'.repeat(100);
    const token = await sign(claims({ provider_id: providerId }));

    expect((await setup().authenticator.authenticate(bearer(token))).providerId).toBe(providerId);
  });
});

describe('OidcAuthenticator refuses with 401 before reading the token', () => {
  it('a request without the header', async () => {
    expect(await refusalOf(withHeader())).toEqual({ code: 'MISSING_TOKEN' });
  });

  it.each([
    ['another scheme', 'Basic cHJvdmlkZXItYTpzZWNyZXQ='],
    ['the scheme alone', 'Bearer'],
    ['an empty token', 'Bearer '],
    ['two spaces', 'Bearer  abc.def.ghi'],
    ['a second word', 'Bearer abc.def.ghi extra'],
    ['characters outside base64url', 'Bearer abc.d+f/g=.ghi'],
    ['a line break', 'Bearer abc.def\n.ghi'],
    ['an empty header', ''],
    ['a token longer than 8192 characters', `Bearer ${'a'.repeat(MAX_TOKEN_LENGTH + 1)}`],
  ])('%s', async (_label, header) => {
    expect(await refusalOf(withHeader(header))).toEqual({ code: 'MALFORMED_HEADER' });
  });

  it('a header sent twice', async () => {
    const token = await sign();
    const twice = withHeader([`Bearer ${token}`, `Bearer ${token}`]);

    expect(await refusalOf(twice)).toEqual({ code: 'MALFORMED_HEADER' });
  });

  it('passes a token of exactly 8192 characters on to the verification', async () => {
    const fields = await refusalOf(bearer('a'.repeat(MAX_TOKEN_LENGTH)));

    expect(fields).toEqual({ code: 'ERR_JWS_INVALID' });
  });
});

describe('OidcAuthenticator refuses with 401 a token', () => {
  it('that is not a JWT', async () => {
    expect(await refusalOf(bearer('abc.def'))).toEqual({ code: 'ERR_JWS_INVALID' });
  });

  it('expired more than 5 s ago', async () => {
    const token = await sign(claims({ exp: nowSeconds() - 10 }));

    expect(await refusalOf(bearer(token))).toEqual({ code: 'ERR_JWT_EXPIRED', claim: 'exp' });
  });

  it('not valid yet', async () => {
    const token = await sign(claims({ nbf: nowSeconds() + 60 }));

    expect(await refusalOf(bearer(token))).toEqual({
      code: 'ERR_JWT_CLAIM_VALIDATION_FAILED',
      claim: 'nbf',
    });
  });

  it.each([
    ['iss', 'another issuer', { iss: 'http://other.test/realms/wagering' }],
    ['iss', 'the issuer by another host name', { iss: 'http://keycloak:8080/realms/wagering' }],
    ['aud', 'another audience', { aud: 'account' }],
    ['aud', 'an audience list without this API', { aud: ['account', 'other-api'] }],
    ['exp', 'no expiry', { exp: undefined }],
    ['iat', 'no issue time', { iat: undefined }],
    ['sub', 'no subject', { sub: undefined }],
    ['exp', 'an expiry that is not a number', { exp: 'tomorrow' }],
  ])('with a bad %s claim: %s', async (claim, _label, overrides) => {
    const token = await sign(claims(overrides));

    expect(await refusalOf(bearer(token))).toEqual({
      code: 'ERR_JWT_CLAIM_VALIDATION_FAILED',
      claim,
    });
  });

  it('with alg none', async () => {
    const token = unsigned({ alg: 'none', typ: 'JWT' }, claims());

    expect(await refusalOf(bearer(token))).toEqual({ code: 'ERR_JOSE_ALG_NOT_ALLOWED' });
  });

  it('signed with HS256 and a shared secret', async () => {
    const secret = new TextEncoder().encode('a-shared-secret-that-is-long-enough!');
    const token = await new SignJWT(claims())
      .setProtectedHeader({ alg: 'HS256', kid: KID })
      .sign(secret);

    expect(await refusalOf(bearer(token))).toEqual({ code: 'ERR_JOSE_ALG_NOT_ALLOWED' });
  });

  it('signed by another key under the same kid', async () => {
    const token = await sign(claims(), { key: stranger.privateKey });

    expect(await refusalOf(bearer(token))).toEqual({
      code: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
    });
  });

  it('whose body was changed after signing', async () => {
    const [header, , signature] = (await sign()).split('.');
    const forged = base64url.encode(JSON.stringify(claims({ provider_id: 'provider-b' })));

    expect(await refusalOf(bearer(`${header}.${forged}.${signature}`))).toEqual({
      code: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
    });
  });

  it('with a kid the key set does not have', async () => {
    const token = await sign(claims(), { kid: 'rotated-key' });

    expect(await refusalOf(bearer(token))).toEqual({ code: 'ERR_JWKS_NO_MATCHING_KEY' });
  });

  it('when the key set finds several keys for the kid', async () => {
    const keys = failingKeys(new errors.JWKSMultipleMatchingKeys());

    expect(await refusalOf(bearer(await sign()), keys)).toEqual({
      code: 'ERR_JWKS_MULTIPLE_MATCHING_KEYS',
    });
  });

  it.each([
    ['absent', undefined],
    ['empty', ''],
    ['with the key separator', 'provider:a'],
    ['of 101 characters', 'p'.repeat(101)],
    ['with a space', 'provider a'],
    ['a number', 42],
    ['a list', ['provider-a']],
  ])('with a provider claim %s', async (_label, providerId) => {
    const token = await sign(claims({ provider_id: providerId }));

    expect(await refusalOf(bearer(token))).toEqual({ code: 'INVALID_PROVIDER_CLAIM' });
  });

  it.each([
    ['a number', 42],
    ['empty', ''],
  ])('with a subject that is %s', async (_label, subject) => {
    const token = await sign(claims({ sub: subject }));

    expect(await refusalOf(bearer(token))).toEqual({ code: 'INVALID_SUBJECT_CLAIM' });
  });

  it('refused before its key is needed, even with the identity provider down', async () => {
    const down = failingKeys(new errors.JWKSTimeout());
    const tokens = [
      unsigned({ alg: 'none' }, claims()),
      unsigned({ alg: 'HS256', kid: KID }, claims()),
      'abc.def',
    ];

    for (const token of tokens) {
      const error = await setup(down)
        .authenticator.authenticate(bearer(token))
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(UnauthenticatedError);
    }
  });
});

describe('OidcAuthenticator answers 503 when the keys cannot be fetched', () => {
  it.each([
    ['a fetch that timed out', new errors.JWKSTimeout(), 'ERR_JWKS_TIMEOUT'],
    [
      'a refused connection',
      Object.assign(new TypeError('Unable to connect'), { code: 'ECONNREFUSED' }),
      'ECONNREFUSED',
    ],
    [
      'an answer that is not 200',
      new errors.JOSEError('Expected 200 OK from the JSON Web Key Set HTTP response'),
      'ERR_JOSE_GENERIC',
    ],
    ['an answer that is not a key set', new errors.JWKSInvalid(), 'ERR_JWKS_INVALID'],
    [
      'an error whose code is not a short token',
      Object.assign(new TypeError('failed'), { code: 'not a code' }),
      'TypeError',
    ],
    ['something thrown that is not an Error', 'down', 'UNKNOWN'],
  ])('%s', async (_label, thrown, code) => {
    const { logger, authenticator } = setup(failingKeys(thrown));

    const error = await authenticator
      .authenticate(bearer(await sign()))
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TransientFailureError);
    expect(error).toMatchObject({ reason: 'IDENTITY_PROVIDER_UNAVAILABLE', code });
    expect(logger.lines).toEqual([]);
  });

  it('keeps no message of the failure', async () => {
    const thrown = Object.assign(new TypeError('secret-host.internal unreachable'), {
      code: 'ECONNREFUSED',
    });

    const error = await setup(failingKeys(thrown))
      .authenticator.authenticate(bearer(await sign()))
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TransientFailureError);
    expect(String((error as Error).message)).not.toContain('secret-host');
    expect((error as Error).cause).toBeUndefined();
  });
});

describe('OidcAuthenticator logs', () => {
  it('no token in any line, refused or accepted', async () => {
    const { logger, authenticator } = setup();
    const tokens = [
      await sign(),
      await sign(claims({ exp: nowSeconds() - 60 })),
      await sign(claims({ aud: 'account' })),
      await sign(claims(), { key: stranger.privateKey }),
      await sign(claims({ provider_id: 'provider:a' })),
      unsigned({ alg: 'none' }, claims()),
    ];

    for (const token of tokens) {
      await authenticator.authenticate(bearer(token)).catch(() => undefined);
      await authenticator
        .authenticate({ headers: { authorization: `Basic ${token}` } })
        .catch(() => undefined);
    }

    expect(logger.lines.length).toBe(tokens.length * 2 - 1);
    const written = JSON.stringify(logger.lines);
    for (const token of tokens) {
      for (const part of token.split('.').filter((segment) => segment.length > 0)) {
        expect(written).not.toContain(part);
      }
    }
    expect(written).not.toContain('Bearer');
    expect(written).not.toContain('Basic');
    for (const line of logger.lines) {
      expect(line.level).toBe('debug');
      expect(Object.keys(line.fields).every((key) => key === 'code' || key === 'claim')).toBe(true);
    }
  });
});
