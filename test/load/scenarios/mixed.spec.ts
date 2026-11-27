import { afterAll, describe, expect, test } from 'bun:test';
import type { JsonBody, LoadWallet, TransactionAnswer } from '../support/repetition.ts';
import type { ResolvedOutcome, StoredTransaction } from '../support/verify.ts';
import {
  answersAsExpected,
  clientSeed,
  contestedRefundsOneEach,
  expectedBalances,
  keyConflictsAppliedNothing,
  loopRecordOf,
  MixedClient,
  type MixedKind,
  type MixedOperation,
  type MixedRecord,
  type MixedTransaction,
  newTransactionsOf,
  operationRecordOf,
  operationSucceeded,
  replaysReturnTheOriginal,
  seededRandom,
  sendOperation,
  sentTransactionsOf,
} from './mixed.ts';

const WALLET_IDS = ['w0', 'w1', 'w2', 'w3'];

const clientOf = (seed: number) =>
  new MixedClient({
    seed,
    walletIds: WALLET_IDS,
    externalIdOf: (sequence) => `mixed-1-32-1-0-${sequence}`,
    keyOf: (externalTransactionId) => `load:${externalTransactionId}`,
  });

const result = (
  id: string,
  status: 'PROCESSED' | 'REJECTED',
  balance: string,
  options: { failureCode?: string; replay?: boolean } = {},
): TransactionAnswer => ({
  status: status === 'PROCESSED' ? 200 : 422,
  body: {
    transactionId: `tx-${id}`,
    status,
    ...(options.failureCode === undefined ? {} : { failureCode: options.failureCode }),
    balance: { amount: balance, currency: 'BRL' },
    idempotentReplay: options.replay ?? false,
  },
});
const unavailable: TransactionAnswer = { status: 503, body: { code: 'TEMPORARILY_UNAVAILABLE' } };
const noResponse: TransactionAnswer = { status: 0, errorName: 'TypeError:ECONNRESET' };
const keyConflict: TransactionAnswer = { status: 409, body: { code: 'IDEMPOTENCY_KEY_CONFLICT' } };

const processed = (transaction: MixedTransaction): TransactionAnswer =>
  result(transaction.externalTransactionId, 'PROCESSED', '100.00');

/** A server stub: new transactions answered by `decide`, replays echoed, conflicts 409. */
function drive(
  client: MixedClient,
  steps: number,
  decide: (transaction: MixedTransaction) => TransactionAnswer,
): MixedRecord[] {
  const records: MixedRecord[] = [];
  for (let step = 0; step < steps; step += 1) {
    const operation = client.next();
    let answers: TransactionAnswer[];
    if (operation.type === 'replay') {
      const { answer } = operation.original;
      answers = [{ ...answer, body: { ...answer.body, idempotentReplay: true } }];
    } else if (operation.type === 'conflict') {
      answers = [keyConflict];
    } else {
      answers = newTransactionsOf(operation).map(decide);
    }
    const record = { operation, answers };
    client.record(record);
    records.push(record);
  }
  return records;
}

const kindOf = (operation: MixedOperation): string =>
  operation.type === 'new' ? operation.transaction.kind : operation.type;

describe('seededRandom', () => {
  test('the same seed gives the same numbers in [0, 1); another seed others', () => {
    const draw = (seed: number) => Array.from({ length: 1000 }, seededRandom(seed));
    expect(draw(1001)).toEqual(draw(1001));
    expect(draw(1002)).not.toEqual(draw(1001));
    expect(draw(1001).every((value) => value >= 0 && value < 1)).toBe(true);
  });

  test('each client seeds with seed * 1000 + worker', () => {
    expect(clientSeed(1, 0)).toBe(1000);
    expect(clientSeed(7, 63)).toBe(7063);
  });
});

