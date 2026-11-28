import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { base64url, exportJWK, generateKeyPair, type JWTPayload, SignJWT } from 'jose';
import type { AppConfig } from '../../../src/config/env.schema.ts';
import { INTERNAL_PROVIDER_ID } from '../../../src/wagering/domain/wager-transaction.ts';
import { findClosedPort, LogCapture, type RunningApp, startApp } from '../support/app-factory.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { integrationConfig } from '../support/env.ts';
import { newId } from '../support/fixtures.ts';
import { markSensitiveText } from '../support/log-hygiene.ts';
import { pollUntil } from '../support/poll.ts';
import { parsePrometheusText, sampleValue } from '../support/prometheus-text.ts';
import {
  ApiClient,
  type ApiContext,
  type ApiResponse,
  bet,
  counter,
  expectEveryWalletConsistent,
  expectNoSensitiveLogs,
  IDEMPOTENCY_KEY,
  money,
  newPlayerId,
  PROVIDER,
  rowCounts,
  type Submission,
  secretAmounts,
  type WalletView,
} from './support.ts';

// The application with AUTH_MODE=oidc, so the authenticator is the one the configuration chooses:
// access tokens signed here by a key whose set a server of this file publishes, as an identity
// provider would. Health and metrics stay open, every other route needs a valid token, and the
// provider of the token is the only one the caller may act for.

const ISSUER = 'http://issuer.test/realms/wagering';
const AUDIENCE = 'wagering-api';
const KID = 'signing-key';
const OTHER_PROVIDER = 'provider-b';
const IDENTITY_PROVIDER_UNAVAILABLE = { reason: 'IDENTITY_PROVIDER_UNAVAILABLE' };

const signing = await generateKeyPair('RS256');
const jwks = {
  keys: [{ ...(await exportJWK(signing.publicKey)), kid: KID, alg: 'RS256', use: 'sig' }],
};

/** Serves the key set on `port` (0 for any free one), as the identity provider does. */
function serveKeySet(port = 0) {
  return Bun.serve({ hostname: '127.0.0.1', port, fetch: () => Response.json(jwks) });
}

const keySetPath = '/realms/wagering/protocol/openid-connect/certs';
const keySetUrl = (port: number) => `http://127.0.0.1:${port}${keySetPath}`;

function oidcConfig(db: TestDatabase, jwksUrl: string): AppConfig {
  return integrationConfig({
    DATABASE_NAME: db.name,
    AUTH_MODE: 'oidc',
    OIDC_ISSUER: ISSUER,
    OIDC_AUDIENCE: AUDIENCE,
    OIDC_JWKS_URL: jwksUrl,
  });
}

let keyServer: ReturnType<typeof serveKeySet>;
let ctx: ApiContext;

/** Every token this file makes: no log line may hold one. */
function secretToken(token: string): string {
  markSensitiveText(token);
  ctx.secretTexts.add(token);
  return token;
}

/** A signed access token of `providerId`; claims given as undefined are left out. */
async function tokenOf(providerId: string, overrides: JWTPayload = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const claims: JWTPayload = {
    iss: ISSUER,
    aud: AUDIENCE,
    sub: `service-account-${providerId}`,
    iat: now,
    exp: now + 300,
    typ: 'Bearer',
    provider_id: providerId,
    ...overrides,
  };
  const token = await new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: KID })
    .sign(signing.privateKey);
  return secretToken(token);
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

let providerA: Record<string, string>;
let providerB: Record<string, string>;

beforeAll(async () => {
  keyServer = serveKeySet();
  const db = await createTestDatabase();
  const logs = new LogCapture();
  let app: RunningApp;
  try {
    app = await startApp(oidcConfig(db, keySetUrl(keyServer.port ?? 0)), { logs });
  } catch (error) {
    await db.drop();
    throw error;
  }
  ctx = {
    db,
    app,
    api: new ApiClient(app.baseUrl),
    logs,
    secretTexts: new Set(),
    secretAmounts: new Set(),
    close: async () => {
      try {
        await app.close();
      } finally {
        await db.drop();
      }
    },
  };
  providerA = bearer(await tokenOf(PROVIDER));
  providerB = bearer(await tokenOf(OTHER_PROVIDER));
});

