import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { Money, type MoneyProps } from '../../src/shared/money.ts';
import {
  type ApiResponse,
  GAME,
  holdWalletLocks,
  IDEMPOTENCY_KEY,
  interleave,
  type JsonBody,
  money,
  PROVIDER,
  ROUND,
  type WalletView,
} from '../integration/api/support.ts';
import { newId } from '../integration/support/fixtures.ts';
import { markSensitiveAmount, markSensitiveText } from '../integration/support/log-hygiene.ts';
import { pollUntil } from '../integration/support/poll.ts';
import type {
  HeldCall,
  Hold,
  HoldRule,
  HoldTurn,
  SqsCall,
} from '../integration/support/proxies.ts';
import { wagerMessage } from '../integration/support/wager-messages.ts';
import { expectWalletIntact } from '../integration/wagering-application/support.ts';
import { waitForWaitersFrom } from './support/database-sessions.ts';
import { expectFinalConsistency, type FinalExpectations } from './support/final-consistency.ts';
import { killAllInstances } from './support/instances.ts';
import { createProcessEnv, type ProcessEnv } from './support/process-env.ts';

// Three real application processes on one database and one set of queues, each behind its own SQS
// proxy, each running the API, the queue consumer, the outbox publisher and the reference worker.
// Every race is proven by PostgreSQL: the test holds the wallet rows locked from a session of its
// own, sends the load, and waits until pg_stat_activity shows sessions of each expected instance
// (by application_name) waiting for a lock, one of them blocked by the holder, before it lets go.
// Nothing sleeps to force an order.

setDefaultTimeout(120_000);

const INSTANCES = ['instance-1', 'instance-2', 'instance-3'] as const;

/** The same request this many times, in turn on the three instances: 17, 17 and 16 of them. */
const SAME_BET_TIMES = 50;
/** 15 per instance, below the 20 connections of each instance's pool. */
const CONTENDED_BETS = 45;
const DISTINCT_WALLETS = 9;
const BETS_PER_WALLET = 5;
const QUEUED_MESSAGES = 30;

const QUEUE_DRAINED_TIMEOUT_MS = 30_000;
const QUEUE_DRAINED_INTERVAL_MS = 50;

/** The publisher of each instance looks for due rows every 500 ms. */
const HELD_TIMEOUT_MS = 15_000;
const HELD_INTERVAL_MS = 5;
/**
 * How long the other instances get to publish while a batch is held: half the 10 s deadline of an
 * SQS call, so a slow run fails at that step and the held batch is still released in time, instead
 * of its publisher giving it up and sending its events again under the check of the whole file.
 */
const RELEASE_WITHIN_MS = 5_000;
const PUBLISHED_TIMEOUT_MS = 20_000;
const PUBLISHED_INTERVAL_MS = 25;

/** Log levels of a line that tells of a failure: a lock timeout, a 5xx, a queue call that failed. */
const FAILURE_LEVELS = new Set(['warn', 'error', 'fatal']);

let env: ProcessEnv;
/** How many lines each instance had written when the scenarios began. */
const linesBeforeScenarios = new Map<string, number>();

beforeAll(async () => {
  env = await createProcessEnv();
  // Every start settles before the hook ends, so none is still retrying when afterAll cleans up.
  const results = await Promise.allSettled(INSTANCES.map((name) => env.start(name)));
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  if (failure !== undefined) {
    throw failure.reason;
  }
  for (const instance of env.started) {
    linesBeforeScenarios.set(instance.name, instance.logs.length);
  }
});

afterAll(async () => {
  try {
    await env?.close();
  } finally {
    await killAllInstances();
  }
});

/** The instances in turn: 0 is instance-1, 1 is instance-2, 2 is instance-3, 3 is instance-1... */
function inTurn(index: number): string {
  return INSTANCES[index % INSTANCES.length] ?? INSTANCES[0];
}