describe('MixedClient', () => {
  test('the same seed draws the same operations; another seed others', () => {
    const operations = (seed: number) =>
      drive(clientOf(seed), 500, processed).map((record) => record.operation);
    expect(operations(1001)).toEqual(operations(1001));
    expect(operations(1002)).not.toEqual(operations(1001));
  });

  test('draws the operations at their shares, and contests one refund in four', () => {
    const steps = 20_000;
    const counts = new Map<string, number>();
    for (const { operation } of drive(clientOf(1000), steps, processed)) {
      const kind = operation.type === 'contested' ? 'REFUND' : kindOf(operation);
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
      if (operation.type === 'contested') {
        counts.set('contested', (counts.get('contested') ?? 0) + 1);
      }
    }
    const share = (kind: string) => (counts.get(kind) ?? 0) / steps;
    expect(Math.abs(share('BET') - 0.45)).toBeLessThan(0.015);
    expect(Math.abs(share('WIN') - 0.15)).toBeLessThan(0.015);
    expect(Math.abs(share('REFUND') - 0.1)).toBeLessThan(0.015);
    expect(Math.abs(share('replay') - 0.2)).toBeLessThan(0.015);
    expect(Math.abs(share('conflict') - 0.1)).toBeLessThan(0.015);
    const contested = (counts.get('contested') ?? 0) / (counts.get('REFUND') ?? 1);
    expect(Math.abs(contested - 0.25)).toBeLessThan(0.03);
  });

  test('sends only new BETs and WINs while nothing was answered', () => {
    const kinds = new Set(
      drive(clientOf(1000), 300, () => unavailable).map((record) => kindOf(record.operation)),
    );
    expect([...kinds].sort()).toEqual(['BET', 'WIN']);
  });

  test('every new transaction has its own provider id and key', () => {
    const sent = drive(clientOf(1003), 2000, processed).flatMap((record) =>
      newTransactionsOf(record.operation),
    );
    expect(new Set(sent.map((t) => t.externalTransactionId)).size).toBe(sent.length);
    expect(new Set(sent.map((t) => t.key)).size).toBe(sent.length);
  });

  test('refunds only BETs it saw PROCESSED, each once, in their wallet and at their amount', () => {
    let bets = 0;
    const decide = (transaction: MixedTransaction): TransactionAnswer => {
      if (transaction.kind !== 'BET') {
        return processed(transaction);
      }
      bets += 1;
      return bets % 2 === 0
        ? processed(transaction)
        : result(transaction.externalTransactionId, 'REJECTED', '0.00', {
            failureCode: 'INSUFFICIENT_FUNDS',
          });
    };
    const records = drive(clientOf(1004), 3000, decide);
    const processedBets = new Map<string, MixedTransaction>();
    for (const { operation, answers } of records) {
      if (operation.type === 'new' && operation.transaction.kind === 'BET') {
        if (answers[0]?.status === 200) {
          processedBets.set(operation.transaction.externalTransactionId, operation.transaction);
        }
      }
    }
    const reverted: string[] = [];
    for (const { operation } of records) {
      const refunds = newTransactionsOf(operation).filter((t) => t.kind === 'REFUND');
      if (refunds.length === 0) {
        continue;
      }
      const [refund] = refunds;
      const bet = processedBets.get(refund?.referenceExternalTransactionId ?? '');
      expect(bet).toBeDefined();
      for (const each of refunds) {
        expect(each.referenceExternalTransactionId).toBe(bet?.externalTransactionId);
        expect(each.walletId).toBe(bet?.walletId ?? '');
        expect(each.amount).toBe(bet?.amount ?? '');
      }
      reverted.push(bet?.externalTransactionId ?? '');
    }
    expect(reverted.length).toBeGreaterThan(100);
    expect(new Set(reverted).size).toBe(reverted.length);
  });

  test('replays and conflicts reuse only keys answered with 200 or 422; a conflict changes the amount', () => {
    let sent = 0;
    const lost = new Set<string>();
    const decide = (transaction: MixedTransaction): TransactionAnswer => {
      sent += 1;
      if (sent % 3 === 0) {
        lost.add(transaction.externalTransactionId);
        return sent % 2 === 0 ? unavailable : noResponse;
      }
      return processed(transaction);
    };
    let repeats = 0;
    for (const { operation } of drive(clientOf(1005), 3000, decide)) {
      if (operation.type !== 'replay' && operation.type !== 'conflict') {
        continue;
      }
      repeats += 1;
      expect(lost.has(operation.original.transaction.externalTransactionId)).toBe(false);
      expect([200, 422]).toContain(operation.original.answer.status);
      if (operation.type === 'conflict') {
        expect(operation.amount).not.toBe(operation.original.transaction.amount);
      }
    }
    expect(repeats).toBeGreaterThan(500);
  });
});