afterAll(async () => {
  try {
    await ctx?.close();
  } finally {
    keyServer?.stop(true);
  }
});

/** POST /wallets as provider-a; the response must be 201. */
async function openWallet(balance: string): Promise<WalletView> {
  secretAmounts(ctx, balance);
  const response = await ctx.api.post(
    '/wallets',
    { playerId: newPlayerId(ctx), initialBalance: money(balance) },
    providerA,
  );
  expect(response.status).toBe(201);
  return response.body as unknown as WalletView;
}

function submitAs(
  credentials: Record<string, string>,
  submission: Submission,
): Promise<ApiResponse> {
  return ctx.api.post('/wagering/transactions', submission.body, {
    [IDEMPOTENCY_KEY]: submission.key,
    ...credentials,
  });
}

describe('the configured authenticator', () => {
  it('says at startup that it validates tokens of this issuer for this audience', () => {
    const lines = ctx.logs.withMessage('authentication configured');

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: 'info',
      mode: 'oidc',
      issuer: ISSUER,
      audience: AUDIENCE,
    });
    expect(lines[0]).not.toContainKey('jwksUrl');
  });

  it('keeps /health/live, /health/ready and /metrics open', async () => {
    for (const path of ['/health/live', '/health/ready', '/metrics']) {
      // Plain fetch: /metrics answers text, not JSON.
      const response = await fetch(`${ctx.app.baseUrl}${path}`);
      expect([path, response.status]).toEqual([path, 200]);
      await response.text();
    }
  });
});

describe('the variants of a path', () => {
  it('keep /health/live and /metrics open with a trailing slash or in another case', async () => {
    for (const path of ['/health/live/', '/HEALTH/LIVE', '/metrics/', '/Metrics']) {
      // Plain fetch: /metrics answers text, not JSON.
      const response = await fetch(`${ctx.app.baseUrl}${path}`);
      expect([path, response.status]).toEqual([path, 200]);
      await response.text();
    }
  });

  it('keep a wallet guarded with a trailing slash', async () => {
    const response = await ctx.api.get(`/wallets/${newId()}/`);

    expect(response.status).toBe(401);
    expect(response.body.code).toBe('UNAUTHENTICATED');
  });

  it('answer an unknown route 404 ROUTE_NOT_FOUND, the same with or without a token', async () => {
    const anonymous = await ctx.api.get('/no-such-route');
    const authenticated = await ctx.api.get('/no-such-route', providerA);

    expect(anonymous.status).toBe(404);
    expect(anonymous.body.code).toBe('ROUTE_NOT_FOUND');
    expect(authenticated.status).toBe(404);
    expect({ ...authenticated.body, correlationId: '' }).toEqual({
      ...anonymous.body,
      correlationId: '',
    });
  });
});

