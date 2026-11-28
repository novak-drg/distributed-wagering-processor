import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import {
  CURRENCY,
  GAME,
  holdWalletLocks,
  IDEMPOTENCY_KEY,
  PROVIDER,
  ROUND,
} from '../integration/api/support.ts';
import { newId, openWallet } from '../integration/support/fixtures.ts';
import { markSensitiveAmount, markSensitiveText } from '../integration/support/log-hygiene.ts';
import { pollUntil } from '../integration/support/poll.ts';
import { holdFirst, type SqsProxy } from '../integration/support/proxies.ts';
import { wagerMessage } from '../integration/support/wager-messages.ts';
import { waitForWaitersFrom } from './support/database-sessions.ts';
import { expectFinalConsistency } from './support/final-consistency.ts';
import { type Instance, killAllInstances, SIGNALS_ARE_DELIVERED } from './support/instances.ts';
import { createProcessEnv, type ProcessEnv } from './support/process-env.ts';

// The harness of the process tests and the platform facts it rests on: real instances of the
// application, each behind its own SQS proxy, seen through their logs, their database sessions
// and the queues. If the SDK stops speaking the JSON protocol, the first test fails.

setDefaultTimeout(120_000);

/** Half the 10 s deadline of an SQS call: past it, the caller may give up the held call alive. */
const KILL_WITHIN_MS = 5_000;
/** How long a session of an instance waits for a row lock before it fails. */
const LOCK_TIMEOUT_MS = 5_000;
/** Sends of one request, the first one included, when the answer is a 503. */
const MAX_ATTEMPTS = 3;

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

/** The running instance of that name, started if there is none. */
async function running(name: string): Promise<Instance> {
  const current = env.instances.get(name);
  return current?.running ? current : env.start(name);
}

function proxyOf(name: string): SqsProxy {
  const proxy = env.proxies.get(name);
  if (proxy === undefined) {
    throw new Error(`no proxy for ${name}`);
  }
  return proxy;
}

describe('an instance', () => {
  it('reaches the SQS emulator through its proxy, which recognises every call by its x-amz-target', async () => {
    const instance = await running('instance-1');
    const proxy = proxyOf('instance-1');

    await pollUntil(
      'a GetQueueUrl and a ReceiveMessage through the proxy',
      async () => {
        const actions = new Set(proxy.calls.map((call) => call.action));
        return actions.has('GetQueueUrl') && actions.has('ReceiveMessage') ? true : undefined;
      },
      { timeoutMs: 10_000, intervalMs: 25 },
    );

    // Each call carried "AmazonSQS.<Operation>": anything else would show a dot, or nothing.
    expect(proxy.calls.filter((call) => !/^[A-Z][A-Za-z]+$/.test(call.action))).toEqual([]);
    // MiniStack answers with the host it was called on, and every later call names the queue.
    const lookup = proxy
      .callsOf('GetQueueUrl')
      .find((call) => call.input.QueueName === env.queues.names.queue);
    expect(lookup?.status).toBe(200);
    expect(new URL(String(lookup?.response?.QueueUrl)).host).toBe(new URL(proxy.url).host);
    const [receive] = proxy.callsOf('ReceiveMessage');
    expect(String(receive?.input.QueueUrl).endsWith(`/${env.queues.names.queue}`)).toBe(true);
    expect(instance.withMessage('application listening')).toHaveLength(1);
  });

  it('tags its database sessions with its name', async () => {
    await running('instance-1');

    const sessions = await pollUntil(
      'a session of instance-1 in pg_stat_activity',
      async () => {
        const [row] = await env.db.sql<{ sessions: number }>(
          `SELECT count(*)::integer AS sessions FROM pg_stat_activity
            WHERE datname = current_database() AND application_name = 'instance-1'`,
        );
        return row !== undefined && row.sessions > 0 ? row.sessions : undefined;
      },
      { timeoutMs: 10_000, intervalMs: 25 },
    );

    expect(sessions).toBeGreaterThan(0);
  });
});