describe('sendOperation', () => {
  interface Received {
    readonly key: string | null;
    readonly body: JsonBody;
  }
  const servers: ReturnType<typeof Bun.serve>[] = [];
  afterAll(() => {
    for (const server of servers) {
      server.stop(true);
    }
  });

  /** A server that keeps the key and body of every request; `held` delays each answer. */
  function recordingServer(held: () => Promise<void> = async () => {}) {
    const received: Received[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        received.push({
          key: request.headers.get('idempotency-key'),
          body: (await request.json()) as JsonBody,
        });
        await held();
        return Response.json({ transactionId: 'tx', status: 'PROCESSED', idempotentReplay: false });
      },
    });
    servers.push(server);
    return { received, baseUrl: `http://127.0.0.1:${server.port}` };
  }

  const wallet: LoadWallet = { id: 'w1', playerId: 'load-run-1', initialBalance: '200.00' };
  const bet: MixedTransaction = {
    key: 'load-run:mixed-1-32-1-0-0',
    externalTransactionId: 'mixed-1-32-1-0-0',
    walletId: 'w1',
    kind: 'BET',
    amount: '5.00',
  };
  const refund = (sequence: number): MixedTransaction => ({
    key: `load-run:mixed-1-32-1-0-${sequence}`,
    externalTransactionId: `mixed-1-32-1-0-${sequence}`,
    walletId: 'w1',
    kind: 'REFUND',
    amount: '5.00',
    referenceExternalTransactionId: bet.externalTransactionId,
  });

  test('a replay sends the same key and body to the other instance; a conflict another amount', async () => {
    const own = recordingServer();
    const other = recordingServer();
    const target = {
      providerId: 'load-run',
      wallets: new Map([[wallet.id, wallet]]),
      baseUrl: own.baseUrl,
      otherBaseUrl: other.baseUrl,
    };
    const first = await sendOperation(target, { type: 'new', transaction: bet });
    const original = { transaction: bet, answer: first.answers[0] ?? noResponse };
    await sendOperation(target, { type: 'replay', original });
    await sendOperation(target, { type: 'conflict', original, amount: '6.00' });

    expect(own.received).toEqual([
      {
        key: bet.key,
        body: {
          providerId: 'load-run',
          externalTransactionId: bet.externalTransactionId,
          playerId: wallet.playerId,
          walletId: wallet.id,
          roundId: 'round-mixed',
          gameId: 'game-load',
          kind: 'BET',
          money: { amount: '5.00', currency: 'BRL' },
        },
      },
    ]);
    const [replay, conflict] = other.received;
    expect(replay).toEqual(own.received[0] as Received);
    expect(conflict?.key).toBe(bet.key);
    expect(conflict?.body).toEqual({
      ...(own.received[0]?.body ?? {}),
      money: { amount: '6.00', currency: 'BRL' },
    });
  });

  test('a contested refund sends both requests at once, one to each instance', async () => {
    // Neither server answers before both requests are in: sent one after the other, the first
    // would never be answered.
    let arrived = 0;
    const waiting: (() => void)[] = [];
    const untilBoth = async () => {
      arrived += 1;
      if (arrived < 2) {
        await new Promise<void>((resolve) => waiting.push(resolve));
      }
      for (const release of waiting.splice(0)) {
        release();
      }
    };
    const own = recordingServer(untilBoth);
    const other = recordingServer(untilBoth);
    const record = await sendOperation(
      {
        providerId: 'load-run',
        wallets: new Map([[wallet.id, wallet]]),
        baseUrl: own.baseUrl,
        otherBaseUrl: other.baseUrl,
      },
      { type: 'contested', transactions: [refund(1), refund(2)] },
    );
    expect(record.answers.map((answer) => answer.status)).toEqual([200, 200]);
    expect(own.received.map((r) => r.key)).toEqual([refund(1).key]);
    expect(other.received.map((r) => r.key)).toEqual([refund(2).key]);
    for (const { body } of [...own.received, ...other.received]) {
      expect(body.referenceExternalTransactionId).toBe(bet.externalTransactionId);
      expect(body.kind).toBe('REFUND');
      expect(body.money).toEqual({ amount: '5.00', currency: 'BRL' });
    }
  });
});