// ---- what each scenario must leave behind ----------------------------------------------------

interface ScenarioExpectations {
  readonly appliedMessageIds: string[];
  readonly transactions: { providerId: string; externalTransactionId: string }[];
  readonly balances: Record<string, string>;
}

/** Every scenario's expectations, checked again together at the end of the file. */
const scenarios: ScenarioExpectations[] = [];

function scenarioExpectations(): ScenarioExpectations {
  const expectations: ScenarioExpectations = {
    appliedMessageIds: [],
    transactions: [],
    balances: {},
  };
  scenarios.push(expectations);
  return expectations;
}

function fileExpectations(): FinalExpectations {
  return {
    appliedMessageIds: scenarios.flatMap((scenario) => scenario.appliedMessageIds),
    transactions: scenarios.flatMap((scenario) => scenario.transactions),
    balances: Object.assign({}, ...scenarios.map((scenario) => scenario.balances)),
  };
}

// ---- HTTP ------------------------------------------------------------------------------------

interface Bet {
  readonly key: string;
  readonly body: JsonBody;
}

/** POST /wallets with a new player on that instance; the wallet must end at `finalBalance`. */
async function openWalletOn(
  instance: string,
  balance: string,
  finalBalance: string,
  expectations: ScenarioExpectations,
): Promise<WalletView> {
  const playerId = `player-${newId()}`;
  markSensitiveText(playerId);
  markSensitiveAmount(balance, finalBalance);
  const response = await env.api(instance).post('/wallets', {
    playerId,
    initialBalance: money(balance),
  });
  expect(response.status).toBe(201);
  const wallet = response.body as unknown as WalletView;
  expectations.balances[wallet.id] = finalBalance;
  return wallet;
}

/** A BET with a new external id and the key "{providerId}:{externalTransactionId}". */
function betOn(wallet: WalletView, amount: string, expectations: ScenarioExpectations): Bet {
  const externalTransactionId = `ext-${newId()}`;
  const key = `${PROVIDER}:${externalTransactionId}`;
  markSensitiveText(key);
  markSensitiveAmount(amount);
  expectations.transactions.push({ providerId: PROVIDER, externalTransactionId });
  return {
    key,
    body: {
      providerId: PROVIDER,
      externalTransactionId,
      playerId: wallet.playerId,
      walletId: wallet.id,
      roundId: ROUND,
      gameId: GAME,
      kind: 'BET',
      money: money(amount),
    },
  };
}

function submitTo(instance: string, bet: Bet): Promise<ApiResponse> {
  return env.api(instance).post('/wagering/transactions', bet.body, { [IDEMPOTENCY_KEY]: bet.key });
}

/** Balance and version of the wallet, as GET /wallets/:id on that instance answers them. */
async function walletOn(instance: string, walletId: string): Promise<JsonBody> {
  const response = await env.api(instance).get(`/wallets/${walletId}`);
  expect(response.status).toBe(200);
  return { balance: response.body.balance, version: response.body.version };
}

interface ResultSummary {
  httpStatus: number;
  transactionId: unknown;
  status: unknown;
  failureCode: unknown;
  balance: unknown;
  idempotentReplay: unknown;
}

function summary(response: ApiResponse): ResultSummary {
  return {
    httpStatus: response.status,
    transactionId: response.body.transactionId,
    status: response.body.status,
    failureCode: response.body.failureCode,
    balance: response.body.balance,
    idempotentReplay: response.body.idempotentReplay,
  };
}

function balanceOf(response: ApiResponse): string | undefined {
  return (response.body.balance as MoneyProps | undefined)?.amount;
}

/** The balance after each of `count` debits of `amount` from `opening`, in order. */
function balancesAfterDebits(opening: string, amount: string, count: number): string[] {
  const debit = Money.from(money(amount));
  const balances: string[] = [];
  let balance = Money.from(money(opening));
  for (let index = 0; index < count; index += 1) {
    balance = balance.subtract(debit);
    balances.push(balance.toJSON().amount);
  }
  markSensitiveAmount(opening, amount, ...balances);
  return balances;
}

