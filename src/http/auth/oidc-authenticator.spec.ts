import { afterAll, afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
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
import { INTERNAL_PROVIDER_ID } from '../../wagering/domain/wager-transaction.ts';
import { UnauthenticatedError } from './auth-errors.ts';
import type { AuthenticationRequest } from './authenticator.ts';
import {
  CLOCK_TOLERANCE_SECONDS,
  MAX_TOKEN_LENGTH,
  OidcAuthenticator,
  remoteKeySet,
} from './oidc-authenticator.ts';

const ISSUER = 'http://issuer.test/realms/wagering';
const AUDIENCE = 'wagering-api';
const KID = 'signing-key';
const SUBJECT = 'service-account-provider-a';

const signing = await generateKeyPair('RS256');
const stranger = await generateKeyPair('RS256');
const signingJwk = { ...(await exportJWK(signing.publicKey)), kid: KID, alg: 'RS256', use: 'sig' };
const keySet = createLocalJWKSet({ keys: [signingJwk] });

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
    typ: 'Bearer',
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

  it('passes a token of exactly 8192 characters on to the token checks', async () => {
    const fields = await refusalOf(bearer('a'.repeat(MAX_TOKEN_LENGTH)));

    expect(fields).toEqual({ code: 'MALFORMED_TOKEN' });
  });
});

describe('OidcAuthenticator refuses with 401 a token', () => {
  it.each([
    ['two segments', 'abc.def'],
    ['a body that is not base64url JSON', `${base64url.encode('{}')}.not-json.sig`],
    ['a body that is not an object', `${base64url.encode('{}')}.${base64url.encode('[]')}.sig`],
  ])('that is not a JWT: %s', async (_label, token) => {
    expect(await refusalOf(bearer(token))).toEqual({ code: 'MALFORMED_TOKEN' });
  });

  it('expired more than 5 s ago', async () => {
    const token = await sign(claims({ exp: nowSeconds() - 10 }));

    expect(await refusalOf(bearer(token))).toEqual({ code: 'INVALID_EXPIRY_CLAIM' });
  });

  it('not valid yet', async () => {
    const token = await sign(claims({ nbf: nowSeconds() + 60 }));

    expect(await refusalOf(bearer(token))).toEqual({
      code: 'ERR_JWT_CLAIM_VALIDATION_FAILED',
      claim: 'nbf',
    });
  });

  it.each([
    ['another issuer', { iss: 'http://other.test/realms/wagering' }, 'INVALID_ISSUER_CLAIM'],
    [
      'the issuer by another host name',
      { iss: 'http://keycloak:8080/realms/wagering' },
      'INVALID_ISSUER_CLAIM',
    ],
    ['no issuer', { iss: undefined }, 'INVALID_ISSUER_CLAIM'],
    ['another audience', { aud: 'account' }, 'INVALID_AUDIENCE_CLAIM'],
    [
      'an audience list without this API',
      { aud: ['account', 'other-api'] },
      'INVALID_AUDIENCE_CLAIM',
    ],
    ['no audience', { aud: undefined }, 'INVALID_AUDIENCE_CLAIM'],
    ['an audience that is a number', { aud: 7 }, 'INVALID_AUDIENCE_CLAIM'],
    ['no expiry', { exp: undefined }, 'INVALID_EXPIRY_CLAIM'],
    ['an expiry that is not a number', { exp: 'tomorrow' }, 'INVALID_EXPIRY_CLAIM'],
  ])('with %s, before its key is fetched', async (_label, overrides, code) => {
    const token = await sign(claims(overrides));

    expect(await refusalOf(bearer(token))).toEqual({ code });
  });

  it.each([
    ['iat', 'no issue time', { iat: undefined }],
    ['sub', 'no subject', { sub: undefined }],
  ])('with a bad %s claim: %s', async (claim, _label, overrides) => {
    const token = await sign(claims(overrides));

    expect(await refusalOf(bearer(token))).toEqual({
      code: 'ERR_JWT_CLAIM_VALIDATION_FAILED',
      claim,
    });
  });

  it.each([
    ['an ID token', 'ID'],
    ['a refresh token', 'Refresh'],
    ['the type in lower case', 'bearer'],
    ['no type', undefined],
  ])('that is not an access token: %s', async (_label, typ) => {
    const token = await sign(claims({ typ }));

    expect(await refusalOf(bearer(token))).toEqual({ code: 'INVALID_TOKEN_TYPE' });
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
    ['reserved by the domain for its own transactions', INTERNAL_PROVIDER_ID],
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

  it('expired at exactly the tolerance, as jwtVerify counts it, but not one second later', async () => {
    setSystemTime(Date.now());
    try {
      const atTolerance = await sign(claims({ exp: nowSeconds() - CLOCK_TOLERANCE_SECONDS }));
      const withinTolerance = await sign(
        claims({ exp: nowSeconds() - CLOCK_TOLERANCE_SECONDS + 1 }),
      );

      expect(await refusalOf(bearer(atTolerance))).toEqual({ code: 'INVALID_EXPIRY_CLAIM' });
      expect(await setup().authenticator.authenticate(bearer(withinTolerance))).toEqual({
        subject: SUBJECT,
        providerId: 'provider-a',
      });
    } finally {
      setSystemTime();
    }
  });
});

describe('OidcAuthenticator with keys that cannot be fetched', () => {
  /** A key function that fails as an unreachable identity provider, counting its calls. */
  function unreachableKeys() {
    const calls = { count: 0 };
    const keys: JWTVerifyGetKey = async () => {
      calls.count += 1;
      throw Object.assign(new TypeError('Unable to connect'), { code: 'ECONNREFUSED' });
    };
    return { calls, keys };
  }

  const header = base64url.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KID }));

  it.each([
    ['expired', () => sign(claims({ exp: nowSeconds() - 60 })), 'INVALID_EXPIRY_CLAIM'],
    [
      'of another issuer',
      () => sign(claims({ iss: 'http://other.test/realms/wagering' })),
      'INVALID_ISSUER_CLAIM',
    ],
    ['of another audience', () => sign(claims({ aud: 'account' })), 'INVALID_AUDIENCE_CLAIM'],
    ['that is an ID token', () => sign(claims({ typ: 'ID' })), 'INVALID_TOKEN_TYPE'],
    [
      'with an invalid provider claim',
      () => sign(claims({ provider_id: 'provider:a' })),
      'INVALID_PROVIDER_CLAIM',
    ],
    [
      'with the reserved provider id',
      () => sign(claims({ provider_id: INTERNAL_PROVIDER_ID })),
      'INVALID_PROVIDER_CLAIM',
    ],
    [
      'whose body is not a claims set',
      async () => `${header}.${base64url.encode('[]')}.c2ln`,
      'MALFORMED_TOKEN',
    ],
  ] as const)(
    'refuses with 401, without asking for a key, a token %s',
    async (_label, token, code) => {
      const { calls, keys } = unreachableKeys();

      expect(await refusalOf(bearer(await token()), keys)).toEqual({ code });
      expect(calls.count).toBe(0);
    },
  );

  it('answers 503 for a token whose claims cannot rule it out', async () => {
    const { calls, keys } = unreachableKeys();
    const { logger, authenticator } = setup(keys);

    const error = await authenticator
      .authenticate(bearer(await sign()))
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TransientFailureError);
    expect(error).toMatchObject({ reason: 'IDENTITY_PROVIDER_UNAVAILABLE', code: 'ECONNREFUSED' });
    expect(calls.count).toBe(1);
    expect(logger.lines).toEqual([]);
  });
});