describe('a request without a valid token', () => {
  it('is 401 UNAUTHENTICATED on every other route and writes nothing', async () => {
    const wallet = await openWallet('100.00');
    const now = Math.floor(Date.now() / 1000);
    const valid = await tokenOf(PROVIDER);
    const [header, payload, signature] = valid.split('.');
    const decoded = JSON.parse(new TextDecoder().decode(base64url.decode(String(payload))));
    const forgedClaims = base64url.encode(
      JSON.stringify({ ...decoded, provider_id: OTHER_PROVIDER }),
    );
    const credentials: [string, Record<string, string>][] = [
      ['no token', {}],
      ['an expired token', bearer(await tokenOf(PROVIDER, { exp: now - 60 }))],
      ['a token of another audience', bearer(await tokenOf(PROVIDER, { aud: 'account' }))],
      [
        'a token of another issuer',
        bearer(await tokenOf(PROVIDER, { iss: 'http://other.test/realms/wagering' })),
      ],
      ['a tampered token', bearer(secretToken(`${header}.${forgedClaims}.${signature}`))],
      ['an ID token', bearer(await tokenOf(PROVIDER, { typ: 'ID' }))],
      [
        'a token of the provider id the domain reserves',
        bearer(await tokenOf(INTERNAL_PROVIDER_ID)),
      ],
      ['another scheme', { authorization: `Basic ${valid}` }],
    ];
    const before = await rowCounts(ctx);

    for (const [label, headers] of credentials) {
      const submission = bet(ctx, wallet, '1.00');
      const requests: (() => Promise<ApiResponse>)[] = [
        () =>
          ctx.api.post(
            '/wallets',
            { playerId: newPlayerId(ctx), initialBalance: money('10.00') },
            headers,
          ),
        () => ctx.api.get(`/wallets/${wallet.id}`, headers),
        () => ctx.api.get(`/wallets/${wallet.id}/ledger?limit=1`, headers),
        () => ctx.api.request('POST', `/wallets/${wallet.id}/reconciliation`, { headers }),
        () => submitAs(headers, submission),
        () => ctx.api.get(`/wagering/transactions/${newId()}`, headers),
        () => ctx.api.get(`/providers/${PROVIDER}/wagering/transactions/ext-1`, headers),
      ];
      for (const send of requests) {
        const response = await send();
        expect([label, response.status]).toEqual([label, 401]);
        expect(response.body).toEqual({
          code: 'UNAUTHENTICATED',
          message: 'authentication is required',
          correlationId: expect.any(String),
        });
      }
    }
    expect(await rowCounts(ctx)).toEqual(before);
  });

  it('is logged at debug with the reason only', () => {
    const refusals = ctx.logs.withMessage('authentication refused');

    const allowedFields = [
      'level',
      'time',
      'service',
      'hostname',
      'pid',
      'correlationId',
      'msg',
      'code',
      'claim',
    ];
    expect(refusals.length).toBeGreaterThan(0);
    for (const line of refusals) {
      expect(line.level).toBe('debug');
      for (const field of Object.keys(line)) {
        expect(allowedFields).toContain(field);
      }
    }
    const codes = new Set(refusals.map((line) => line.code));
    expect([...codes].sort()).toEqual([
      'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
      'INVALID_AUDIENCE_CLAIM',
      'INVALID_EXPIRY_CLAIM',
      'INVALID_ISSUER_CLAIM',
      'INVALID_PROVIDER_CLAIM',
      'INVALID_TOKEN_TYPE',
      'MALFORMED_HEADER',
      'MISSING_TOKEN',
    ]);
  });
});