// ---- what the database holds -----------------------------------------------------------------

async function debitsOf(walletId: string): Promise<number> {
  const [row] = await env.db.sql<{ count: number }>(
    `SELECT count(*)::integer AS count FROM wallet_ledger_entries
      WHERE wallet_id = ? AND direction = 'DEBIT'`,
    [walletId],
  );
  return row?.count ?? -1;
}

/** Status and failure code of the provider transactions of a wallet (OPENING left out), sorted. */
async function outcomesOf(walletId: string): Promise<string[]> {
  const rows = await env.db.sql<{ status: string; failure_code: string | null }>(
    `SELECT status, failure_code FROM wager_transactions
      WHERE wallet_id = ? AND kind <> 'OPENING'`,
    [walletId],
  );
  return rows.map((row) => `${row.status} ${row.failure_code ?? '-'}`).sort();
}

// ---- overlap ---------------------------------------------------------------------------------

/**
 * Holds the wallet rows locked, starts the load, waits until sessions of every one of `instances`
 * wait for a lock (one blocked by the holder), then releases and resolves with what the load
 * resolved with.
 */
async function underLock<T>(
  walletIds: readonly string[],
  instances: readonly string[],
  load: () => Promise<T>,
): Promise<T> {
  const holder = await holdWalletLocks(env.db.orm, walletIds);
  let running: Promise<T> | undefined;
  try {
    running = load();
    // Awaited below; when the wait fails first, the load still ends once the lock is gone.
    running.catch(() => {});
    await waitForWaitersFrom(env.db, holder.pid, instances);
  } finally {
    await holder.release();
  }
  return running;
}

// ---- the scenarios ---------------------------------------------------------------------------