describe('remoteKeySet', () => {
  /** An identity provider that serves the key set, or answers 503, and counts the fetches. */
  const idp = { up: true, fetches: 0 };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => {
      idp.fetches += 1;
      return idp.up
        ? Response.json({ keys: [signingJwk] })
        : new Response('unavailable', { status: 503 });
    },
  });
  // jose fetches again for an unknown kid only 30 s after its last fetch.
  const PAST_UNKNOWN_KID_COOLDOWN_MS = 31_000;
  const principal = { subject: SUBJECT, providerId: 'provider-a' };
  let start = 0;

  beforeEach(() => {
    start = Date.now();
    idp.up = true;
  });

  afterEach(() => {
    setSystemTime();
  });

  afterAll(() => {
    server.stop(true);
  });

  /** An authenticator on a new key set of this identity provider: nothing fetched yet. */
  const withRemoteKeys = () =>
    setup(remoteKeySet(new URL('/certs', server.url).href)).authenticator;

  /** What authenticating a new token gives, with the clock at `atMs` after the start of the test. */
  async function attemptAt(
    authenticator: OidcAuthenticator,
    atMs: number,
    options?: SignOptions,
  ): Promise<unknown> {
    setSystemTime(start + atMs);
    const token = await sign(claims(), options);
    return authenticator.authenticate(bearer(token)).catch((caught: unknown) => caught);
  }

  const unavailable = (code: string) => ({ reason: 'IDENTITY_PROVIDER_UNAVAILABLE', code });

  it('remembers a failed fetch for 1 s: five requests within it make one fetch', async () => {
    const authenticator = withRemoteKeys();
    idp.up = false;
    const before = idp.fetches;

    const outcomes: unknown[] = [];
    for (const atMs of [0, 250, 500, 750, 999]) {
      outcomes.push(await attemptAt(authenticator, atMs));
    }

    expect(idp.fetches - before).toBe(1);
    for (const outcome of outcomes) {
      expect(outcome).toBeInstanceOf(TransientFailureError);
    }
    expect(outcomes).toMatchObject([
      unavailable('ERR_JOSE_GENERIC'),
      ...Array.from({ length: 4 }, () => unavailable('RECENT_FETCH_FAILURE')),
    ]);

    // The refused fetches did not stretch the memory: the next second fetches again.
    idp.up = true;
    expect(await attemptAt(authenticator, 1_000)).toEqual(principal);
    expect(idp.fetches - before).toBe(2);
  });

  it('keeps answering a cached kid while a failed fetch is remembered', async () => {
    const authenticator = withRemoteKeys();
    const before = idp.fetches;
    const unknownKid = { key: stranger.privateKey, kid: 'rotated-key' };

    expect(await attemptAt(authenticator, 0)).toEqual(principal);
    idp.up = false;
    const failed = await attemptAt(authenticator, PAST_UNKNOWN_KID_COOLDOWN_MS, unknownKid);
    const cached = await attemptAt(authenticator, PAST_UNKNOWN_KID_COOLDOWN_MS + 500);
    const refused = await attemptAt(authenticator, PAST_UNKNOWN_KID_COOLDOWN_MS + 999, unknownKid);
    const fetchedAgain = await attemptAt(
      authenticator,
      PAST_UNKNOWN_KID_COOLDOWN_MS + 1_000,
      unknownKid,
    );

    expect(failed).toMatchObject(unavailable('ERR_JOSE_GENERIC'));
    expect(cached).toEqual(principal);
    expect(refused).toMatchObject(unavailable('RECENT_FETCH_FAILURE'));
    expect(fetchedAgain).toMatchObject(unavailable('ERR_JOSE_GENERIC'));
    expect(idp.fetches - before).toBe(3);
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