describe('a token of provider-a', () => {
  let wallet: WalletView;
  let applied: Submission;
  let appliedId: string;

  beforeAll(async () => {
    wallet = await openWallet('100.00');
  });

  it('opens a wallet and applies a BET of provider-a, and a replay is a replay', async () => {
    applied = bet(ctx, wallet, '10.00');
    secretAmounts(ctx, '90.00');

    const first = await submitAs(providerA, applied);
    const replay = await submitAs(providerA, applied);

    expect(first.status).toBe(200);
    expect(first.body.status).toBe('PROCESSED');
    expect(first.body.idempotentReplay).toBe(false);
    expect(replay.status).toBe(200);
    expect(replay.body.idempotentReplay).toBe(true);
    expect(replay.body.transactionId).toBe(first.body.transactionId);
    appliedId = String(first.body.transactionId);
  });

  it('is refused with 403 for a body of provider-b and writes nothing', async () => {
    const submission = bet(ctx, wallet, '10.00', { providerId: OTHER_PROVIDER });
    const before = await rowCounts(ctx);

    const response = await submitAs(providerA, submission);

    expect(response.status).toBe(403);
    expect(response.body.code).toBe('PROVIDER_ACCESS_DENIED');
    expect(await rowCounts(ctx)).toEqual(before);
  });

  it.each([
    ['the namespace of provider-b', `${OTHER_PROVIDER}:`],
    ['no namespace', ''],
    ['the provider id without the separator', PROVIDER],
  ])('is refused with 400 for a key in %s and writes nothing', async (_label, prefix) => {
    const submission = bet(ctx, wallet, '10.00');
    const key = `${prefix}tx-${newId()}`;
    markSensitiveText(key);
    ctx.secretTexts.add(key);
    const before = await rowCounts(ctx);

    const response = await submitAs(providerA, { ...submission, key });

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('INVALID_REQUEST');
    expect((response.body.details as { field: string }[])[0]?.field).toBe('Idempotency-Key');
    expect(response.text).not.toContain(key);
    expect(await rowCounts(ctx)).toEqual(before);
  });

  it('reads its own transaction, which provider-b reads as unknown (404)', async () => {
    const path = `/wagering/transactions/${appliedId}`;

    const own = await ctx.api.get(path, providerA);
    const foreign = await ctx.api.get(path, providerB);
    const unknown = await ctx.api.get(`/wagering/transactions/${newId()}`, providerB);

    expect(own.status).toBe(200);
    expect(own.body.transactionId).toBe(appliedId);
    expect(foreign.status).toBe(404);
    expect(foreign.body.code).toBe('TRANSACTION_NOT_FOUND');
    expect({ ...foreign.body, correlationId: '' }).toEqual({ ...unknown.body, correlationId: '' });
    expect(foreign.text).not.toContain(appliedId);
  });

  it('looks up by provider and external id, which provider-b may not (403)', async () => {
    const path = `/providers/${PROVIDER}/wagering/transactions/${String(applied.body.externalTransactionId)}`;

    const own = await ctx.api.get(path, providerA);
    const foreign = await ctx.api.get(path, providerB);

    expect(own.status).toBe(200);
    expect(own.body.transactionId).toBe(appliedId);
    expect(foreign.status).toBe(403);
    expect(foreign.body.code).toBe('PROVIDER_ACCESS_DENIED');
  });
});