describe('three or more application processes at once, on one database and one set of queues', () => {
  it('operations racing for one balance: of two bets of 80.00 on 100.00 sent to two instances, one is processed and one rejected, with a single debit', async () => {
    const expectations = scenarioExpectations();
    const wallet = await openWalletOn('instance-1', '100.00', '20.00', expectations);
    const first = betOn(wallet, '80.00', expectations);
    const second = betOn(wallet, '80.00', expectations);

    const results = await underLock([wallet.id], ['instance-2', 'instance-3'], () =>
      Promise.all([submitTo('instance-2', first), submitTo('instance-3', second)]),
    );

    expect(results.map(summary).sort((left, right) => left.httpStatus - right.httpStatus)).toEqual([
      {
        httpStatus: 200,
        transactionId: expect.any(String),
        status: 'PROCESSED',
        failureCode: undefined,
        balance: money('20.00'),
        idempotentReplay: false,
      },
      {
        httpStatus: 422,
        transactionId: expect.any(String),
        status: 'REJECTED',
        failureCode: 'INSUFFICIENT_FUNDS',
        balance: money('20.00'),
        idempotentReplay: false,
      },
    ]);
    expect(await outcomesOf(wallet.id)).toEqual(['PROCESSED -', 'REJECTED INSUFFICIENT_FUNDS']);
    expect(await debitsOf(wallet.id)).toBe(1);
    expect(await walletOn('instance-1', wallet.id)).toEqual({
      balance: money('20.00'),
      version: 2,
    });

    // Each one sent again, in parallel, to the instance that did not answer it: the same body,
    // now as a replay, and nothing more debited.
    const replays = await Promise.all([
      submitTo('instance-3', first),
      submitTo('instance-2', second),
    ]);
    expect(replays.map((replay) => ({ status: replay.status, body: replay.body }))).toEqual(
      results.map((original) => ({
        status: original.status,
        body: { ...original.body, idempotentReplay: true },
      })),
    );
    expect(await debitsOf(wallet.id)).toBe(1);
    await expectWalletIntact(env.db, wallet.id);
    await expectFinalConsistency(env, expectations);
  });

  it(`the same bet ${SAME_BET_TIMES} times in parallel, in turn on the three instances: one original, the rest replays, one transaction and a single debit`, async () => {
    const expectations = scenarioExpectations();
    const wallet = await openWalletOn('instance-1', '100.00', '99.00', expectations);
    const bet = betOn(wallet, '1.00', expectations);

    const results = await underLock([wallet.id], INSTANCES, () =>
      Promise.all(
        Array.from({ length: SAME_BET_TIMES }, (_, index) => submitTo(inTurn(index), bet)),
      ),
    );

    expect(results).toHaveLength(SAME_BET_TIMES);
    expect(results.filter((response) => response.status === 503)).toEqual([]);
    expect(new Set(results.map((response) => response.status))).toEqual(new Set([200]));
    expect(results.filter((response) => response.body.idempotentReplay === false)).toHaveLength(1);
    const transactionIds = new Set(results.map((response) => response.body.transactionId));
    expect(transactionIds.size).toBe(1);
    expect(new Set(results.map(balanceOf))).toEqual(new Set(['99.00']));
    expect(await outcomesOf(wallet.id)).toEqual(['PROCESSED -']);
    const [stored] = await env.db.sql<{ id: string }>(
      `SELECT id FROM wager_transactions WHERE wallet_id = ? AND kind <> 'OPENING'`,
      [wallet.id],
    );
    expect(transactionIds).toEqual(new Set([stored?.id]));
    expect(await debitsOf(wallet.id)).toBe(1);
    expect(await walletOn('instance-2', wallet.id)).toEqual({
      balance: money('99.00'),
      version: 2,
    });
    await expectWalletIntact(env.db, wallet.id);
    await expectFinalConsistency(env, expectations);
  });

  it(`a heavily contended wallet: ${CONTENDED_BETS} bets of 2.00 on 60.00 from the three instances, 30 processed one at a time and 15 rejected at 0.00, with an unbroken ledger`, async () => {
    const expectations = scenarioExpectations();
    const wallet = await openWalletOn('instance-2', '60.00', '0.00', expectations);
    const bets = Array.from({ length: CONTENDED_BETS }, () => betOn(wallet, '2.00', expectations));

    const results = await underLock([wallet.id], INSTANCES, () =>
      Promise.all(bets.map((bet, index) => submitTo(inTurn(index), bet))),
    );

    expect(results.filter((response) => response.status >= 500).map(summary)).toEqual([]);
    const processed = results.filter((response) => response.status === 200);
    const rejected = results.filter((response) => response.status === 422);
    expect(processed.map((response) => response.body.status)).toEqual(Array(30).fill('PROCESSED'));
    expect(
      rejected.map((response) => {
        const { transactionId: _, ...rest } = summary(response);
        return rest;
      }),
    ).toEqual(
      Array(15).fill({
        httpStatus: 422,
        status: 'REJECTED',
        failureCode: 'INSUFFICIENT_FUNDS',
        balance: money('0.00'),
        idempotentReplay: false,
      }),
    );
    // Applied one at a time under the lock: every balance from 58.00 down to 0.00, once each.
    expect(processed.map(balanceOf).sort()).toEqual(
      balancesAfterDebits('60.00', '2.00', 30).sort(),
    );
    expect(await debitsOf(wallet.id)).toBe(30);
    // The ledger chain has no gap: contiguous versions, each entry starting where the last ended.
    await expectWalletIntact(env.db, wallet.id);
    expect(await walletOn('instance-3', wallet.id)).toEqual({
      balance: money('0.00'),
      version: 31,
    });
    await expectFinalConsistency(env, expectations);
  });

  it(`distinct wallets in parallel: ${DISTINCT_WALLETS} wallets locked together, each one bet on through an instance other than the previous wallet's, all processed`, async () => {
    const expectations = scenarioExpectations();
    const wallets: WalletView[] = [];
    for (let index = 0; index < DISTINCT_WALLETS; index += 1) {
      wallets.push(await openWalletOn(inTurn(index), '50.00', '45.00', expectations));
    }
    const perWallet = wallets.map((wallet, index) =>
      Array.from({ length: BETS_PER_WALLET }, () => ({
        wallet,
        instance: inTurn(index),
        bet: betOn(wallet, '1.00', expectations),
      })),
    );
    const sent = interleave(perWallet);

    const results = await underLock(
      wallets.map((wallet) => wallet.id),
      INSTANCES,
      () => Promise.all(sent.map(({ instance, bet }) => submitTo(instance, bet))),
    );

    expect(results.filter((response) => response.status !== 200).map(summary)).toEqual([]);
    for (const [index, wallet] of wallets.entries()) {
      const answers = results.filter((_, position) => sent[position]?.wallet === wallet);
      expect(answers.map((response) => response.body.status)).toEqual(
        Array(BETS_PER_WALLET).fill('PROCESSED'),
      );
      expect(answers.map(balanceOf).sort()).toEqual(
        balancesAfterDebits('50.00', '1.00', BETS_PER_WALLET).sort(),
      );
      expect(await debitsOf(wallet.id)).toBe(BETS_PER_WALLET);
      expect(await walletOn(inTurn(index + 1), wallet.id)).toEqual({
        balance: money('45.00'),
        version: BETS_PER_WALLET + 1,
      });
      await expectWalletIntact(env.db, wallet.id);
    }
    await expectFinalConsistency(env, expectations);
  });

  it(`several consumers on one wallet: ${QUEUED_MESSAGES} bets each sent twice to the queue, handled by the three instances, each applied once`, async () => {
    const expectations = scenarioExpectations();
    const wallet = await openWalletOn('instance-1', '100.00', '70.00', expectations);
    const messages = Array.from({ length: QUEUED_MESSAGES }, () =>
      wagerMessage(wallet, { data: { money: money('1.00') } }),
    );
    for (const message of messages) {
      expectations.appliedMessageIds.push(message.messageId);
      expectations.transactions.push({
        providerId: message.data.providerId,
        externalTransactionId: message.data.externalTransactionId,
      });
    }

    // Each message is built once and the same text sent twice, under two deduplication ids, so the
    // broker delivers both copies and only the inbox tells them apart. One group per message: the
    // producer chooses, and the broker's ordering is no part of the guarantee.
    await underLock([wallet.id], INSTANCES, () =>
      Promise.all(
        messages.map(async (message, index) => {
          const body = JSON.stringify(message);
          const groupId = `${wallet.id}:${index}`;
          await env.queues.send(body, { groupId });
          await env.queues.send(body, { groupId });
        }),
      ),
    );

    const ids = new Set(messages.map((message) => message.messageId));
    const handled = () =>
      env.started.flatMap((instance) =>
        instance
          .withMessage('queue message handled')
          .filter((record) => ids.has(String(record.messageId)))
          .map((record) => ({ instance: instance.name, record })),
      );
    await pollUntil(
      'both copies of every message handled and the wager queue empty',
      async () => {
        if (handled().length < 2 * QUEUED_MESSAGES) {
          return undefined;
        }
        const counts = await env.queues.counts('queue');
        return counts.visible === 0 && counts.notVisible === 0 ? true : undefined;
      },
      { timeoutMs: QUEUE_DRAINED_TIMEOUT_MS, intervalMs: QUEUE_DRAINED_INTERVAL_MS },
    );

    const lines = handled();
    const byOutcome: Record<string, number> = {};
    const byMessage = new Map<string, string[]>();
    for (const { record } of lines) {
      const outcome = `${String(record.disposition)} ${String(record.reason)}`;
      byOutcome[outcome] = (byOutcome[outcome] ?? 0) + 1;
      const messageId = String(record.messageId);
      byMessage.set(messageId, [...(byMessage.get(messageId) ?? []), String(record.reason)]);
    }
    expect(byOutcome).toEqual({
      'ACK PROCESSED': QUEUED_MESSAGES,
      'ACK DUPLICATE_DELIVERY': QUEUED_MESSAGES,
    });
    expect([...byMessage.values()].filter((reasons) => reasons.length !== 2)).toEqual([]);
    expect(new Set([...byMessage.values()].map((reasons) => reasons.sort().join(' ')))).toEqual(
      new Set(['DUPLICATE_DELIVERY PROCESSED']),
    );
    // Every instance had sessions waiting on this wallet, so every instance handled copies.
    expect(new Set(lines.map((line) => line.instance))).toEqual(new Set(INSTANCES));

    expect(await debitsOf(wallet.id)).toBe(QUEUED_MESSAGES);
    expect(await walletOn('instance-3', wallet.id)).toEqual({
      balance: money('70.00'),
      version: QUEUED_MESSAGES + 1,
    });
    const [inbox] = await env.db.sql<{ rows: number; processed: number }>(
      `SELECT count(*)::integer AS rows,
              count(*) FILTER (WHERE processed_at IS NOT NULL)::integer AS processed
         FROM inbox_messages WHERE message_id IN (${messages.map(() => '?').join(', ')})`,
      messages.map((message) => message.messageId),
    );
    expect(inbox).toEqual({ rows: QUEUED_MESSAGES, processed: QUEUED_MESSAGES });
    await expectWalletIntact(env.db, wallet.id);
    await expectFinalConsistency(env, expectations);
  });
});

