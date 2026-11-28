import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import type { WalletRow } from '../../src/wallet/infrastructure/persistence/wallet.record.ts';
import { CURRENCY, GAME, IDEMPOTENCY_KEY, PROVIDER, ROUND } from '../integration/api/support.ts';
import { type OutboxRow, outboxRows } from '../integration/outbox/support.ts';
import { newId, openWallet, walletBalances } from '../integration/support/fixtures.ts';
import { markSensitiveAmount, markSensitiveText } from '../integration/support/log-hygiene.ts';
import { pollUntil } from '../integration/support/poll.ts';
import type {
  HeldCall,
  Hold,
  HoldRule,
  HoldTurn,
  SqsCall,
  SqsProxy,
} from '../integration/support/proxies.ts';
import { expectFinalConsistency } from './support/final-consistency.ts';
import { type Instance, killAllInstances } from './support/instances.ts';
import { createProcessEnv, type ProcessEnv } from './support/process-env.ts';

// The scenario of section 11 with real processes: PostgreSQL commits, the process dies before the
// event is published, another instance takes over, the event is published, and a duplicate
// publish stays harmless. The outbox publisher sends a batch with its claim (FOR UPDATE SKIP
// LOCKED) still open and commits only after the broker answers, so the test stops the batch at the
// instance's SQS proxy and kills the process by SIGKILL: (a) before the broker sees the batch;
// (b) after the broker accepted it and before the publisher learns it, so it never commits.
//
// The wallets are opened by SQL, which writes no outbox row: the first batch is the bet's events.
// With three publishers running, two that claim at the same moment may split the bet's two rows
// between them (SKIP LOCKED): the batch held then has part of the events, and the other part is
// published and confirmed by another instance. Both are legitimate, and (b) checks either.

setDefaultTimeout(120_000);

const INSTANCES = ['instance-1', 'instance-2', 'instance-3'];
/** Half the 10 s deadline of an SQS call: past it, the caller may give the held call up alive. */
const KILL_WITHIN_MS = 5_000;
/** The publisher of each instance looks for due rows every 500 ms. */
const HELD_TIMEOUT_MS = 15_000;
const HELD_INTERVAL_MS = 5;
/** Starting an instance takes about 0.4 s and its publisher claims within 0.5 s. */
const PUBLISHED_TIMEOUT_MS = 20_000;
const PUBLISHED_INTERVAL_MS = 25;
const CALLER_GONE_TIMEOUT_MS = 5_000;
const CALLER_GONE_INTERVAL_MS = 10;
const BET_EVENTS = ['WagerTransactionProcessed', 'WalletBalanceChanged'];

let env: ProcessEnv;

beforeAll(async () => {
  env = await createProcessEnv();
});

afterAll(async () => {
  try {
    await env?.close();
  } finally {
    await killAllInstances();
  }
});

/** A call held at a proxy, and when the proxy took it. */
interface Taken {
  readonly held: HeldCall;
  /** performance.now() at the moment the proxy took the call. */
  readonly heldAt: number;
  /** True once the caller's connection went away. */
  callerGone(): boolean;
}

interface Bet {
  readonly externalTransactionId: string;
  readonly key: string;
  readonly body: Record<string, unknown>;
}

interface Entry {
  readonly id: string;
  readonly body: string;
}

interface Accepted {
  readonly id: string;
  readonly md5: unknown;
}

function running(name: string): Instance {
  const instance = env.instances.get(name);
  if (instance === undefined || !instance.running) {
    throw new Error(`${name} is not running`);
  }
  return instance;
}

function proxyOf(name: string): SqsProxy {
  const proxy = env.proxies.get(name);
  if (proxy === undefined) {
    throw new Error(`no proxy for ${name}`);
  }
  return proxy;
}

/** Starts every one of the three instances that is not running. */
async function startMissing(): Promise<void> {
  // Every start settles before this resolves, so none is still retrying when afterAll cleans up.
  const results = await Promise.allSettled(
    INSTANCES.filter((name) => !env.instances.get(name)?.running).map((name) => env.start(name)),
  );
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  if (failure !== undefined) {
    throw failure.reason;
  }
}

function batchRule(when: HoldRule['when']): HoldRule {
  return { action: 'SendMessageBatch', when, queueName: env.queues.names.events };
}

/**
 * holdFirst that can also be disarmed: the first call matching `rule` on any of the proxies is
 * held, and cancel() disarms the rest, so a test that fails before any call matched cannot hold a
 * call of the next one.
 */
