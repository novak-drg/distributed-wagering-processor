import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { base64url } from 'jose';
import type { AppConfig } from '../../src/config/env.schema.ts';
import { ACCESS_TOKEN_TYPE } from '../../src/http/auth/oidc-authenticator.ts';
import {
  ApiClient,
  type ApiContext,
  type ApiResponse,
  bet,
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
} from '../integration/api/support.ts';
import { LogCapture, type RunningApp, startApp } from '../integration/support/app-factory.ts';
import { createTestDatabase } from '../integration/support/database.ts';
import { integrationConfig } from '../integration/support/env.ts';
import { newId } from '../integration/support/fixtures.ts';
import { markSensitiveText } from '../integration/support/log-hygiene.ts';
import { pollUntil } from '../integration/support/poll.ts';

// The real application with AUTH_MODE=oidc against the Keycloak of the auth profile, which this
// file neither starts nor stops: the tokens are the ones Keycloak issues for the two provider
// clients of the imported realm, and the application checks them against Keycloak's own keys.

const KEYCLOAK_PORT = process.env.KEYCLOAK_HOST_PORT ?? '8080';
const KEYCLOAK_URL = `http://127.0.0.1:${KEYCLOAK_PORT}`;
const REALM_URL = `${KEYCLOAK_URL}/realms/wagering`;
const TOKEN_URL = `${REALM_URL}/protocol/openid-connect/token`;
const START_KEYCLOAK = 'docker compose --profile auth up -d --wait keycloak';
const READY_TIMEOUT_MS = 90_000;

// The issuer is the one the realm writes in its tokens, whatever address asked for them.
const ISSUER = `http://localhost:${KEYCLOAK_PORT}/realms/wagering`;
const AUDIENCE = 'wagering-api';
const JWKS_URL = `${REALM_URL}/protocol/openid-connect/certs`;

const OTHER_PROVIDER = 'provider-b';
const SECRETS: Readonly<Record<string, string>> = {
  [PROVIDER]: 'provider-a-local-secret',
  [OTHER_PROVIDER]: 'provider-b-local-secret',
};

let ctx: ApiContext;
let providerA: Record<string, string>;
let providerB: Record<string, string>;

/** Registers a value no log line of the run may contain, here and in the run-wide sweep. */
function keepOutOfLogs(...values: string[]): void {
  markSensitiveText(...values);
  for (const value of values) {
    ctx?.secretTexts.add(value);
  }
}

/** Waits for the realm to answer, or fails saying how to start Keycloak. */
async function waitForKeycloak(): Promise<void> {
  try {
    await pollUntil(
      `the wagering realm at ${REALM_URL}`,
      async () => {
        try {
          const response = await fetch(`${REALM_URL}/.well-known/openid-configuration`, {
            signal: AbortSignal.timeout(2_000),
          });
          await response.text();
          return response.status === 200 ? true : undefined;
        } catch {
          return undefined;
        }
      },
      { timeoutMs: READY_TIMEOUT_MS, intervalMs: 1_000 },
    );
  } catch {
    throw new Error(
      `Keycloak did not answer at ${REALM_URL} within ${READY_TIMEOUT_MS / 1000} s; start Keycloak with: ${START_KEYCLOAK}`,
    );
  }
}

/** Requests the response of the token endpoint for a client; the secret is registered first. */
async function requestToken(clientId: string, secret: string): Promise<Response> {
  keepOutOfLogs(secret);
  return fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: secret,
    }),
    signal: AbortSignal.timeout(10_000),
  });
}