// ---- the outbox publishers of the three, over everything above -------------------------------

function entryIdsOf(call: SqsCall): string[] {
  const entries = call.input.Entries;
  return Array.isArray(entries)
    ? entries.map((entry) => String((entry as Record<string, unknown>).Id))
    : [];
}

function resultIdsOf(call: SqsCall, field: 'Successful' | 'Failed'): string[] {
  const results = call.response?.[field];
  return Array.isArray(results)
    ? results.map((result) => String((result as Record<string, unknown>).Id))
    : [];
}

const sorted = (ids: readonly string[]): string[] => [...ids].sort();

/**
 * The first SendMessageBatch to the events queue that any instance sends, held at its proxy before
 * the broker sees it. cancel() disarms the other proxies, so a test that fails before any batch
 * matched holds nothing later.
 */
function holdFirstBatch(): Hold {
  const rule: HoldRule = {
    action: 'SendMessageBatch',
    when: 'before-forward',
    queueName: env.queues.names.events,
  };
  const turn: HoldTurn = { taken: false };
  const holds = [...env.proxies.values()].map((proxy) => proxy.hold(rule, turn));
  return {
    held: Promise.race(holds.map((hold) => hold.held)),
    cancel: () => {
      for (const hold of holds) {
        hold.cancel();
      }
    },
  };
}