function armHoldFirst(proxies: Iterable<SqsProxy>, rule: HoldRule): Hold {
  const turn: HoldTurn = { taken: false };
  const holds = [...proxies].map((proxy) => proxy.hold(rule, turn));
  if (holds.length === 0) {
    throw new Error('no proxy to hold a call at');
  }
  return {
    held: Promise.race(holds.map((hold) => hold.held)),
    cancel: () => {
      for (const hold of holds) {
        hold.cancel();
      }
    },
  };
}

function takenWithin(hold: Hold, description: string): Promise<Taken> {
  let taken: Taken | undefined;
  void hold.held.then((held) => {
    let gone = false;
    void held.callerGone.then(() => {
      gone = true;
    });
    taken = { held, heldAt: performance.now(), callerGone: () => gone };
  });
  return pollUntil(description, async () => taken, {
    timeoutMs: HELD_TIMEOUT_MS,
    intervalMs: HELD_INTERVAL_MS,
  });
}

/**
 * Kills the instance whose proxy holds the call, at once. Its SQS client gives a call up after
 * 10 s while alive, and a publisher that sees its batch fail records a retry and commits: the test
 * fails if the kill comes later than half of that, or after the caller already went away.
 */
async function killAtOnce(instance: Instance, taken: Taken): Promise<void> {
  expect(instance.name).toBe(taken.held.instance);
  expect({ callerGone: taken.callerGone() }).toEqual({ callerGone: false });
  expect(performance.now() - taken.heldAt).toBeLessThan(KILL_WITHIN_MS);
  await instance.kill();
  // The exit by SIGKILL proves the death; the held call's connection going away does not.
  expect(await instance.exited).toBe(137);
  await pollUntil(
    'the connection of the held call closed',
    async () => (taken.callerGone() ? true : undefined),
    { timeoutMs: CALLER_GONE_TIMEOUT_MS, intervalMs: CALLER_GONE_INTERVAL_MS },
  );
}

function betOn(wallet: WalletRow, amount: string): Bet {
  const externalTransactionId = `ext-${newId()}`;
  const key = `${PROVIDER}:${externalTransactionId}`;
  markSensitiveText(key);
  // The amount of the bet and the balance it leaves in the wallet.
  markSensitiveAmount(amount, '90.00');
  return {
    externalTransactionId,
    key,
    body: {
      providerId: PROVIDER,
      externalTransactionId,
      playerId: wallet.playerId,
      walletId: wallet.id,
      roundId: ROUND,
      gameId: GAME,
      kind: 'BET',
      money: { amount, currency: CURRENCY },
    },
  };
}

/** Step 1: a BET of 10.00 through the instance, answered once PostgreSQL committed it. */
async function commitBet(through: string, wallet: WalletRow): Promise<{ bet: Bet; id: string }> {
  const bet = betOn(wallet, '10.00');
  const response = await env
    .api(through)
    .post('/wagering/transactions', bet.body, { [IDEMPOTENCY_KEY]: bet.key });
  expect({
    status: response.status,
    outcome: response.body.status,
    balance: response.body.balance,
    idempotentReplay: response.body.idempotentReplay,
  }).toEqual({
    status: 200,
    outcome: 'PROCESSED',
    balance: { amount: '90.00', currency: CURRENCY },
    idempotentReplay: false,
  });
  return { bet, id: String(response.body.transactionId) };
}

/** The outbox rows of the bet: its own event and the balance change of its wallet. */
async function eventsOfBet(transactionId: string, walletId: string): Promise<OutboxRow[]> {
  return (await outboxRows(env.db)).filter(
    (row) => row.aggregateId === transactionId || row.aggregateId === walletId,
  );
}

/**
 * The commit is in the database: the transaction PROCESSED with its debit, the balance equal to
 * the ledger, and the bet's events in the outbox, none of them published yet but `published`.
 */
