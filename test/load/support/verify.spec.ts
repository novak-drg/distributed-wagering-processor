import { afterAll, describe, expect, test } from 'bun:test';
import { ApiClient } from '../../integration/api/support.ts';
import {
  answersMatchDatabase,
  balancesMatchClient,
  type ClientAnswer,
  mapLimit,
  noTransactionNotSent,
  type ResolvedOutcome,
  resolveOutcomes,
  type StoredTransaction,
  settledStatus,
  someIds,
  unknownOutcomesResolved,
} from './verify.ts';

const stored = (key: string, id: string, overrides: Partial<StoredTransaction> = {}) =>
  ({
    id,
    idempotencyKey: key,
    externalTransactionId: key.split(':')[1] ?? key,
    walletId: 'wallet-1',
    kind: 'BET',
    status: 'PROCESSED',
    failureCode: null,
    amount: '1.00',
    ...overrides,
  }) satisfies StoredTransaction;

const answer = (key: string, overrides: Partial<ClientAnswer> = {}): ClientAnswer => ({
  key,
  externalTransactionId: key.split(':')[1] ?? key,
  status: 200,
  transactionId: `tx-${key}`,
  transactionStatus: 'PROCESSED',
  ...overrides,
});

const noLookups = new Map<string, ResolvedOutcome>();

describe('settledStatus', () => {
  test('a known answer is its own outcome; a 409 applied nothing', () => {
    expect(settledStatus(answer('p:a'), noLookups)).toBe('PROCESSED');
    expect(
      settledStatus(answer('p:a', { status: 422, transactionStatus: 'REJECTED' }), noLookups),
    ).toBe('REJECTED');
    expect(
      settledStatus(answer('p:a', { status: 409, transactionStatus: undefined }), noLookups),
    ).toBe('NOT_APPLIED');
  });

  test('an unknown answer takes the outcome of its lookup', () => {
    const lookups = new Map<string, ResolvedOutcome>([
      ['a', { found: true, transactionId: 'tx', status: 'PROCESSED' }],
      ['b', { found: false }],
      ['c', { found: 'unknown', httpStatus: 503 }],
    ]);
    const unknown = { status: 503, transactionId: undefined, transactionStatus: undefined };
    expect(settledStatus(answer('p:a', unknown), lookups)).toBe('PROCESSED');
    expect(settledStatus(answer('p:b', { ...unknown, status: 0 }), lookups)).toBe('NOT_APPLIED');
    expect(settledStatus(answer('p:c', unknown), lookups)).toBe('UNRESOLVED');
    expect(settledStatus(answer('p:d', unknown), lookups)).toBe('UNRESOLVED');
  });
});