/** A BET through `instance`, answered PROCESSED; the ids of its two outbox events. */
async function committedBet(instance: string, bet: Bet): Promise<string[]> {
  const response = await submitTo(instance, bet);
  expect({ status: response.status, outcome: response.body.status }).toEqual({
    status: 200,
    outcome: 'PROCESSED',
  });
  const rows = await env.db.sql<{ id: string }>(
    `SELECT id FROM outbox_messages WHERE payload -> 'data' ->> 'transactionId' = ?`,
    [String(response.body.transactionId)],
  );
  expect(rows).toHaveLength(2);
  return rows.map((row) => row.id);
}

/** The ones of `ids` still unpublished; every outbox row when `ids` is undefined. */
async function unpublished(ids?: readonly string[]): Promise<string[]> {
  const rows = await env.db.sql<{ id: string }>(
    ids === undefined
      ? 'SELECT id FROM outbox_messages WHERE published_at IS NULL'
      : `SELECT id FROM outbox_messages
          WHERE published_at IS NULL AND id IN (${ids.map(() => '?').join(', ')})`,
    ids === undefined ? [] : [...ids],
  );
  return sorted(rows.map((row) => row.id));
}

function waitForPublished(
  description: string,
  ids?: readonly string[],
  timeoutMs = PUBLISHED_TIMEOUT_MS,
): Promise<true> {
  return pollUntil(
    description,
    async () => ((await unpublished(ids)).length === 0 ? true : undefined),
    { timeoutMs, intervalMs: PUBLISHED_INTERVAL_MS },
  );
}