async function expectCommitted(
  transactionId: string,
  walletId: string,
  published: readonly string[] = [],
): Promise<OutboxRow[]> {
  const transactions = await env.db.sql<{ status: string; debits: number }>(
    `SELECT t.status,
            (SELECT count(*)::integer FROM wallet_ledger_entries e
              WHERE e.transaction_id = t.id AND e.direction = 'DEBIT') AS debits
       FROM wager_transactions t
      WHERE t.id = ?`,
    [transactionId],
  );
  const { stored, reconstructed } = await walletBalances(env.db, walletId);
  const rows = await eventsOfBet(transactionId, walletId);
  expect({
    transactions,
    stored,
    reconstructed,
    events: rows.map((row) => row.eventType).sort(),
    published: sorted(rows.filter((row) => row.publishedAt !== null).map((row) => row.id)),
  }).toEqual({
    transactions: [{ status: 'PROCESSED', debits: 1 }],
    stored: '90.00',
    reconstructed: '90.00',
    events: BET_EVENTS,
    published: sorted(published),
  });
  return rows;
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

async function expectNothingToPublish(): Promise<void> {
  const [row] = await env.db.sql<{ pending: number }>(
    'SELECT count(*)::integer AS pending FROM outbox_messages WHERE published_at IS NULL',
  );
  expect(row?.pending).toBe(0);
}

/** Step 4: every one of the rows marked published by some instance. */
async function waitForPublished(
  ids: readonly string[],
  description = 'every event of the bet published',
): Promise<void> {
  if (ids.length === 0) {
    return;
  }
  await pollUntil(
    description,
    async () => {
      const [row] = await env.db.sql<{ pending: number }>(
        `SELECT count(*)::integer AS pending FROM outbox_messages
          WHERE published_at IS NULL AND id IN (${ids.map(() => '?').join(', ')})`,
        ids,
      );
      return row?.pending === 0 ? true : undefined;
    },
    { timeoutMs: PUBLISHED_TIMEOUT_MS, intervalMs: PUBLISHED_INTERVAL_MS },
  );
}

/** The SendMessageBatch calls to the file's events queue that this proxy saw. */
function batchesOf(proxy: SqsProxy): SqsCall[] {
  return proxy
    .callsOf('SendMessageBatch')
    .filter((call) => String(call.input.QueueUrl).endsWith(`/${env.queues.names.events}`));
}

function entriesOf(call: SqsCall): Entry[] {
  const entries = call.input.Entries;
  if (!Array.isArray(entries)) {
    return [];
  }
  return entries.flatMap((entry: unknown) => {
    const { Id, MessageBody } = (entry ?? {}) as Record<string, unknown>;
    return typeof Id === 'string' && typeof MessageBody === 'string'
      ? [{ id: Id, body: MessageBody }]
      : [];
  });
}

/** The entries the broker accepted, from its answer; none for a call it never answered. */
function acceptedOf(call: SqsCall): Accepted[] {
  const successful = call.response?.Successful;
  if (!Array.isArray(successful)) {
    return [];
  }
  return successful.flatMap((entry: unknown) => {
    const { Id, MD5OfMessageBody } = (entry ?? {}) as Record<string, unknown>;
    return typeof Id === 'string' ? [{ id: Id, md5: MD5OfMessageBody }] : [];
  });
}

function md5Of(text: string): string {
  return new Bun.CryptoHasher('md5').update(text).digest('hex');
}

/**
 * Every entry these calls sent for the rows carries the row's payload, compared as objects (jsonb
 * does not keep the key order), and the broker stored each accepted entry with that same body (the
 * MD5 it computed). A failure shows only event ids: a body carries the player and the amounts.
 */
function expectPayloadsSent(calls: readonly SqsCall[], rows: readonly OutboxRow[]): void {
  const payloads = new Map(rows.map((row) => [row.id, row.payload]));
  const differing: string[] = [];
  const storedOtherwise: string[] = [];
  for (const call of calls) {
    const entries = entriesOf(call).filter((entry) => payloads.has(entry.id));
    for (const entry of entries) {
      if (!Bun.deepEquals(JSON.parse(entry.body), payloads.get(entry.id))) {
        differing.push(entry.id);
      }
    }
    for (const accepted of acceptedOf(call)) {
      const entry = entries.find((candidate) => candidate.id === accepted.id);
      if (entry !== undefined && accepted.md5 !== md5Of(entry.body)) {
        storedOtherwise.push(accepted.id);
      }
    }
  }
  expect({ differing, storedOtherwise }).toEqual({ differing: [], storedOtherwise: [] });
}

const sorted = (ids: readonly string[]): string[] => [...ids].sort();

describe('commit, the publisher dies, another instance takes over, the event is published, a duplicate stays harmless', () => {
  it('(a) killed before publishing: the broker saw nothing, and another instance publishes every event once', async () => {
    const first = await env.start('instance-1');
    const { wallet } = await openWallet(env.db, { balance: '100.00' });
    await expectNothingToPublish();
    // Armed before the bet: the publisher looks for due rows every 500 ms.
    const hold = proxyOf('instance-1').hold(batchRule('before-forward'));
    try {
      const { bet, id } = await commitBet('instance-1', wallet);
      const taken = await takenWithin(hold, 'the batch of the bet held before the broker');
      const rows = await expectCommitted(id, wallet.id);
      const ids = rows.map((row) => row.id);
      // The held batch is the bet's events, and the broker has seen none of them.
      expect(sorted(entriesOf(taken.held.call).map((entry) => entry.id))).toEqual(sorted(ids));
      expect(await env.queues.counts('events')).toEqual({ visible: 0, notVisible: 0 });
      await killAtOnce(first, taken);

      // Step 2: dead before publishing. Its one batch never reached the broker, and the death
      // rolled its claim back: nothing left the database and nothing is marked.
      expect(batchesOf(proxyOf('instance-1')).map((call) => call.status)).toEqual([undefined]);
      expect(await env.queues.counts('events')).toEqual({ visible: 0, notVisible: 0 });
      expect((await eventsOfBet(id, wallet.id)).filter((row) => row.publishedAt !== null)).toEqual(
        [],
      );

      // Steps 3 and 4: another instance takes the rows over and publishes them.
      await env.start('instance-2');
      await waitForPublished(ids);

      // Step 5: each event once on the queue, with the body of its outbox row.
      const batches = batchesOf(proxyOf('instance-2'));
      const accepted = batches.flatMap(acceptedOf).map((entry) => entry.id);
      expect(ids.filter((eventId) => !accepted.includes(eventId))).toEqual([]);
      expectPayloadsSent([taken.held.call, ...batches], rows);
      expect(await env.queues.counts('events')).toEqual({ visible: ids.length, notVisible: 0 });
      await expectFinalConsistency(env, {
        appliedMessageIds: [],
        transactions: [{ providerId: PROVIDER, externalTransactionId: bet.externalTransactionId }],
        balances: { [wallet.id]: '90.00' },
      });
    } finally {
      hold.cancel();
    }
  });

  it('(b) killed after the broker accepted the batch and before the commit: another instance sends the same ids again, and the queue keeps one copy of each', async () => {
    await startMissing();
    const { wallet } = await openWallet(env.db, { balance: '100.00' });
    await expectNothingToPublish();
    expect(await env.queues.counts('events')).toEqual({ visible: 0, notVisible: 0 });
    // Armed before the bet on the three publishers: whichever claims the rows first is held.
    const hold = armHoldFirst(env.proxies.values(), batchRule('after-forward'));
    try {
      const { bet, id } = await commitBet('instance-2', wallet);
      const taken = await takenWithin(hold, 'the answer to the batch of the bet held');
      const holder = running(taken.held.instance);
      const sent = entriesOf(taken.held.call).map((entry) => entry.id);
      // Published: the broker accepted every entry of the held batch.
      expect(taken.held.call.status).toBe(200);
      expect(sorted(acceptedOf(taken.held.call).map((entry) => entry.id))).toEqual(sorted(sent));
      // The held batch is the bet's events, or part of them when another publisher claimed the
      // rest at the same moment; that rest goes out and is confirmed meanwhile.
      const ids = (await eventsOfBet(id, wallet.id)).map((row) => row.id);
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.filter((eventId) => !ids.includes(eventId))).toEqual([]);
      const rest = ids.filter((eventId) => !sent.includes(eventId));
      await waitForPublished(rest, 'the events outside the held batch published');
      // Not confirmed: the holder keeps its claim open, so the rows it holds are still pending.
      const rows = await expectCommitted(id, wallet.id, rest);
      expect(await env.queues.counts('events')).toEqual({ visible: ids.length, notVisible: 0 });
      // The open claim keeps every other publisher out: its rows are locked, so a claim skips them.
      expect(await unlockedRows(sent)).toEqual([]);
      await killAtOnce(holder, taken);

      // Steps 3 and 4: PostgreSQL rolled the dead claim back and unlocked its rows (the publisher
      // that takes them over may lock them again for a moment); another instance claims them.
      await pollUntil(
        'every row of the dead claim unlocked',
        async () => ((await unlockedRows(sent)).length === sent.length ? true : undefined),
        { timeoutMs: PUBLISHED_TIMEOUT_MS, intervalMs: PUBLISHED_INTERVAL_MS },
      );
      await waitForPublished(ids);

      // Step 5: the duplicate happened. The ids of the held batch went out again through another
      // instance's proxy and were accepted (and the rest went out there once), and the queue
      // still holds one message per event.
      const resent = INSTANCES.filter((name) => name !== holder.name).flatMap((name) =>
        batchesOf(proxyOf(name)),
      );
      const acceptedAgain = resent.flatMap(acceptedOf).map((entry) => entry.id);
      expect(ids.filter((eventId) => !acceptedAgain.includes(eventId))).toEqual([]);
      expectPayloadsSent([taken.held.call, ...resent], rows);
      expect(await env.queues.counts('events')).toEqual({ visible: ids.length, notVisible: 0 });
      await expectFinalConsistency(env, {
        appliedMessageIds: [],
        transactions: [{ providerId: PROVIDER, externalTransactionId: bet.externalTransactionId }],
        balances: { [wallet.id]: '90.00' },
      });
    } finally {
      hold.cancel();
    }
  });
});
