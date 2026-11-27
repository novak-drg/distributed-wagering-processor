import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  ProviderAccessDeniedError,
  UnauthenticatedError,
} from '../../../src/http/auth/auth-errors.ts';
import type { AuthenticationRequest, Authenticator } from '../../../src/http/auth/authenticator.ts';
import type { Principal } from '../../../src/http/auth/principal.ts';
import { type RunningApp, startApp } from '../support/app-factory.ts';
import { newId } from '../support/fixtures.ts';
import { newKey } from '../wagering-application/support.ts';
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
  startApi,
  type WalletView,
} from './support.ts';

// The authentication extension point through the real application, with authenticators that stand
// in for an identity provider: health stays open, every other route is guarded, and a caller bound
// to one provider may not submit or look up another provider's transactions.

/** Refuses every request, as an identity provider would without valid credentials. */
class RefusingAuthenticator implements Authenticator {
  async authenticate(): Promise<Principal> {
    throw new UnauthenticatedError();
  }
}

/** `Bearer <providerId>` authenticates a client bound to that provider; anything else is refused. */
class ProviderBoundAuthenticator implements Authenticator {
  async authenticate(request: AuthenticationRequest): Promise<Principal> {
    const header = request.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
      throw new UnauthenticatedError();
    }
    const providerId = header.slice('Bearer '.length);
    return { subject: `client-of-${providerId}`, providerId };
  }
}

let refusing: ApiContext;
let bound: RunningApp;
let boundApi: ApiClient;

beforeAll(async () => {
  refusing = await startApi({ authenticator: new RefusingAuthenticator() });
  bound = await startApp(refusing.db.config, {
    authenticator: new ProviderBoundAuthenticator(),
    logs: refusing.logs,
  });
  boundApi = new ApiClient(bound.baseUrl);
});

afterAll(async () => {
  await bound?.close();
  await refusing?.close();
});

const asProvider = (providerId: string) => ({ authorization: `Bearer ${providerId}` });

describe('with an authenticator that refuses everything', () => {
  it('keeps /health/live and /health/ready open', async () => {
    const live = await refusing.api.get('/health/live');
    const ready = await refusing.api.get('/health/ready');

    expect([live.status, live.body]).toEqual([200, { status: 'ok' }]);
    expect(ready.status).toBe(200);
    expect(ready.body).toEqual({ status: 'ok', checks: { postgres: 'up', sqs: 'up' } });
  });

  it('answers every other route with 401 UNAUTHENTICATED and writes nothing', async () => {
    const walletId = newId();
    const before = await rowCounts(refusing);
    const requests: (() => Promise<ApiResponse>)[] = [
      () =>
        refusing.api.post('/wallets', {
          playerId: newPlayerId(refusing),
          initialBalance: money('10.00'),
        }),
      () => refusing.api.get(`/wallets/${walletId}`),
      () => refusing.api.get(`/wallets/${walletId}/ledger?limit=1`),
      () => refusing.api.post(`/wallets/${walletId}/reconciliation`),
      () =>
        refusing.api.post(
          '/wagering/transactions',
          bet(refusing, { id: walletId, playerId: newPlayerId(refusing) }, '1.00').body,
          { [IDEMPOTENCY_KEY]: newKey('key') },
        ),
      // The guard runs before validation: an invalid request is refused as unauthenticated too.
      () => refusing.api.post('/wagering/transactions', { nonsense: true }),
      () => refusing.api.get(`/wagering/transactions/${newId()}`),
      () => refusing.api.get(`/providers/${PROVIDER}/wagering/transactions/ext-1`),
    ];

    for (const send of requests) {
      const response = await send();
      expect(response.status).toBe(401);
      expect(response.body).toEqual({
        code: 'UNAUTHENTICATED',
        message: 'authentication is required',
        correlationId: expect.any(String),
      });
    }
    expect(await rowCounts(refusing)).toEqual(before);
  });
});

