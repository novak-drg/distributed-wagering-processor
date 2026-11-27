import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { SendMessageBatchCommand } from '@aws-sdk/client-sqs';
import { WAGER_TRANSACTIONS_CONSUMER } from '../../src/wagering/messaging/wager-transaction-message.handler.ts';
import type { LogRecord } from '../integration/support/app-factory.ts';
import { newId } from '../integration/support/fixtures.ts';
import { markSensitiveAmount, markSensitiveText } from '../integration/support/log-hygiene.ts';
import { pollUntil } from '../integration/support/poll.ts';
import type {
  HeldCall,
  Hold,
  HoldRule,
  HoldTurn,
  SqsProxy,
} from '../integration/support/proxies.ts';
import { type WagerMessage, wagerMessage } from '../integration/support/wager-messages.ts';
import { expectFinalConsistency } from './support/final-consistency.ts';
import { type Instance, killAllInstances } from './support/instances.ts';
import { createProcessEnv, type ProcessEnv } from './support/process-env.ts';

// Section 13, concurrency item 5, with real processes: a worker killed after the commit and before
// the ack. Three instances consume the same queue; the first delete (the ack) any of them sends is
// held at its SQS proxy before it reaches the broker, and that instance is killed by SIGKILL. A
// consumer deletes a message only after the use case committed, so the death falls exactly between
// the commit and the ack. The message comes back to another instance, which acks it as a duplicate.

setDefaultTimeout(120_000);

const INSTANCES = ['instance-1', 'instance-2', 'instance-3'];
const CURRENCY = 'BRL';
/** Half the 10 s deadline of an SQS call: past it, the caller may give the held call up alive. */
const KILL_WITHIN_MS = 5_000;
/** A long poll takes a message as soon as it arrives, and handling it takes milliseconds. */
const HELD_TIMEOUT_MS = 15_000;
const HELD_INTERVAL_MS = 5;
/** The 5 s visibility of the file's queue, plus room for a long poll to take the message back. */
const REDELIVERY_TIMEOUT_MS = 15_000;
const LOG_INTERVAL_MS = 25;
const CALLER_GONE_TIMEOUT_MS = 5_000;
const CALLER_GONE_INTERVAL_MS = 10;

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

interface WalletRef {
  readonly id: string;
  readonly playerId: string;
}

/** A call held at a proxy, and when the proxy took it. */
interface Taken {
  readonly held: HeldCall;
  /** performance.now() at the moment the proxy took the call. */
  readonly heldAt: number;
  /** True once the caller's connection went away. */
  callerGone(): boolean;
}

function running(name: string): Instance {
  const instance = env.instances.get(name);
  if (instance === undefined || !instance.running) {
    throw new Error(`${name} is not running`);
  }
  return instance;
}

/** Starts every one of the three instances that is not running; resolves with the three. */
async function startMissing(): Promise<Instance[]> {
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
  return INSTANCES.map(running);
}