/**
 * The rows among `ids` that no transaction holds locked, read as a claim reads them (FOR UPDATE
 * SKIP LOCKED) in a short transaction of the test that is rolled back at once.
 */
async function unlockedRows(ids: readonly string[]): Promise<string[]> {
  const em = env.db.orm.em.fork();
  await em.begin();
  try {
    const rows = await em.execute<{ id: string }[]>(
      `SELECT id FROM outbox_messages WHERE id IN (${ids.map(() => '?').join(', ')})
          FOR UPDATE SKIP LOCKED`,
      [...ids],
    );
    return rows.map((row) => row.id);
  } finally {
    await em.rollback();
  }
}

/** For each of `ids`, the instances whose SendMessageBatch to the events queue the broker accepted it from. */
function acceptedFrom(ids: readonly string[]): Record<string, string[]> {
  const senders: Record<string, string[]> = Object.fromEntries(ids.map((id) => [id, []]));
  for (const proxy of env.proxies.values()) {
    for (const call of proxy.callsOf('SendMessageBatch')) {
      if (
        call.status === 200 &&
        String(call.input.QueueUrl).endsWith(`/${env.queues.names.events}`)
      ) {
        for (const id of resultIdsOf(call, 'Successful')) {
          senders[id]?.push(proxy.name);
        }
      }
    }
  }
  return senders;
}

describe('publishers of separate processes at once', () => {
  it('while the batch of one instance is held at its proxy with its claim open, another instance claims the next events and publishes them: disjoint batches, each event once', async () => {
    const expectations = scenarioExpectations();
    const firstWallet = await openWalletOn('instance-1', '100.00', '99.00', expectations);
    const secondWallet = await openWalletOn('instance-2', '100.00', '99.00', expectations);
    // Armed with nothing due, so the batch held is the next bet's.
    await waitForPublished('nothing due before the hold is armed');
    const hold = holdFirstBatch();
    let held: HeldCall | undefined;
    let callerGone = false;
    void hold.held.then((call) => {
      void call.callerGone.then(() => {
        callerGone = true;
      });
      held = call;
    });
    try {
      const firstEvents = await committedBet(
        'instance-1',
        betOn(firstWallet, '1.00', expectations),
      );
      const holder = await pollUntil('a batch of the first bet held', async () => held, {
        timeoutMs: HELD_TIMEOUT_MS,
        intervalMs: HELD_INTERVAL_MS,
      });
      const heldIds = entryIdsOf(holder.call);
      // The held batch is of the first bet (a publisher of another process may have claimed part
      // of it at the same moment), the broker has not seen it, and the claim keeps its rows locked.
      expect(heldIds.length).toBeGreaterThan(0);
      expect(heldIds.filter((id) => !firstEvents.includes(id))).toEqual([]);
      expect(holder.call.status).toBeUndefined();
      expect(await unlockedRows(heldIds)).toEqual([]);

      // The holder's publisher waits on its batch, so publishers of the other processes take the
      // next events, and whatever of the first bet the held batch left, with the claim still open.
      const secondEvents = await committedBet(
        'instance-2',
        betOn(secondWallet, '1.00', expectations),
      );
      const others = [...firstEvents.filter((id) => !heldIds.includes(id)), ...secondEvents];
      await waitForPublished(
        'the events outside the held batch published',
        others,
        RELEASE_WITHIN_MS,
      );
      expect(await unpublished(heldIds)).toEqual(sorted(heldIds));
      expect(await unlockedRows(heldIds)).toEqual([]);
      const othersFrom = acceptedFrom(others);
      expect(
        Object.entries(othersFrom).filter(
          ([, senders]) => senders.length !== 1 || senders.includes(holder.instance),
        ),
      ).toEqual([]);

      // Released while its caller still waits, so its SQS client has not given it up: the holder
      // publishes its batch and commits.
      expect({ callerGone }).toEqual({ callerGone: false });
      holder.release();
      await waitForPublished('the held batch published', heldIds);
      expect(holder.call.status).toBe(200);
      expect(sorted(resultIdsOf(holder.call, 'Successful'))).toEqual(sorted(heldIds));
      expect(Object.values(acceptedFrom(heldIds))).toEqual(heldIds.map(() => [holder.instance]));
      await expectFinalConsistency(env, expectations);
    } finally {
      hold.cancel();
      held?.release();
    }
  });
});