/** The access token Keycloak issues for a provider client; registered before anything else sees it. */
async function accessTokenOf(providerId: string): Promise<string> {
  const response = await requestToken(providerId, SECRETS[providerId] ?? '');
  if (response.status !== 200) {
    throw new Error(`the token endpoint answered ${response.status} for ${providerId}`);
  }
  const { access_token: token } = (await response.json()) as { access_token: string };
  keepOutOfLogs(token, `Bearer ${token}`);
  return token;
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

function appConfig(databaseName: string): AppConfig {
  return integrationConfig({
    DATABASE_NAME: databaseName,
    AUTH_MODE: 'oidc',
    OIDC_ISSUER: ISSUER,
    OIDC_AUDIENCE: AUDIENCE,
    OIDC_JWKS_URL: JWKS_URL,
  });
}

beforeAll(async () => {
  await waitForKeycloak();
  const db = await createTestDatabase();
  const logs = new LogCapture();
  let app: RunningApp;
  try {
    app = await startApp(appConfig(db.name), { logs });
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
  providerA = bearer(await accessTokenOf(PROVIDER));
  providerB = bearer(await accessTokenOf(OTHER_PROVIDER));
}, READY_TIMEOUT_MS + 30_000);

afterAll(async () => {
  await ctx?.close();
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

describe('the tokens of Keycloak', () => {
  it('are issued to a client with its secret, and refused with 401 for a wrong secret', async () => {
    const wrong = await requestToken(PROVIDER, 'not-the-secret-of-this-client');
    await wrong.text();

    expect(wrong.status).toBe(401);
    expect(providerA.authorization).toStartWith('Bearer ');
    expect(providerB.authorization).not.toBe(providerA.authorization);
  });

  it('carry the issuer, audience, token type and provider claim the application relies on', () => {
    const token = String(providerA.authorization).slice('Bearer '.length);
    const [header, payload] = token.split('.');
    const decodedHeader = JSON.parse(new TextDecoder().decode(base64url.decode(String(header))));
    const claims = JSON.parse(new TextDecoder().decode(base64url.decode(String(payload))));

    expect(decodedHeader.alg).toBe('RS256');
    expect(claims.iss).toBe(ISSUER);
    expect(claims.aud).toBe(AUDIENCE);
    expect(claims.typ).toBe(ACCESS_TOKEN_TYPE);
    expect(claims.provider_id).toBe(PROVIDER);
  });
});

describe('the application with Keycloak as identity provider', () => {
  it('says at startup that it validates tokens of this issuer for this audience', () => {
    const lines = ctx.logs.withMessage('authentication configured');

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ mode: 'oidc', issuer: ISSUER, audience: AUDIENCE });
  });

  it('keeps /health/live, /health/ready and /metrics open without a token', async () => {
    for (const path of ['/health/live', '/health/ready', '/metrics']) {
      // Plain fetch: /metrics answers text, not JSON.
      const response = await fetch(`${ctx.app.baseUrl}${path}`);
      expect([path, response.status]).toEqual([path, 200]);
      await response.text();
    }
  });

  it('answers 401 UNAUTHENTICATED without a valid token and writes nothing', async () => {
    const wallet = await openWallet('100.00');
    const valid = String(providerA.authorization).slice('Bearer '.length);
    const [header, payload, signature] = valid.split('.');
    const claims = JSON.parse(new TextDecoder().decode(base64url.decode(String(payload))));
    const forged = `${header}.${base64url.encode(JSON.stringify({ ...claims, provider_id: OTHER_PROVIDER }))}.${signature}`;
    keepOutOfLogs(forged);
    const credentials: [string, Record<string, string>][] = [
      ['no token', {}],
      ['a token with a forged provider claim', bearer(forged)],
      ['another scheme', { authorization: `Basic ${valid}` }],
    ];
    const before = await rowCounts(ctx);

    for (const [label, headers] of credentials) {
      const requests: (() => Promise<ApiResponse>)[] = [
        () =>
          ctx.api.post(
            '/wallets',
            { playerId: newPlayerId(ctx), initialBalance: money('10.00') },
            headers,
          ),
        () => ctx.api.get(`/wallets/${wallet.id}`, headers),
        () => submitAs(headers, bet(ctx, wallet, '1.00')),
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
    const read = await ctx.api.get(`/wallets/${wallet.id}`, providerA);
    expect(read.status).toBe(200);
    expect(read.body.balance).toEqual(money('90.00'));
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
  ])('is refused with 400 for a key in %s and writes nothing', async (_label, prefix) => {
    const submission = bet(ctx, wallet, '10.00');
    const key = `${prefix}tx-${newId()}`;
    keepOutOfLogs(key);
    const before = await rowCounts(ctx);

    const response = await submitAs(providerA, { ...submission, key });

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('INVALID_REQUEST');
    expect((response.body.details as { field: string }[])[0]?.field).toBe('Idempotency-Key');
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

describe('every wallet this file touched', () => {
  it('reconciles as consistent through the API and by SQL', async () => {
    const withCredentials = { ...ctx, api: new ApiClient(ctx.app.baseUrl, providerA) };

    expect(await expectEveryWalletConsistent(withCredentials)).toBeGreaterThan(0);
  });

  it('never logged a token, a secret, a player id, an amount, a balance or a key', () => {
    expect(expectNoSensitiveLogs(ctx)).toBeGreaterThan(0);
    expect(ctx.logs.raw.some((line) => /bearer|authorization/i.test(line))).toBe(false);
  });
});