describe('the oracle checks', () => {
  test('answers that match the stored transactions pass', () => {
    const answers = [answer('p:a'), answer('p:b', { status: 409, transactionId: undefined })];
    const result = answersMatchDatabase(answers, [stored('p:a', 'tx-p:a')], noLookups);
    expect(result).toEqual({
      name: 'answers match the database',
      passed: true,
      detail: '1 answers compared, 0 differ',
    });
  });

  test('a different id, status or failure code fails', () => {
    const rows = [
      stored('p:a', 'other-id'),
      stored('p:b', 'tx-p:b', { status: 'REJECTED', failureCode: 'INSUFFICIENT_FUNDS' }),
      stored('p:c', 'tx-p:c', { status: 'REJECTED', failureCode: 'INSUFFICIENT_FUNDS' }),
    ];
    const answers = [
      answer('p:a'),
      answer('p:b'),
      answer('p:c', {
        status: 422,
        transactionStatus: 'REJECTED',
        failureCode: 'REFERENCE_ALREADY_REVERSED',
      }),
      answer('p:missing'),
    ];
    expect(answersMatchDatabase(answers, rows, noLookups)).toMatchObject({
      passed: false,
      detail: '4 answers compared, 4 differ',
    });
  });

  test('a lookup that said never applied fails when the key is stored', () => {
    const lookups = new Map<string, ResolvedOutcome>([['a', { found: false }]]);
    const lost = answer('p:a', {
      status: 0,
      transactionId: undefined,
      transactionStatus: undefined,
    });
    expect(answersMatchDatabase([lost], [stored('p:a', 'tx')], lookups).passed).toBe(false);
    expect(answersMatchDatabase([lost], [], lookups).passed).toBe(true);
  });

  test('unknown outcomes count as resolved only when looked up', () => {
    const lookups = new Map<string, ResolvedOutcome>([
      ['a', { found: true, transactionId: 'tx', status: 'PROCESSED' }],
      ['b', { found: false }],
    ]);
    const unknown = { status: 503, transactionId: undefined, transactionStatus: undefined };
    const answers = [answer('p:a', unknown), answer('p:b', unknown), answer('p:ok')];
    expect(unknownOutcomesResolved(answers, lookups)).toEqual({
      name: 'unknown outcomes resolved',
      passed: true,
      detail: '2 answers without a known outcome: 1 stored, 1 never stored, 0 unresolved',
    });
    expect(unknownOutcomesResolved([...answers, answer('p:c', unknown)], lookups).passed).toBe(
      false,
    );
  });

  test('a stored transaction the client never sent fails', () => {
    const rows = [stored('p:a', 'tx-a'), stored('p:x', 'tx-x')];
    expect(noTransactionNotSent(new Set(['p:a']), rows)).toEqual({
      name: 'no transaction the client did not send',
      passed: false,
      detail: '2 stored, 1 not sent, e.g. tx-x',
    });
  });

  test('balances compare as decimal text', () => {
    const expected = new Map([
      ['w1', '999.00'],
      ['w2', '10.50'],
    ]);
    expect(balancesMatchClient(expected, new Map(expected)).passed).toBe(true);
    expect(
      balancesMatchClient(
        expected,
        new Map([
          ['w1', '998.00'],
          ['w2', '10.50'],
        ]),
      ),
    ).toEqual({
      name: "balances equal the client's sums",
      passed: false,
      detail: '2 wallets, 1 differ, e.g. w1',
    });
    expect(balancesMatchClient(new Map(), new Map()).passed).toBe(false);
  });
});

describe('helpers', () => {
  test('someIds quotes at most five ids', () => {
    expect(someIds([])).toBe('');
    expect(someIds(['a', 'b'])).toBe(', e.g. a, b');
    expect(someIds(['1', '2', '3', '4', '5', '6'])).toBe(', e.g. 1, 2, 3, 4, 5, ...');
  });

  test('mapLimit keeps the order and never runs more than the limit at once', async () => {
    let running = 0;
    let most = 0;
    const results = await mapLimit([5, 1, 4, 2, 3], 2, async (value) => {
      running += 1;
      most = Math.max(most, running);
      await Bun.sleep(value);
      running -= 1;
      return value * 10;
    });
    expect(results).toEqual([50, 10, 40, 20, 30]);
    expect(most).toBe(2);
  });
});

describe('resolveOutcomes', () => {
  // A stand-in for the provider lookup endpoint: a found, a missing and a failing transaction.
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const externalId = new URL(request.url).pathname.split('/').at(-1);
      if (externalId === 'found') {
        return Response.json({ transactionId: 'tx-1', status: 'REJECTED', failureCode: 'X' });
      }
      if (externalId === 'missing') {
        return Response.json({ code: 'TRANSACTION_NOT_FOUND' }, { status: 404 });
      }
      return Response.json({ code: 'TEMPORARILY_UNAVAILABLE' }, { status: 503 });
    },
  });
  afterAll(() => server.stop(true));

  test('maps 200 to the stored outcome, 404 to never applied and anything else to unknown', async () => {
    const api = new ApiClient(`http://127.0.0.1:${server.port}`);
    const resolved = await resolveOutcomes(api, 'load-1', ['found', 'missing', 'failing']);
    expect([...resolved]).toEqual([
      ['found', { found: true, transactionId: 'tx-1', status: 'REJECTED', failureCode: 'X' }],
      ['missing', { found: false }],
      ['failing', { found: 'unknown', httpStatus: 503 }],
    ]);
  });
});