describe('the file as a whole', () => {
  it('two or more publishers over the same outbox, in separate processes: disjoint batches, each event published once, every wallet equal to its ledger', async () => {
    const report = await expectFinalConsistency(env, fileExpectations());

    const eventsQueue = env.queues.names.events;
    const batches = [...env.proxies.values()].flatMap((proxy) =>
      proxy
        .callsOf('SendMessageBatch')
        .filter((call) => String(call.input.QueueUrl).endsWith(`/${eventsQueue}`))
        .map((call) => ({ instance: proxy.name, call })),
    );
    // A failed entry is sent again on purpose, which would put its id in two batches: no call may
    // have failed for the batches to be disjoint by construction.
    expect(
      batches
        .filter(
          ({ call }) =>
            call.status !== 200 ||
            resultIdsOf(call, 'Failed').length > 0 ||
            resultIdsOf(call, 'Successful').sort().join() !== entryIdsOf(call).sort().join(),
        )
        .map(({ instance, call }) => ({
          instance,
          status: call.status,
          failed: resultIdsOf(call, 'Failed').length,
        })),
    ).toEqual([]);

    // Which instances sent each event id: exactly one, once.
    const sentBy = new Map<string, string[]>();
    for (const { instance, call } of batches) {
      for (const id of entryIdsOf(call)) {
        sentBy.set(id, [...(sentBy.get(id) ?? []), instance]);
      }
    }
    expect([...sentBy].filter(([, senders]) => senders.length !== 1)).toEqual([]);
    const outboxIds = (await env.db.sql<{ id: string }>('SELECT id FROM outbox_messages')).map(
      (row) => row.id,
    );
    expect([...sentBy.keys()].sort()).toEqual(outboxIds.sort());
    expect(report.events).toBe(outboxIds.length);
    // The rows were claimed by more than one process, whatever the timing of their polls: the
    // held batch above made sure of it.
    const publishers = new Set([...sentBy.values()].flat());
    expect(publishers.size).toBeGreaterThan(1);

    expect(report.wallets).toBe(Object.keys(fileExpectations().balances).length);
    // No lock timeout, 5xx answer or failed queue call anywhere since the scenarios began, and
    // nothing written outside the JSON log.
    for (const instance of env.started) {
      const failures = instance.logs
        .slice(linesBeforeScenarios.get(instance.name) ?? 0)
        .filter((record) => FAILURE_LEVELS.has(String(record.level)))
        .map((record) => `${String(record.level)} ${String(record.msg)}`);
      expect({
        instance: instance.name,
        running: instance.running,
        failures,
        stderr: instance.stderr(),
      }).toEqual({ instance: instance.name, running: true, failures: [], stderr: '' });
    }
  });
});