// Measured on Linux: Bun's kill('SIGTERM') reaches the child's handlers; NestJS runs the shutdown
// hooks and then the application exits with 0 (an abrupt end by the signal would be 143). An idle
// instance takes up to the consumer's long poll (5 s) to stop.
describe.skipIf(!SIGNALS_ARE_DELIVERED)('SIGTERM, where signals are delivered', () => {
  it('stops the workers, runs the shutdown hooks and exits with 0', async () => {
    const instance = await env.start('instance-2');

    const startedAt = performance.now();
    const code = await instance.terminate();
    const tookMs = performance.now() - startedAt;

    expect(code).toBe(0);
    expect(tookMs).toBeLessThan(15_000);
    const messages = instance.logs.map((record) => record.msg);
    const stopping = messages.indexOf('workers stopping');
    const stopped = messages.indexOf('workers stopped');
    const hook = messages.indexOf('shutdown hook executed');
    expect(stopping).toBeGreaterThanOrEqual(0);
    expect(stopped).toBeGreaterThan(stopping);
    expect(hook).toBeGreaterThan(stopped);
    expect(
      instance
        .withMessage('worker stopped')
        .map((record) => record.worker)
        .sort(),
    ).toEqual(['outbox-publisher', 'pending-references', 'queue-consumer']);
    expect(instance.withMessage('shutdown hook executed')[0]?.signal).toBe('SIGTERM');
    expect(instance.stderr()).toBe('');
    expect(instance.rawStdout).toEqual([]);
  });
});

// Measured on Windows: Bun's kill('SIGTERM') ends the child at once (TerminateProcess), runs no
// handler and still reports exit 143, so terminate() refuses to run there. The graceful stop is
// checked on Linux, in CI.
describe.skipIf(SIGNALS_ARE_DELIVERED)('SIGTERM on Windows', () => {
  it('ends the process at once, without any shutdown hook, with 143', async () => {
    const instance = await env.start('instance-2');
    expect(() => instance.terminate()).toThrow();

    const startedAt = performance.now();
    instance.subprocess.kill('SIGTERM');
    const code = await instance.exited;
    const tookMs = performance.now() - startedAt;

    expect(code).toBe(143);
    // Milliseconds when it ends at once; the missing shutdown lines below rule out a graceful stop,
    // which may wait up to the consumer's 5 s long poll.
    expect(tookMs).toBeLessThan(5_000);
    expect(instance.withMessage('workers stopping')).toEqual([]);
    expect(instance.withMessage('shutdown hook executed')).toEqual([]);
  });
});

describe('a held call', () => {
  it('keeps a handled message in flight while its delete is held, until the instance dies', async () => {
    const instance = await running('instance-1');
    // instance-1 is the only consumer: whatever it holds, it was the one that handled it.
    expect(env.instances.get('instance-2')?.running ?? false).toBe(false);
    // The long poll that the dead instance-2 left open could still take the message.
    await env.waitForCallsOfDeadInstances();
    const { wallet } = await openWallet(env.db, { balance: '100.00' });
    markSensitiveAmount('10.00', '90.00');
    const message = wagerMessage(wallet, { data: { money: { amount: '10.00', currency: 'BRL' } } });
    const held = holdFirst(env.proxies.values(), {
      action: 'DeleteMessage',
      when: 'before-forward',
      queueName: env.queues.names.queue,
    });

    await env.queues.send(JSON.stringify(message), { groupId: wallet.id });
    const { instance: holder, proxy, call, callerGone } = await held;
    const heldAt = performance.now();
    let gone = false;
    void callerGone.then(() => {
      gone = true;
    });

    expect(holder).toBe('instance-1');
    const body = proxy.bodyOfReceipt(String(call.input.ReceiptHandle));
    expect(JSON.parse(body ?? '{}').messageId).toBe(message.messageId);
    // A delete is sent only after the commit, and the line of the message only after the delete.
    const [inbox] = await env.db.sql<{ processed: boolean }>(
      'SELECT processed_at IS NOT NULL AS processed FROM inbox_messages WHERE message_id = ?',
      [message.messageId],
    );
    expect(inbox?.processed).toBe(true);
    expect(await env.queues.counts('queue')).toEqual({ visible: 0, notVisible: 1 });
    expect(instance.withMessage('queue message handled')).toEqual([]);
    expect(gone).toBe(false);
    expect(performance.now() - heldAt).toBeLessThan(KILL_WITHIN_MS);

    await instance.kill();
    await pollUntil('the caller of the held delete gone', async () => (gone ? true : undefined), {
      timeoutMs: 5_000,
      intervalMs: 10,
    });
    expect(await instance.exited).toBe(137);

    // Once its visibility ends the message comes back to another instance, which acks it as a
    // duplicate: the debit happened once.
    const next = await env.start('instance-2');
    const handled = await next.waitForLog(
      'the message handled again',
      (record) => record.msg === 'queue message handled' && record.messageId === message.messageId,
      20_000,
    );
    expect(handled).toMatchObject({
      receiveCount: 2,
      disposition: 'ACK',
      reason: 'DUPLICATE_DELIVERY',
    });
    const report = await expectFinalConsistency(env, {
      appliedMessageIds: [message.messageId],
      transactions: [
        {
          providerId: message.data.providerId,
          externalTransactionId: message.data.externalTransactionId,
        },
      ],
      balances: { [wallet.id]: '90.00' },
    });
    expect(report.wallets).toBe(1);
    expect(report.events).toBeGreaterThan(0);
    // The instance that never died in the middle of a write wrote nothing else.
    expect(next.stderr()).toBe('');
    expect(next.rawStdout).toEqual([]);
  });
});

