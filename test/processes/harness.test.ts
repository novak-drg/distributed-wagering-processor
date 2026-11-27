import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { openWallet } from '../integration/support/fixtures.ts';
import { pollUntil } from '../integration/support/poll.ts';
import { holdFirst, type SqsProxy } from '../integration/support/proxies.ts';
import { wagerMessage } from '../integration/support/wager-messages.ts';
import { expectFinalConsistency } from './support/final-consistency.ts';
import { type Instance, killAllInstances, SIGNALS_ARE_DELIVERED } from './support/instances.ts';
import { createProcessEnv, type ProcessEnv } from './support/process-env.ts';

// The harness of the process tests and the platform facts it rests on: real instances of the
// application, each behind its own SQS proxy, seen through their logs, their database sessions
// and the queues. If the SDK stops speaking the JSON protocol, the first test fails.

setDefaultTimeout(120_000);

/** Half the 10 s deadline of an SQS call: past it, the caller may give up the held call alive. */
const KILL_WITHIN_MS = 5_000;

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
// hooks and then sends the signal to itself again, so the process still ends by the signal (exit
// 143). Only the log lines tell a graceful stop from an abrupt one. An idle instance takes up to
// the consumer's long poll (5 s) to stop.
describe.skipIf(!SIGNALS_ARE_DELIVERED)('SIGTERM, where signals are delivered', () => {
  it('stops the workers, runs the shutdown hooks and exits with 143', async () => {
    const instance = await env.start('instance-2');

    const startedAt = performance.now();
    const code = await instance.terminate();
    const tookMs = performance.now() - startedAt;

    expect(code).toBe(143);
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
    expect(tookMs).toBeLessThan(1_000);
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