describe('operationRecordOf', () => {
  test('of a contested refund, the answer least expected', () => {
    const applied = result('p1', 'PROCESSED', '207.00');
    const reversed = result('p2', 'REJECTED', '207.00', {
      failureCode: 'REFERENCE_ALREADY_REVERSED',
    });
    expect(operationRecordOf([applied, reversed])).toEqual({
      status: 422,
      code: 'REFERENCE_ALREADY_REVERSED',
    });
    expect(operationRecordOf([reversed, unavailable])).toEqual({
      status: 503,
      code: 'TEMPORARILY_UNAVAILABLE',
    });
    expect(operationRecordOf([applied])).toEqual({ status: 200 });
  });
});

// ---- the oracle, on a fixed sequence -----------------------------------------------------------

const WALLETS: LoadWallet[] = [
  { id: 'w0', playerId: 'p0', initialBalance: '200.00' },
  { id: 'w1', playerId: 'p1', initialBalance: '200.00' },
];

const transaction = (
  id: string,
  kind: MixedKind,
  walletId: string,
  amount: string,
  reference?: string,
): MixedTransaction => ({
  key: `load:${id}`,
  externalTransactionId: id,
  walletId,
  kind,
  amount,
  ...(reference === undefined ? {} : { referenceExternalTransactionId: reference }),
});

const betA = transaction('a', 'BET', 'w0', '20.00');
const betDeclined = transaction('declined', 'BET', 'w0', '5.00');
const win = transaction('win', 'WIN', 'w1', '7.00');
const refundA = transaction('refund-a', 'REFUND', 'w0', '20.00', 'a');
const betB = transaction('b', 'BET', 'w1', '1.00');
const pairFirst = transaction('pair-1', 'REFUND', 'w1', '1.00', 'b');
const pairSecond = transaction('pair-2', 'REFUND', 'w1', '1.00', 'b');
const betLost = transaction('lost', 'BET', 'w1', '1.00');
const betNever = transaction('never', 'BET', 'w1', '1.00');

const answerA = result('a', 'PROCESSED', '180.00');
const answerWin = result('win', 'PROCESSED', '207.00');
const applied = result('pair-1', 'PROCESSED', '207.00');
const alreadyReversed = result('pair-2', 'REJECTED', '207.00', {
  failureCode: 'REFERENCE_ALREADY_REVERSED',
});

