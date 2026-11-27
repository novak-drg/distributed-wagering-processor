import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { CURRENCY, holdWalletLocks, type LockHolder } from '../integration/api/support.ts';
import { openWallet } from '../integration/support/fixtures.ts';
import { pollUntil } from '../integration/support/poll.ts';
import { type WagerMessage, wagerMessage } from '../integration/support/wager-messages.ts';
import { waitForWaitersFrom } from './support/database-sessions.ts';
import { expectFinalConsistency } from './support/final-consistency.ts';
import { type Instance, killAllInstances, SIGNALS_ARE_DELIVERED } from './support/instances.ts';
import { createProcessEnv, type ProcessEnv } from './support/process-env.ts';

// A real SIGTERM to an instance whose consumer holds three messages of one group, the first of
// them waiting for a wallet lock the test holds: the instance finishes or retries the message in
// progress, gives the rest of the group back, stops its workers before the application closes, and
// the next instance applies each message once.

setDefaultTimeout(120_000);

const OPENING_BALANCE = '100.00';
const STAKE = { amount: '10.00', currency: CURRENCY };
/** 100.00 minus the three bets of the group. */
const EXPECTED_BALANCE = '70.00';
/** A SIGTERM waits for the consumer's long poll (up to 5 s) and its drain (up to 10 s). */
const EXIT_TIMEOUT_MS = 20_000;
const EXIT_INTERVAL_MS = 25;
/** The stop_grace_period of the compose services: past it, the container gets a SIGKILL. */
const STOP_GRACE_PERIOD_MS = 30_000;
/** The 5 s lock timeout of the instances, with room for a slow machine. */
const RETRY_TIMEOUT_MS = 15_000;
/** A redelivery after a retry waits for the 1 s backoff of the message in front. */
const HANDLED_TIMEOUT_MS = 20_000;

const SHUTDOWN_LINES = new Set([
  'workers stopping',
  'worker stopped',
  'workers stopped',
  'shutdown hook executed',
]);

interface Group {
  readonly walletId: string;
  readonly messages: readonly WagerMessage[];
}

interface Stop {
  readonly code: number;
  /** From the signal to the exit of the process. */
  readonly tookMs: number;
}