describe('with the identity provider unreachable', () => {
  let cold: RunningApp;
  let stalled: RunningApp;
  let coldPort: number;
  let hanging: { readonly port: number; stop(closeActiveConnections?: boolean): void };
  let hangingConnections = 0;
  let backAgain: ReturnType<typeof serveKeySet> | undefined;

  beforeAll(async () => {
    // Neither application has fetched the keys yet: one finds nothing listening, the other a
    // server that accepts the connection, counts it and never answers.
    coldPort = await findClosedPort();
    hanging = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open() {
          hangingConnections += 1;
        },
        data() {},
      },
    });
    cold = await startApp(oidcConfig(ctx.db, keySetUrl(coldPort)), { logs: ctx.logs });
    stalled = await startApp(oidcConfig(ctx.db, keySetUrl(hanging.port)), { logs: ctx.logs });
  });

  afterAll(async () => {
    try {
      await cold?.close();
      await stalled?.close();
    } finally {
      hanging?.stop(true);
      backAgain?.stop(true);
    }
  });

  it('refuses with 401, without fetching the keys, a token its claims already rule out', async () => {
    const now = Math.floor(Date.now() / 1000);
    const ruledOut: [string, string][] = [
      ['an expired token', await tokenOf(PROVIDER, { exp: now - 60 })],
      ['a token of another issuer', await tokenOf(PROVIDER, { iss: 'http://other.test/realms/x' })],
      ['a token of another audience', await tokenOf(PROVIDER, { aud: 'account' })],
      ['an ID token', await tokenOf(PROVIDER, { typ: 'ID' })],
    ];

    for (const app of [cold, stalled]) {
      for (const [label, token] of ruledOut) {
        const response = await new ApiClient(app.baseUrl, bearer(token)).get(`/wallets/${newId()}`);
        expect([label, response.status, response.body.code]).toEqual([
          label,
          401,
          'UNAUTHENTICATED',
        ]);
      }
    }
    expect(hangingConnections).toBe(0);
    expect(
      counter({ ...ctx, app: cold }, 'transient_failures_total', IDENTITY_PROVIDER_UNAVAILABLE),
    ).toBe(0);
  });

  it('answers 503 with Retry-After, counts it, writes nothing, and recovers on the same port', async () => {
    const api = new ApiClient(cold.baseUrl, providerA);
    const before = await rowCounts(ctx);

    const down = await api.post('/wallets', {
      playerId: newPlayerId(ctx),
      initialBalance: money('10.00'),
    });

    expect(down.status).toBe(503);
    expect(down.headers.get('retry-after')).toBe('1');
    expect(down.body).toEqual({
      code: 'TEMPORARILY_UNAVAILABLE',
      message:
        'the service is temporarily unavailable; retry the same request with the same Idempotency-Key',
      correlationId: expect.any(String),
    });
    expect(await rowCounts(ctx)).toEqual(before);
    expect(
      counter({ ...ctx, app: cold }, 'transient_failures_total', IDENTITY_PROVIDER_UNAVAILABLE),
    ).toBe(1);
    const scraped = parsePrometheusText(await (await fetch(`${cold.baseUrl}/metrics`)).text());
    expect(sampleValue(scraped, 'transient_failures_total', IDENTITY_PROVIDER_UNAVAILABLE)).toBe(1);
    const failure = ctx.logs
      .withMessage('request failed with a server error')
      .find((line) => line.correlationId === down.body.correlationId);
    expect(failure).toMatchObject({
      level: 'warn',
      errorName: 'TransientFailureError',
      reason: 'IDENTITY_PROVIDER_UNAVAILABLE',
      code: 'ECONNREFUSED',
    });

    // A failed fetch is remembered for 1 s; past it, a request fetches the keys again.
    backAgain = serveKeySet(coldPort);
    const wallet = await openWallet('20.00');
    const up = await pollUntil(
      'the keys fetched again on the same port',
      async () => {
        const response = await api.get(`/wallets/${wallet.id}`);
        return response.status === 200 ? response : undefined;
      },
      { timeoutMs: 10_000, intervalMs: 100 },
    );

    expect(up.body.id).toBe(wallet.id);
  });

  it('answers 503 within 3 s when the key set server never answers', async () => {
    const api = new ApiClient(stalled.baseUrl, providerA);
    const started = performance.now();

    const response = await api.get(`/wallets/${newId()}`);
    const elapsedMs = performance.now() - started;

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('1');
    expect(elapsedMs).toBeLessThan(3_000);
    expect(hangingConnections).toBe(1);
    const failure = ctx.logs
      .withMessage('request failed with a server error')
      .find((line) => line.correlationId === response.body.correlationId);
    expect(failure).toMatchObject({
      reason: 'IDENTITY_PROVIDER_UNAVAILABLE',
      code: 'ERR_JWKS_TIMEOUT',
    });
  });
});

describe('every wallet this file touched', () => {
  it('reconciles as consistent through the API and by SQL', async () => {
    const withCredentials = { ...ctx, api: new ApiClient(ctx.app.baseUrl, providerA) };

    expect(await expectEveryWalletConsistent(withCredentials)).toBeGreaterThan(0);
  });

  it('never logged a token, a player id, an amount, a balance or a key', () => {
    expect(expectNoSensitiveLogs(ctx)).toBeGreaterThan(0);
    expect(ctx.logs.raw.some((line) => /bearer|authorization/i.test(line))).toBe(false);
  });
});