/** What a correct server answers, with the answers of some records, by index, replaced. */
function fixture(changes: Readonly<Record<number, readonly TransactionAnswer[]>> = {}) {
  const records: MixedRecord[] = [
    { operation: { type: 'new', transaction: betA }, answers: [answerA] },
    {
      operation: { type: 'new', transaction: betDeclined },
      answers: [result('declined', 'REJECTED', '180.00', { failureCode: 'INSUFFICIENT_FUNDS' })],
    },
    { operation: { type: 'new', transaction: win }, answers: [answerWin] },
    {
      operation: { type: 'new', transaction: refundA },
      answers: [result('refund-a', 'PROCESSED', '200.00')],
    },
    {
      operation: { type: 'new', transaction: betB },
      answers: [result('b', 'PROCESSED', '206.00')],
    },
    {
      operation: { type: 'contested', transactions: [pairFirst, pairSecond] },
      answers: [applied, alreadyReversed],
    },
    {
      operation: { type: 'replay', original: { transaction: betA, answer: answerA } },
      answers: [result('a', 'PROCESSED', '180.00', { replay: true })],
    },
    {
      operation: {
        type: 'conflict',
        original: { transaction: win, answer: answerWin },
        amount: '8.00',
      },
      answers: [keyConflict],
    },
    { operation: { type: 'new', transaction: betLost }, answers: [unavailable] },
    { operation: { type: 'new', transaction: betNever }, answers: [noResponse] },
  ];
  for (const [index, answers] of Object.entries(changes)) {
    const record = records[Number(index)];
    if (record !== undefined) {
      records[Number(index)] = { operation: record.operation, answers };
    }
  }
  const resolved = new Map<string, ResolvedOutcome>([
    ['lost', { found: true, transactionId: 'tx-lost', status: 'PROCESSED' }],
    ['never', { found: false }],
  ]);
  const row = (t: MixedTransaction, status: string, failureCode: string | null = null) =>
    ({
      id: `tx-${t.externalTransactionId}`,
      idempotencyKey: t.key,
      externalTransactionId: t.externalTransactionId,
      walletId: t.walletId,
      kind: t.kind,
      status,
      failureCode,
      amount: t.amount,
    }) satisfies StoredTransaction;
  const stored: StoredTransaction[] = [
    row(betA, 'PROCESSED'),
    row(betDeclined, 'REJECTED', 'INSUFFICIENT_FUNDS'),
    row(win, 'PROCESSED'),
    row(refundA, 'PROCESSED'),
    row(betB, 'PROCESSED'),
    row(pairFirst, 'PROCESSED'),
    row(pairSecond, 'REJECTED', 'REFERENCE_ALREADY_REVERSED'),
    row(betLost, 'PROCESSED'),
  ];
  return { records, resolved, stored };
}

const REPLAY = 6;
const CONFLICT = 7;
const PAIR = 5;
const WIN = 2;
const BET_A = 0;