// Measured on Windows: Bun's kill('SIGTERM') ends the child at once, without running any handler,
// so there is no graceful stop to see there. CI, on Linux, runs this file.
describe.skipIf(!SIGNALS_ARE_DELIVERED)(
  'restart of the service by SIGTERM (not on Windows, where Bun ends the child at once without running any handler)',
  () => {
    let env: ProcessEnv;
    let lock: LockHolder | undefined;

    beforeAll(async () => {
      env = await createProcessEnv();
    });

    afterAll(async () => {
      try {
        await releaseLock();
      } finally {
        try {
          await env?.close();
        } finally {
          await killAllInstances();
        }
      }
    });

    async function releaseLock(): Promise<void> {
      const held = lock;
      lock = undefined;
      await held?.release();
    }

    /**
     * Three messages of one group on a new wallet, sent while the test holds the wallet's lock and
     * before any instance runs, so that the first receive brings the three together.
     */
    async function lockedGroup(): Promise<Group> {
      const { wallet } = await openWallet(env.db, { balance: OPENING_BALANCE });
      lock = await holdWalletLocks(env.db.orm, [wallet.id]);
      const messages = [1, 2, 3].map(() => wagerMessage(wallet, { data: { money: STAKE } }));
      for (const message of messages) {
        await env.queues.send(JSON.stringify(message), { groupId: wallet.id });
      }
      return { walletId: wallet.id, messages };
    }

    /** Kills what still runs from an earlier test and waits for its long polls to end. */
    async function noInstanceRunning(): Promise<void> {
      await Promise.all(
        [...env.instances.values()]
          .filter((instance) => instance.running)
          .map((instance) => instance.kill()),
      );
      await env.waitForCallsOfDeadInstances();
    }

    /** instance-1 alone, with the first message of the group waiting for the lock. */
    async function firstWaitingOnTheLock(): Promise<Instance> {
      const holder = lock;
      if (holder === undefined) {
        throw new Error('the wallet is not locked');
      }
      const instance = await env.start('instance-1');
      await waitForWaitersFrom(env.db, holder.pid, ['instance-1']);
      return instance;
    }

    async function exitWithin(instance: Instance, exit: Promise<number>): Promise<number> {
      await pollUntil(
        `${instance.name} exited after SIGTERM`,
        async () => (instance.running ? undefined : true),
        { timeoutMs: EXIT_TIMEOUT_MS, intervalMs: EXIT_INTERVAL_MS },
      );
      return exit;
    }

    /**
     * Exit 143 (on Linux a graceful stop also ends by the signal, so only the lines tell it), the
     * three workers stopped before the application closed, and the consumer finished or retried the
     * message in progress within its drain and gave the two others back.
     */
    function expectGracefulStop(instance: Instance, stop: Stop): void {
      expect(stop.code).toBe(143);
      expect(stop.tookMs).toBeLessThan(STOP_GRACE_PERIOD_MS);
      const sequence = instance.logs
        .filter((line) => SHUTDOWN_LINES.has(String(line.msg)))
        .map((line) =>
          line.msg === 'worker stopped'
            ? `worker stopped: ${String(line.worker)}`
            : String(line.msg),
        );
      expect(sequence[0]).toBe('workers stopping');
      expect(sequence.slice(1, -2).sort()).toEqual([
        'worker stopped: outbox-publisher',
        'worker stopped: pending-references',
        'worker stopped: queue-consumer',
      ]);
      expect(sequence.slice(-2)).toEqual(['workers stopped', 'shutdown hook executed']);
      const consumer = instance
        .withMessage('worker stopped')
        .filter((line) => line.worker === 'queue-consumer');
      expect(consumer).toEqual([
        expect.objectContaining({
          queue: env.queues.names.queue,
          finishedInTime: true,
          released: 2,
          unfinished: 0,
        }),
      ]);
      expect(instance.withMessage('shutdown hook executed')[0]?.signal).toBe('SIGTERM');
      expect(instance.stderr()).toBe('');
      expect(instance.rawStdout).toEqual([]);
    }

    /** The next instance applies each of `messages`, in order, on their second receive. */
    async function expectAppliedBy(
      instance: Instance,
      messages: readonly WagerMessage[],
    ): Promise<void> {
      for (const [index, message] of messages.entries()) {
        const handled = await instance.waitForLog(
          `message ${index + 1} of the group handled`,
          (line) => line.msg === 'queue message handled' && line.messageId === message.messageId,
          HANDLED_TIMEOUT_MS,
        );
        expect(handled).toMatchObject({ receiveCount: 2, disposition: 'ACK', reason: 'PROCESSED' });
      }
    }

    /** Each message of the group applied once in all, in the order of the group. */
    async function expectGroupAppliedOnce(group: Group): Promise<void> {
      const ids = group.messages.map((message) => message.messageId);
      const acks = env.started
        .flatMap((instance) => instance.withMessage('queue message handled'))
        .filter((line) => ids.includes(String(line.messageId)) && line.disposition === 'ACK')
        .map((line) => `${String(line.messageId)} ${String(line.reason)}`);
      expect(acks.sort()).toEqual(ids.map((id) => `${id} PROCESSED`).sort());
      const externalIds = group.messages.map((message) => message.data.externalTransactionId);
      const ledger = await env.db.sql<{ external_transaction_id: string }>(
        `SELECT t.external_transaction_id
           FROM wallet_ledger_entries e JOIN wager_transactions t ON t.id = e.transaction_id
          WHERE e.wallet_id = ?
          ORDER BY e.wallet_version`,
        [group.walletId],
      );
      expect(
        ledger
          .map((row) => row.external_transaction_id)
          .filter((externalId) => externalIds.includes(externalId)),
      ).toEqual(externalIds);
    }

    async function expectConsistent(groups: readonly Group[]): Promise<void> {
      const messages = groups.flatMap((group) => group.messages);
      await expectFinalConsistency(env, {
        appliedMessageIds: messages.map((message) => message.messageId),
        transactions: messages.map((message) => ({
          providerId: message.data.providerId,
          externalTransactionId: message.data.externalTransactionId,
        })),
        balances: Object.fromEntries(groups.map((group) => [group.walletId, EXPECTED_BALANCE])),
      });
    }

    const groups: Group[] = [];

    it('finishes the message in progress, gives the rest of its group back, and the next instance applies each once', async () => {
      await noInstanceRunning();
      const group = await lockedGroup();
      groups.push(group);
      const [m1, m2, m3] = group.messages as [WagerMessage, WagerMessage, WagerMessage];
      const first = await firstWaitingOnTheLock();

      const signalledAt = performance.now();
      const exit = first.terminate();
      await first.waitForLog('workers stopping', (line) => line.msg === 'workers stopping');
      // The consumer, stuck on the lock, holds the shutdown open: readiness already fails.
      const readiness = await env.api(first.name).get('/health/ready');
      const notReadyMs = performance.now() - signalledAt;
      expect({ status: readiness.status, readiness: readiness.body.status }).toEqual({
        status: 503,
        readiness: 'shutting_down',
      });
      // The shutdown began with the first message still waiting: let it finish within the drain.
      await releaseLock();
      const code = await exitWithin(first, exit);
      const stop = { code, tookMs: performance.now() - signalledAt };

      expectGracefulStop(first, stop);
      // The message in progress was applied and acked before the consumer stopped.
      expect(first.withMessage('queue message handled')).toEqual([
        expect.objectContaining({
          messageId: m1.messageId,
          receiveCount: 1,
          disposition: 'ACK',
          reason: 'PROCESSED',
        }),
      ]);
      const handledAt = first.logs.findIndex(
        (line) => line.msg === 'queue message handled' && line.messageId === m1.messageId,
      );
      const consumerStoppedAt = first.logs.findIndex(
        (line) => line.msg === 'worker stopped' && line.worker === 'queue-consumer',
      );
      expect(handledAt).toBeGreaterThanOrEqual(0);
      expect(handledAt).toBeLessThan(consumerStoppedAt);
      // The two others are back on the queue, visible at once.
      expect(await env.queues.counts('queue')).toEqual({ visible: 2, notVisible: 0 });

      await env.waitForCallsOfDeadInstances();
      const second = await env.start('instance-2');
      await expectAppliedBy(second, [m2, m3]);
      await expectGroupAppliedOnce(group);
      await expectConsistent(groups);
      console.info(
        `graceful shutdown, message finished: SIGTERM to readiness 503 in ${Math.round(notReadyMs)} ms, to exit in ${Math.round(stop.tookMs)} ms`,
      );
    });

    it('retries the message in progress after its lock timeout, gives the rest of its group back, and the next instance applies all three', async () => {
      await noInstanceRunning();
      const group = await lockedGroup();
      groups.push(group);
      const [m1] = group.messages as [WagerMessage, WagerMessage, WagerMessage];
      const first = await firstWaitingOnTheLock();

      const signalledAt = performance.now();
      const exit = first.terminate();
      await first.waitForLog('workers stopping', (line) => line.msg === 'workers stopping');
      // The lock stays held: the wait of the first message ends at the lock timeout, a transient
      // failure, within the drain.
      const retried = await first.waitForLog(
        'the first message retried after its lock timeout',
        (line) => line.msg === 'queue message handled' && line.messageId === m1.messageId,
        RETRY_TIMEOUT_MS,
      );
      expect(retried).toMatchObject({
        receiveCount: 1,
        disposition: 'RETRY',
        reason: 'LOCK_TIMEOUT',
      });
      const code = await exitWithin(first, exit);
      const stop = { code, tookMs: performance.now() - signalledAt };

      expectGracefulStop(first, stop);
      expect(first.withMessage('queue message handled')).toHaveLength(1);
      // Nothing was applied; the three are still on the queue (the first one back after 1 s).
      const counts = await env.queues.counts('queue');
      expect(counts.visible + counts.notVisible).toBe(3);

      await releaseLock();
      await env.waitForCallsOfDeadInstances();
      const second = await env.start('instance-2');
      await expectAppliedBy(second, group.messages);
      await expectGroupAppliedOnce(group);
      await expectConsistent(groups);
      console.info(
        `graceful shutdown, message retried: SIGTERM to exit in ${Math.round(stop.tookMs)} ms`,
      );
    });
  },
);