describe('the wait for lock waiters', () => {
  it('with a bet sent to instance-1 alone, resolves for instance-1 and fails within its deadline for instance-1 and instance-2', async () => {
    await running('instance-1');
    await running('instance-2');
    const { wallet } = await openWallet(env.db, { balance: '100.00' });
    const externalTransactionId = `ext-${newId()}`;
    markSensitiveText(`${PROVIDER}:${externalTransactionId}`);
    // The stake and the balance it leaves.
    markSensitiveAmount('10.00', '90.00');
    const body = {
      providerId: PROVIDER,
      externalTransactionId,
      playerId: wallet.playerId,
      walletId: wallet.id,
      roundId: ROUND,
      gameId: GAME,
      kind: 'BET',
      money: { amount: '10.00', currency: CURRENCY },
    };

    const holder = await holdWalletLocks(env.db.orm, [wallet.id]);
    const send = () =>
      env.api('instance-1').post('/wagering/transactions', body, {
        [IDEMPOTENCY_KEY]: `${PROVIDER}:${externalTransactionId}`,
      });
    const answer = send();
    // Awaited below; a failure that comes first is not an unhandled rejection.
    answer.catch(() => {});
    let tookMs = 0;
    try {
      expect(await waitForWaitersFrom(env.db, holder.pid, ['instance-1'])).toEqual({
        'instance-1': 1,
      });

      const startedAt = performance.now();
      const both = waitForWaitersFrom(env.db, holder.pid, ['instance-1', 'instance-2']);
      await expect(both).rejects.toThrow('last seen: instance-1: 1');
      tookMs = performance.now() - startedAt;
      // The bet still waits: what failed the wait is instance-2, not the waiter going away.
      expect(await waitForWaitersFrom(env.db, holder.pid, ['instance-1'])).toEqual({
        'instance-1': 1,
      });
    } finally {
      await holder.release();
    }

    // The wait gives up before a waiting session would reach its own lock timeout.
    expect(tookMs).toBeLessThan(LOCK_TIMEOUT_MS);
    // On a slow machine the bet may wait out the lock timeout before the lock is released and
    // answer 503: that means no outcome, and resending with the same key is safe and immediate.
    let response = await answer;
    for (let attempt = 1; response.status === 503 && attempt < MAX_ATTEMPTS; attempt += 1) {
      response = await send();
    }
    expect({
      status: response.status,
      outcome: response.body.status,
      balance: response.body.balance,
    }).toEqual({
      status: 200,
      outcome: 'PROCESSED',
      balance: { amount: '90.00', currency: CURRENCY },
    });
    await expectFinalConsistency(env, {
      appliedMessageIds: [],
      transactions: [{ providerId: PROVIDER, externalTransactionId }],
      balances: { [wallet.id]: '90.00' },
    });
  });
});