describe('mixed oracle', () => {
  test('expected balances: BETs debit, WINs and REFUNDs credit, replays and conflicts nothing', () => {
    const { records, resolved } = fixture();
    // w0: 200 - 20 (a) + 20 (refund of a); the declined BET moves nothing.
    // w1: 200 + 7 (win) - 1 (b) + 1 (one refund of b) - 1 (lost, looked up as applied).
    expect(expectedBalances(WALLETS, records, resolved)).toEqual(
      new Map([
        ['w0', '200.00'],
        ['w1', '206.00'],
      ]),
    );
  });

  test('every check passes on what a correct server answers', () => {
    const { records, resolved, stored } = fixture();
    expect(answersAsExpected(records, resolved)).toEqual({
      name: 'answers as their operation expects',
      passed: true,
      detail:
        '7 new transactions settled, 0 unlike their kind expects; 0 first answers marked as replays',
    });
    expect(replaysReturnTheOriginal(records)).toEqual({
      name: 'replays return the original',
      passed: true,
      detail: '1 replays compared, 0 differ, 0 without an answer',
    });
    expect(keyConflictsAppliedNothing(records, stored)).toEqual({
      name: 'key conflicts applied nothing',
      passed: true,
      detail:
        '1 conflicts, 0 not answered 409 IDEMPOTENCY_KEY_CONFLICT, 0 without an answer; 0 keys no longer holding the original transaction',
    });
    expect(contestedRefundsOneEach(records, resolved)).toEqual({
      name: 'contested refunds: one applied, one already reversed',
      passed: true,
      detail:
        '1 refunds sent twice at once: 1 with one applied and one rejected as already reversed, 0 otherwise, 0 with a request never stored, 0 unresolved',
    });
  });

  const tampered: [string, TransactionAnswer][] = [
    ['another balance', result('a', 'PROCESSED', '179.00', { replay: true })],
    ['another transaction', result('other', 'PROCESSED', '180.00', { replay: true })],
    ['not marked as a replay', result('a', 'PROCESSED', '180.00')],
    [
      'another status',
      result('a', 'REJECTED', '180.00', { failureCode: 'INSUFFICIENT_FUNDS', replay: true }),
    ],
    ['a conflict', keyConflict],
  ];
  test.each(tampered)('a replay with %s fails', (_, answer) => {
    const { records } = fixture({ [REPLAY]: [answer] });
    expect(replaysReturnTheOriginal(records)).toMatchObject({
      passed: false,
      detail: '1 replays compared, 1 differ, 0 without an answer',
    });
  });

  test('a replay without an answer is counted apart, not as a difference', () => {
    const { records } = fixture();
    const unanswered = records[REPLAY] as MixedRecord;
    records.push({ operation: unanswered.operation, answers: [unavailable] });
    expect(replaysReturnTheOriginal(records)).toMatchObject({
      passed: true,
      detail: '1 replays compared, 0 differ, 1 without an answer',
    });
  });

  test('a check with nothing to look at fails as not exercised', () => {
    const { records, resolved, stored } = fixture({ [REPLAY]: [unavailable] });
    expect(replaysReturnTheOriginal(records)).toEqual({
      name: 'replays return the original',
      passed: false,
      detail: 'not exercised: 0 replays compared, 0 differ, 1 without an answer',
    });
    const onlyNew = records.filter(
      (record) => record.operation.type === 'new' && record.operation.transaction.kind === 'BET',
    );
    expect(keyConflictsAppliedNothing(onlyNew, stored)).toMatchObject({
      passed: false,
      detail: expect.stringMatching(/^not exercised: 0 conflicts/),
    });
    expect(contestedRefundsOneEach(onlyNew, resolved)).toMatchObject({
      passed: false,
      detail: expect.stringMatching(/^not exercised: 0 refunds sent twice at once/),
    });
    expect(answersAsExpected([], resolved)).toMatchObject({
      passed: false,
      detail: expect.stringMatching(/^not exercised: 0 new transactions settled/),
    });
  });

  test('a refund applied twice fails the pair, though the sums agree with it', () => {
    const { records, resolved } = fixture({
      [PAIR]: [applied, result('pair-2', 'PROCESSED', '208.00')],
    });
    expect(contestedRefundsOneEach(records, resolved)).toMatchObject({
      passed: false,
      detail:
        '1 refunds sent twice at once: 0 with one applied and one rejected as already reversed, 1 otherwise, 0 with a request never stored, 0 unresolved',
    });
    // The client saw both applied, so its own sums expect both: only the pair check sees it.
    expect(expectedBalances(WALLETS, records, resolved).get('w1')).toBe('207.00');
  });

  test('a pair whose lookup failed fails; one never stored is counted apart', () => {
    const unresolved = fixture({ [PAIR]: [applied, unavailable] });
    expect(contestedRefundsOneEach(unresolved.records, unresolved.resolved).passed).toBe(false);

    const never = fixture({ [PAIR]: [applied, noResponse] });
    never.resolved.set('pair-2', { found: false });
    expect(contestedRefundsOneEach(never.records, never.resolved)).toMatchObject({
      passed: true,
      detail:
        '1 refunds sent twice at once: 0 with one applied and one rejected as already reversed, 0 otherwise, 1 with a request never stored, 0 unresolved',
    });

    const rejectedAlone = fixture({ [PAIR]: [noResponse, alreadyReversed] });
    rejectedAlone.resolved.set('pair-1', { found: false });
    expect(contestedRefundsOneEach(rejectedAlone.records, rejectedAlone.resolved).passed).toBe(
      false,
    );
  });

  test('a key conflict answered or stored as a new transaction fails', () => {
    const answered = fixture({ [CONFLICT]: [result('win', 'PROCESSED', '208.00')] });
    expect(keyConflictsAppliedNothing(answered.records, answered.stored).passed).toBe(false);

    const overwritten = fixture();
    const stored = overwritten.stored.map((row) =>
      row.idempotencyKey === win.key ? { ...row, amount: '8.00' } : row,
    );
    expect(keyConflictsAppliedNothing(overwritten.records, stored)).toMatchObject({
      passed: false,
      detail:
        '1 conflicts, 0 not answered 409 IDEMPOTENCY_KEY_CONFLICT, 0 without an answer; 1 keys no longer holding the original transaction',
    });

    const lost = fixture({ [CONFLICT]: [unavailable] });
    expect(keyConflictsAppliedNothing(lost.records, lost.stored)).toMatchObject({
      passed: true,
      detail:
        '1 conflicts, 0 not answered 409 IDEMPOTENCY_KEY_CONFLICT, 1 without an answer; 0 keys no longer holding the original transaction',
    });
  });

  const unlike: [string, number, TransactionAnswer][] = [
    [
      'a WIN rejected',
      WIN,
      result('win', 'REJECTED', '200.00', { failureCode: 'PLAYER_MISMATCH' }),
    ],
    ['a new BET answered 409', BET_A, keyConflict],
    [
      'a BET rejected for another reason',
      BET_A,
      result('a', 'REJECTED', '200.00', { failureCode: 'REFERENCE_NOT_FOUND' }),
    ],
    [
      'a first answer marked as replay',
      BET_A,
      result('a', 'PROCESSED', '180.00', { replay: true }),
    ],
  ];
  test.each(unlike)('%s fails the expectations of its operation', (_, index, answer) => {
    const { records, resolved } = fixture({ [index]: [answer] });
    expect(answersAsExpected(records, resolved).passed).toBe(false);
  });

  test('an unknown outcome looked up as declined for insufficient funds is expected', () => {
    const { records, resolved } = fixture();
    resolved.set('lost', {
      found: true,
      transactionId: 'tx-lost',
      status: 'REJECTED',
      failureCode: 'INSUFFICIENT_FUNDS',
    });
    expect(answersAsExpected(records, resolved).passed).toBe(true);
    expect(expectedBalances(WALLETS, records, resolved).get('w1')).toBe('207.00');
  });
});