describe('with a caller bound to one provider', () => {
  let wallet: WalletView;
  let submittedExternalId: string;

  beforeAll(async () => {
    const playerId = newPlayerId(refusing);
    const opened = await boundApi.post(
      '/wallets',
      { playerId, initialBalance: money('100.00') },
      asProvider(PROVIDER),
    );
    expect(opened.status).toBe(201);
    wallet = opened.body as unknown as WalletView;
  });

  it('applies a transaction of its own provider', async () => {
    const submission = bet(refusing, wallet, '10.00');
    submittedExternalId = String(submission.body.externalTransactionId);

    const response = await boundApi.post('/wagering/transactions', submission.body, {
      [IDEMPOTENCY_KEY]: submission.key,
      ...asProvider(PROVIDER),
    });

    expect(response.status).toBe(200);
    expect(response.body.status).toBe('PROCESSED');
  });

  it('refuses a transaction of another provider with 403 and writes nothing', async () => {
    const submission = bet(refusing, wallet, '10.00', { providerId: 'provider-b' });
    const before = await rowCounts(refusing);

    const response = await boundApi.post('/wagering/transactions', submission.body, {
      [IDEMPOTENCY_KEY]: submission.key,
      ...asProvider(PROVIDER),
    });

    expect(response.status).toBe(403);
    expect(response.body).toEqual({
      code: 'PROVIDER_ACCESS_DENIED',
      message: new ProviderAccessDeniedError().message,
      correlationId: expect.any(String),
    });
    expect(await rowCounts(refusing)).toEqual(before);
  });

  it('validates the request before checking the provider', async () => {
    const response = await boundApi.post(
      '/wagering/transactions',
      { providerId: 'provider-b' },
      { [IDEMPOTENCY_KEY]: newKey('key'), ...asProvider(PROVIDER) },
    );

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('INVALID_REQUEST');
  });

  it('looks up its own provider transactions and refuses another provider with 403', async () => {
    const own = await boundApi.get(
      `/providers/${PROVIDER}/wagering/transactions/${submittedExternalId}`,
      asProvider(PROVIDER),
    );
    const foreign = await boundApi.get(
      `/providers/provider-b/wagering/transactions/${submittedExternalId}`,
      asProvider(PROVIDER),
    );
    // Refused before the path is looked at, so an impossible value is a 403 too, not a 404.
    const foreignImpossible = await boundApi.get(
      `/providers/${'p'.repeat(101)}/wagering/transactions/x`,
      asProvider(PROVIDER),
    );

    expect(own.status).toBe(200);
    expect(own.body.externalTransactionId).toBe(submittedExternalId);
    expect(foreign.status).toBe(403);
    expect(foreign.body.code).toBe('PROVIDER_ACCESS_DENIED');
    expect(foreignImpossible.status).toBe(403);
  });

  it('looks up a transaction by id only for its own provider; another one reads it as unknown', async () => {
    const submission = bet(refusing, wallet, '10.00');
    const submitted = await boundApi.post('/wagering/transactions', submission.body, {
      [IDEMPOTENCY_KEY]: submission.key,
      ...asProvider(PROVIDER),
    });
    const path = `/wagering/transactions/${submitted.body.transactionId}`;

    const own = await boundApi.get(path, asProvider(PROVIDER));
    const foreign = await boundApi.get(path, asProvider('provider-b'));
    const unknown = await boundApi.get(
      `/wagering/transactions/${newId()}`,
      asProvider('provider-b'),
    );

    expect(own.status).toBe(200);
    expect(own.body.transactionId).toBe(submitted.body.transactionId);
    // 404 and not 403: the answer must not tell that the id exists.
    expect(foreign.status).toBe(404);
    expect(foreign.body).toEqual({
      code: 'TRANSACTION_NOT_FOUND',
      message: 'the transaction does not exist',
      correlationId: expect.any(String),
    });
    expect({ ...foreign.body, correlationId: '' }).toEqual({ ...unknown.body, correlationId: '' });
    expect(foreign.text).not.toContain(String(submitted.body.transactionId));
  });

  it('answers 401 without credentials', async () => {
    const response = await boundApi.get(`/wallets/${wallet.id}`);

    expect(response.status).toBe(401);
  });
});

describe('every wallet this file touched', () => {
  it('reconciles as consistent through the API and by SQL', async () => {
    // Through the bound application, with credentials: the refusing one answers 401 to everything.
    const withCredentials = {
      ...refusing,
      api: new ApiClient(bound.baseUrl, asProvider(PROVIDER)),
    };
    expect(await expectEveryWalletConsistent(withCredentials)).toBe(1);
  });

  it('never logged a player id, amount, balance or key', () => {
    expect(expectNoSensitiveLogs(refusing)).toBeGreaterThan(0);
  });
});