/** The ack of a message of the file's wager queue, held before the broker sees it. */
function ackRule(): HoldRule {
  return { action: 'DeleteMessage', when: 'before-forward', queueName: env.queues.names.queue };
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
 * 10 s while alive, so the test fails if the kill comes later than half of that, or after the
 * caller already went away: either way the death would no longer be at the held point.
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

async function openWalletThrough(instance: Instance, balance: string): Promise<WalletRef> {
  const playerId = `player-${newId()}`;
  markSensitiveText(playerId);
  markSensitiveAmount(balance);
  const response = await env.api(instance.name).post('/wallets', {
    playerId,
    initialBalance: { amount: balance, currency: CURRENCY },
  });
  expect(response.status).toBe(201);
  return { id: String(response.body.id), playerId: String(response.body.playerId) };
}

function betOf(wallet: WalletRef, amount: string): WagerMessage {
  return wagerMessage(wallet, { data: { money: { amount, currency: CURRENCY } } });
}

/** The messageId of the message whose delete is held, from the receive that delivered it. */
function messageIdOf(held: HeldCall): unknown {
  const body = held.proxy.bodyOfReceipt(String(held.call.input.ReceiptHandle));
  return body === undefined ? undefined : (JSON.parse(body) as { messageId?: unknown }).messageId;
}

/** Receives of this proxy's instance that the broker has not answered yet. */
function receivesOpen(proxy: SqsProxy): number {
  return proxy.waitingOnBroker().filter((call) => call.action === 'ReceiveMessage').length;
}

function handledLines(instance: Instance, messageId: string): LogRecord[] {
  return instance
    .withMessage('queue message handled')
    .filter((record) => record.messageId === messageId);
}

/** The use case committed the message: inbox processed, the transaction PROCESSED, one debit. */
async function expectCommitted(message: WagerMessage): Promise<void> {
  const [inbox] = await env.db.sql<{ processed: boolean }>(
    `SELECT processed_at IS NOT NULL AS processed FROM inbox_messages
      WHERE consumer_name = ? AND message_id = ?`,
    [WAGER_TRANSACTIONS_CONSUMER, message.messageId],
  );
  const transactions = await env.db.sql<{ status: string; debits: number }>(
    `SELECT t.status,
            (SELECT count(*)::integer FROM wallet_ledger_entries e
              WHERE e.transaction_id = t.id AND e.direction = 'DEBIT') AS debits
       FROM wager_transactions t
      WHERE t.provider_id = ? AND t.external_transaction_id = ?`,
    [message.data.providerId, message.data.externalTransactionId],
  );
  expect({ inboxProcessed: inbox?.processed ?? false, transactions }).toEqual({
    inboxProcessed: true,
    transactions: [{ status: 'PROCESSED', debits: 1 }],
  });
}

/** The `queue message handled` line of this message from any instance but `dead`. */
function handledElsewhere(
  messageId: string,
  dead: Instance,
): Promise<{ instance: Instance; record: LogRecord }> {
  return pollUntil(
    'the message handled again by another instance',
    async () => {
      for (const instance of env.started) {
        const [record] = instance === dead ? [] : handledLines(instance, messageId);
        if (record !== undefined) {
          return { instance, record };
        }
      }
      return undefined;
    },
    { timeoutMs: REDELIVERY_TIMEOUT_MS, intervalMs: LOG_INTERVAL_MS },
  );
}

/** One SendMessageBatch for all of them, each in a group of its own, so one receive can take several. */
async function sendTogether(messages: readonly WagerMessage[], wallet: WalletRef): Promise<void> {
  const { Successful, Failed } = await env.queues.client.send(
    new SendMessageBatchCommand({
      QueueUrl: env.queues.urls.queue,
      Entries: messages.map((message, index) => ({
        Id: String(index),
        MessageBody: JSON.stringify(message),
        MessageGroupId: `${wallet.id}-${index}`,
        MessageDeduplicationId: message.messageId,
      })),
    }),
  );
  expect({ sent: Successful?.length ?? 0, failed: Failed ?? [] }).toEqual({
    sent: messages.length,
    failed: [],
  });
}

/** DEBIT entries of each BET transaction of the wallet. */
async function debitsPerBet(walletId: string): Promise<number[]> {
  const rows = await env.db.sql<{ debits: number }>(
    `SELECT (SELECT count(*)::integer FROM wallet_ledger_entries e
              WHERE e.transaction_id = t.id AND e.direction = 'DEBIT') AS debits
       FROM wager_transactions t
      WHERE t.wallet_id = ? AND t.kind = 'BET'`,
    [walletId],
  );
  return rows.map((row) => row.debits);
}

describe('a worker killed after the commit and before the ack', () => {
  it('leaves its message to come back to another instance, which acks it as a duplicate: one debit', async () => {
    const [first] = await startMissing();
    if (first === undefined) {
      throw new Error('no instance started');
    }
    // A long poll that a killed instance left open could still take the message.
    await env.waitForCallsOfDeadInstances();
    const wallet = await openWalletThrough(first, '100.00');
    const message = betOf(wallet, '10.00');
    markSensitiveAmount('90.00');
    const hold = armHoldFirst(env.proxies.values(), ackRule());
    try {
      const brokerMessageId = await env.queues.send(JSON.stringify(message), {
        groupId: wallet.id,
      });
      const taken = await takenWithin(hold, 'the delete of the message held');
      const holder = running(taken.held.instance);
      expect(messageIdOf(taken.held)).toBe(message.messageId);
      // A delete goes out only once the use case committed: the message is applied, and stays so.
      await expectCommitted(message);
      // Until the held delete answers, the holder's consumer does not receive again, so nothing of
      // the queue can reach the dying process.
      expect(receivesOpen(taken.held.proxy)).toBe(0);
      await killAtOnce(holder, taken);

      // The line of a message is written once its delete answered: never, for the dead process.
      expect(handledLines(holder, message.messageId)).toEqual([]);
      await env.waitForCallsOfDeadInstances();
      const again = await handledElsewhere(message.messageId, holder);
      expect(again.record).toMatchObject({
        brokerMessageId,
        messageId: message.messageId,
        receiveCount: 2,
        disposition: 'ACK',
        reason: 'DUPLICATE_DELIVERY',
      });
      await expectCommitted(message);
      const view = await env.api(again.instance.name).get(`/wallets/${wallet.id}`);
      expect({ status: view.status, balance: view.body.balance }).toEqual({
        status: 200,
        balance: { amount: '90.00', currency: CURRENCY },
      });
      await expectFinalConsistency(env, {
        appliedMessageIds: [message.messageId],
        transactions: [
          {
            providerId: message.data.providerId,
            externalTransactionId: message.data.externalTransactionId,
          },
        ],
        balances: { [wallet.id]: '90.00' },
      });
    } finally {
      hold.cancel();
    }
  });

  it('with ten messages in flight, applies each one once, whatever the dead instance left of its batch', async () => {
    const [first] = await startMissing();
    if (first === undefined) {
      throw new Error('no instance started');
    }
    await env.waitForCallsOfDeadInstances();
    const wallet = await openWalletThrough(first, '100.00');
    const messages = Array.from({ length: 10 }, () => betOf(wallet, '5.00'));
    markSensitiveAmount('50.00');
    const hold = armHoldFirst(env.proxies.values(), ackRule());
    try {
      await sendTogether(messages, wallet);
      const taken = await takenWithin(hold, 'the first delete of the ten messages held');
      const holder = running(taken.held.instance);
      const heldId = messageIdOf(taken.held);
      const heldMessage = messages.find((message) => message.messageId === heldId);
      if (heldMessage === undefined) {
        throw new Error('the held delete is not of one of the ten messages');
      }
      await expectCommitted(heldMessage);
      expect(receivesOpen(taken.held.proxy)).toBe(0);
      // The rest of the holder's batch may be applied and acked, applied and not acked, in the
      // middle of its transaction or waiting for the wallet lock: it dies in whatever state.
      await killAtOnce(holder, taken);

      expect(handledLines(holder, heldMessage.messageId)).toEqual([]);
      await env.waitForCallsOfDeadInstances();
      const again = await handledElsewhere(heldMessage.messageId, holder);
      expect(again.record).toMatchObject({
        receiveCount: 2,
        disposition: 'ACK',
        reason: 'DUPLICATE_DELIVERY',
      });
      await expectFinalConsistency(env, {
        appliedMessageIds: messages.map((message) => message.messageId),
        transactions: messages.map((message) => ({
          providerId: message.data.providerId,
          externalTransactionId: message.data.externalTransactionId,
        })),
        balances: { [wallet.id]: '50.00' },
      });
      // Each of the ten moved the balance exactly once.
      expect(await debitsPerBet(wallet.id)).toEqual(messages.map(() => 1));
    } finally {
      hold.cancel();
    }
  });
});