describe('operationSucceeded', () => {
  const { records } = fixture();

  test('every operation of a correct server is the success it expects', () => {
    const outcomes = records.map((record) => operationSucceeded(record));
    // The last two are a 503 and no answer: never a success, whatever they did.
    expect(outcomes).toEqual([true, true, true, true, true, true, true, true, false, false]);
  });

  test('a contested refund needs one applied and one already reversed, in either order', () => {
    const pair = records[PAIR] as MixedRecord;
    const swapped = { operation: pair.operation, answers: [alreadyReversed, applied] };
    expect(operationSucceeded(swapped)).toBe(true);
    expect(operationSucceeded({ operation: pair.operation, answers: [applied, applied] })).toBe(
      false,
    );
  });

  test('a replay that differs from its original and a conflict answered 200 are failures', () => {
    const replay = records[REPLAY] as MixedRecord;
    expect(
      operationSucceeded({
        operation: replay.operation,
        answers: [result('a', 'PROCESSED', '179.00', { replay: true })],
      }),
    ).toBe(false);
    const conflict = records[CONFLICT] as MixedRecord;
    expect(
      operationSucceeded({
        operation: conflict.operation,
        answers: [result('win', 'PROCESSED', '208.00')],
      }),
    ).toBe(false);
  });

  test('the loop record of a contested refund says it sent two requests', () => {
    expect(loopRecordOf(records[PAIR] as MixedRecord)).toEqual({
      status: 422,
      code: 'REFERENCE_ALREADY_REVERSED',
      succeeded: true,
      requests: 2,
    });
    expect(loopRecordOf(records[BET_A] as MixedRecord)).toEqual({
      status: 200,
      succeeded: true,
      requests: 1,
    });
  });
});

describe('the answers the oracle compares carry what was sent', () => {
  test('kind, wallet and amount of each new transaction', () => {
    const { records } = fixture();
    const [first] = sentTransactionsOf(records);
    expect(first?.answer.sent).toEqual({ kind: 'BET', walletId: 'w0', amount: '20.00' });
  });
});
