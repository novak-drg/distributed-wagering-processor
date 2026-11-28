import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import {
  CURRENCY,
  GAME,
  holdWalletLocks,
  IDEMPOTENCY_KEY,
  type LockHolder,
  PROVIDER,
  ROUND,
} from '../integration/api/support.ts';
import { newId, openWallet } from '../integration/support/fixtures.ts';
import { markSensitiveText } from '../integration/support/log-hygiene.ts';
import { pollUntil } from '../integration/support/poll.ts';
import type { HeldCall } from '../integration/support/proxies.ts';
import { type WagerMessage, wagerMessage } from '../integration/support/wager-messages.ts';
import { waitForWaitersFrom } from './support/database-sessions.ts';
import { expectFinalConsistency } from './support/final-consistency.ts';
import { type Instance, killAllInstances, SIGNALS_ARE_DELIVERED } from './support/instances.ts';
import { KeepAliveConnection } from './support/keep-alive-connection.ts';
import { createProcessEnv, type ProcessEnv } from './support/process-env.ts';

// A real SIGTERM to an instance whose consumer handles the first of three messages of one group,
// waiting for a wallet lock the test holds (the two behind it are not received meanwhile): the
// instance finishes or retries the message in progress, stops its workers before the application
// closes, and the next instance applies each message once. And a SIGTERM while an HTTP bet waits
// for a lock and keep-alive clients keep reusing their connections: the bet gets its answer, the
// server ends those connections, and the process exits.

setDefaultTimeout(120_000);

const OPENING_BALANCE = '100.00';
const STAKE = { amount: '10.00', currency: CURRENCY };
/** 100.00 minus the three bets of the group. */
const EXPECTED_BALANCE = '70.00';
/** A SIGTERM waits for the consumer's long poll (up to 5 s) and its drain (up to 10 s). */
const EXIT_TIMEOUT_MS = 20_000;
const EXIT_INTERVAL_MS = 25;
/** The long polls open at the SIGTERM (up to 5 s each), well within the drain (10 s). */
const POLLS_END_TIMEOUT_MS = 8_000;
/** Once the lock is released, the first message commits and sends its ack in milliseconds. */
const ACK_HELD_TIMEOUT_MS = 5_000;
/** The stop_grace_period of the compose services: past it, the container gets a SIGKILL. */
const STOP_GRACE_PERIOD_MS = 45_000;
/** The 5 s lock timeout of the instances, with room for a slow machine. */
const RETRY_TIMEOUT_MS = 15_000;
/** A redelivery after a retry waits for the 1 s backoff of the message in front. */
const HANDLED_TIMEOUT_MS = 20_000;
/** 100.00 minus the HTTP bet. */
const BALANCE_AFTER_HTTP_BET = '90.00';
/** The long poll in progress (up to 5 s) ends before the first receive that fails. */
const RECEIVE_FAILED_TIMEOUT_MS = 15_000;
const RECEIVE_FAILED_INTERVAL_MS = 25;
/** How often a keep-alive client asks for readiness, as a load balancer's health check does. */
const READINESS_INTERVAL_MS = 150;
const HEALTH_ANSWERS_BEFORE_SIGNAL = 3;
/** Time for the server to end a connection after its last answer. */
const CONNECTION_END_TIMEOUT_MS = 5_000;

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

interface HttpBet {
  readonly walletId: string;
  readonly externalTransactionId: string;
}

/** One readiness answer seen by a keep-alive client. */
interface ReadinessAnswer {
  readonly status: number;
  readonly readiness: unknown;
  readonly connection: string | undefined;
}

interface ReadinessChecks {
  /** The answers so far, in order. */
  readonly answers: readonly ReadinessAnswer[];
  /** Resolves once the checks ended: the connection ended or the checks were stopped. */
  readonly done: Promise<void>;
}

/**
 * Asks for readiness on `connection` every READINESS_INTERVAL_MS until the connection ends or
 * `stop` is aborted.
 */
function askReadiness(connection: KeepAliveConnection, stop: AbortSignal): ReadinessChecks {
  const answers: ReadinessAnswer[] = [];
  const done = (async () => {
    while (!connection.closed && !stop.aborted) {
      try {
        const response = await connection.request('GET', '/health/ready');
        answers.push({
          status: response.status,
          readiness: response.body.status,
          connection: response.headers.connection,
        });
      } catch {
        // The server ended the connection before answering.
        return;
      }
      // The pause of a health check between two requests; it orders nothing.
      await Bun.sleep(READINESS_INTERVAL_MS);
    }
  })();
  return { answers, done };
}

/** Resolves true once the connection ended, false if it is still open after `timeoutMs`. */
async function endsWithin(connection: KeepAliveConnection, timeoutMs: number): Promise<boolean> {
  return pollUntil(
    'the keep-alive connection ended',
    async () => (connection.closed ? true : undefined),
    { timeoutMs, intervalMs: EXIT_INTERVAL_MS },
  ).catch(() => false);
}

// Measured on Windows: Bun's kill('SIGTERM') ends the child at once, without running any handler,
// so there is no graceful stop to see there. CI, on Linux, runs this file.
describe.skipIf(!SIGNALS_ARE_DELIVERED)(
  'restart of the service by SIGTERM (not on Windows, where Bun ends the child at once without running any handler)',
  () => {
    let env: ProcessEnv;
    let lock: LockHolder | undefined;

    beforeAll(async () => {
      // The 30 s visibility of the application's queue. With the 5 s default, the message waiting
      // up to the 5 s lock timeout, or with its ack held until the long polls end, outlives its
      // visibility, and the long poll of another loop of the same instance receives it again
      // while it is still being handled.
      env = await createProcessEnv({ visibilityTimeoutSeconds: 30 });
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
     * before any instance runs.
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

    /** Receives of the instance that the broker has not answered yet. */
    function receivesOpen(name: string): number {
      return (env.proxies.get(name)?.waitingOnBroker() ?? []).filter(
        (call) => call.action === 'ReceiveMessage',
      ).length;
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

    /**
     * Holds the first ack of `instance` on the file's queue at its proxy, before the broker sees
     * it. The returned function resolves with the held call once the ack came.
     */
    function holdFirstAck(instance: Instance): () => Promise<HeldCall> {
      const proxy = env.proxies.get(instance.name);
      if (proxy === undefined) {
        throw new Error(`no proxy in front of ${instance.name}`);
      }
      let held: HeldCall | undefined;
      void proxy
        .hold({
          action: 'DeleteMessage',
          when: 'before-forward',
          queueName: env.queues.names.queue,
        })
        .held.then((call) => {
          held = call;
        });
      return () =>
        pollUntil(`${instance.name}: its first ack held`, async () => held, {
          timeoutMs: ACK_HELD_TIMEOUT_MS,
          intervalMs: EXIT_INTERVAL_MS,
        });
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
     * Exit 0 (an end by the signal would be 143), the three workers stopped before the application
     * closed, and the consumer finished or retried the message in progress within its drain, with
     * nothing else received to give back.
     */
    function expectGracefulStop(instance: Instance, stop: Stop): void {
      expect(stop.code).toBe(0);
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
          released: 0,
          unfinished: 0,
        }),
      ]);
      expect(instance.withMessage('shutdown hook executed')[0]?.signal).toBe('SIGTERM');
      expect(instance.stderr()).toBe('');
      expect(instance.rawStdout).toEqual([]);
    }

    /**
     * The next instance applies each of `messages`, in order: the one the first instance tried on
     * its second receive, the ones it never received on their first.
     */
    async function expectAppliedBy(
      instance: Instance,
      messages: readonly WagerMessage[],
      tried: WagerMessage,
    ): Promise<void> {
      for (const [index, message] of messages.entries()) {
        const handled = await instance.waitForLog(
          `message ${index + 1} of the group handled`,
          (line) => line.msg === 'queue message handled' && line.messageId === message.messageId,
          HANDLED_TIMEOUT_MS,
        );
        expect(handled).toMatchObject({
          receiveCount: message === tried ? 2 : 1,
          disposition: 'ACK',
          reason: 'PROCESSED',
        });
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
        transactions: [
          ...messages.map((message) => ({
            providerId: message.data.providerId,
            externalTransactionId: message.data.externalTransactionId,
          })),
          ...httpBets.map((bet) => ({
            providerId: PROVIDER,
            externalTransactionId: bet.externalTransactionId,
          })),
        ],
        balances: {
          ...Object.fromEntries(groups.map((group) => [group.walletId, EXPECTED_BALANCE])),
          ...Object.fromEntries(httpBets.map((bet) => [bet.walletId, BALANCE_AFTER_HTTP_BET])),
        },
      });
    }

    const groups: Group[] = [];
    const httpBets: HttpBet[] = [];

    it('finishes the message in progress, leaves the rest of its group unreceived, and the next instance applies each once', async () => {
      await noInstanceRunning();
      const group = await lockedGroup();
      groups.push(group);
      const [m1, m2, m3] = group.messages as [WagerMessage, WagerMessage, WagerMessage];
      const first = await firstWaitingOnTheLock();
      // The other loops' long polls (up to 5 s) began with the wait for the lock (5 s lock timeout),
      // so the lock is released without waiting for them. What waits for them is the ack of the
      // first message, which alone makes the message behind it receivable: the proxy holds it,
      // before the broker sees it, until no receive is open.
      const ackHeld = holdFirstAck(first);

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
      // Wall clock, as the times of the instance's log.
      const releasedAt = Date.now();
      const ack = await ackHeld();
      const ackHeldAt = performance.now();
      // The other loops' long polls end without starting again. Once none is open, nothing of this
      // instance takes the message behind the first when the first is acked.
      await pollUntil(
        `no receive of ${first.name} open`,
        async () => (receivesOpen(first.name) === 0 ? true : undefined),
        { timeoutMs: POLLS_END_TIMEOUT_MS, intervalMs: EXIT_INTERVAL_MS },
      );
      ack.release();
      const ackHeldMs = performance.now() - ackHeldAt;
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
      // The two others were never received: they wait on the queue, visible.
      expect(await env.queues.counts('queue')).toEqual({ visible: 2, notVisible: 0 });
      // From the start of the handling (its line's time minus its duration) to the release.
      const handled = first.logs[handledAt];
      const lockWaitMs =
        releasedAt - (Date.parse(String(handled?.time)) - Number(handled?.durationMs));

      await env.waitForCallsOfDeadInstances();
      const second = await env.start('instance-2');
      await expectAppliedBy(second, [m2, m3], m1);
      await expectGroupAppliedOnce(group);
      await expectConsistent(groups);
      console.info(
        `graceful shutdown, message finished: SIGTERM to readiness 503 in ${Math.round(notReadyMs)} ms, lock released ${Math.round(lockWaitMs)} ms into the handling, ack held ${Math.round(ackHeldMs)} ms until no receive was open, to exit in ${Math.round(stop.tookMs)} ms`,
      );
    });

    it('retries the message in progress after its lock timeout, leaves the rest of its group unreceived, and the next instance applies all three', async () => {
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
      await expectAppliedBy(second, group.messages, m1);
      await expectGroupAppliedOnce(group);
      await expectConsistent(groups);
      console.info(
        `graceful shutdown, message retried: SIGTERM to exit in ${Math.round(stop.tookMs)} ms`,
      );
    });

    it('answers the HTTP bet in progress, ends the keep-alive connections clients keep reusing, and exits with 0', async () => {
      await noInstanceRunning();
      const { wallet } = await openWallet(env.db, { balance: OPENING_BALANCE });
      const first = await env.start('instance-1');
      // From here on its receives fail at once: the consumer waits between attempts instead of in a
      // long poll (up to 5 s), so it stops at once and the HTTP server closes while the bet still
      // waits for the lock (5 s lock timeout).
      const proxy = env.proxies.get(first.name);
      if (proxy === undefined) {
        throw new Error(`no proxy in front of ${first.name}`);
      }
      proxy.set('ReceiveMessage', 'fail');
      await pollUntil(
        `${first.name}: a receive failed`,
        async () =>
          proxy.callsOf('ReceiveMessage').some((call) => call.mode === 'fail') ? true : undefined,
        { timeoutMs: RECEIVE_FAILED_TIMEOUT_MS, intervalMs: RECEIVE_FAILED_INTERVAL_MS },
      );

      const holder = await holdWalletLocks(env.db.orm, [wallet.id]);
      lock = holder;
      const externalTransactionId = `ext-${newId()}`;
      const key = `${PROVIDER}:${externalTransactionId}`;
      markSensitiveText(key);
      const betConnection = await KeepAliveConnection.open(first.baseUrl);
      const healthConnection = await KeepAliveConnection.open(first.baseUrl);
      const stopClients = new AbortController();
      try {
        const health = askReadiness(healthConnection, stopClients.signal);
        // Before the signal the health check already reuses its connection, as a load balancer's.
        await pollUntil(
          `the health check answered ${HEALTH_ANSWERS_BEFORE_SIGNAL} times on its connection`,
          async () => (health.answers.length >= HEALTH_ANSWERS_BEFORE_SIGNAL ? true : undefined),
          { timeoutMs: CONNECTION_END_TIMEOUT_MS, intervalMs: EXIT_INTERVAL_MS },
        );
        const sentAt = performance.now();
        const answer = betConnection.request('POST', '/wagering/transactions', {
          json: {
            providerId: PROVIDER,
            externalTransactionId,
            playerId: wallet.playerId,
            walletId: wallet.id,
            roundId: ROUND,
            gameId: GAME,
            kind: 'BET',
            money: STAKE,
          },
          headers: { [IDEMPOTENCY_KEY]: key },
        });
        await waitForWaitersFrom(env.db, holder.pid, [first.name]);

        const signalledAt = performance.now();
        const exit = first.terminate();
        // The HTTP server closes right after the workers stop, with the bet still waiting.
        await first.waitForLog('workers stopped', (line) => line.msg === 'workers stopped');
        await releaseLock();
        // No shorter than the bet's wait for the lock, which its 5 s lock timeout would end.
        const lockWaitMs = performance.now() - sentAt;
        const bet = await answer;
        // A pool reuses the connection of the bet for its next requests, while it stays open.
        const afterBet = askReadiness(betConnection, stopClients.signal);
        const code = await exitWithin(first, exit);
        const tookMs = performance.now() - signalledAt;

        expect(code).toBe(0);
        expect(tookMs).toBeLessThan(STOP_GRACE_PERIOD_MS);
        // The bet got its normal answer, told to close its connection.
        expect(bet).toMatchObject({
          status: 200,
          headers: { connection: 'close' },
          body: { status: 'PROCESSED', idempotentReplay: false },
        });
        // The server ended both connections: nothing more was answered on the bet's one, and the
        // health check saw only readiness answers until its connection ended.
        expect(await endsWithin(betConnection, CONNECTION_END_TIMEOUT_MS)).toBe(true);
        expect(await endsWithin(healthConnection, CONNECTION_END_TIMEOUT_MS)).toBe(true);
        expect({
          bet: betConnection.endedByServer,
          health: healthConnection.endedByServer,
        }).toEqual({ bet: true, health: true });
        await Promise.all([afterBet.done, health.done]);
        expect(afterBet.answers).toEqual([]);
        expect(health.answers.length).toBeGreaterThanOrEqual(HEALTH_ANSWERS_BEFORE_SIGNAL);
        expect(
          health.answers.filter(
            (seen) =>
              !(seen.status === 200 && seen.readiness === 'ok') &&
              !(seen.status === 503 && seen.readiness === 'shutting_down'),
          ),
        ).toEqual([]);

        // The HTTP server closed after the workers stopped and before the last hook, in time.
        const messages = first.logs.map((line) => line.msg);
        const stopped = messages.indexOf('workers stopped');
        const closing = messages.indexOf('http server closing');
        const hook = messages.indexOf('shutdown hook executed');
        expect(stopped).toBeGreaterThanOrEqual(0);
        expect(closing).toBeGreaterThan(stopped);
        expect(hook).toBeGreaterThan(closing);
        expect(
          Number(first.withMessage('http server closing')[0]?.requestsInProgress),
        ).toBeGreaterThanOrEqual(1);
        expect(first.withMessage('http server drain timed out')).toEqual([]);
        expect(first.withMessage('shutdown hook executed')[0]?.signal).toBe('SIGTERM');
        expect(first.stderr()).toBe('');
        expect(first.rawStdout).toEqual([]);

        httpBets.push({ walletId: wallet.id, externalTransactionId });
        await env.waitForCallsOfDeadInstances();
        await env.start('instance-2');
        await expectConsistent(groups);
        console.info(
          `graceful shutdown, HTTP bet in progress with keep-alive clients: lock released ${Math.round(lockWaitMs)} ms after the bet was sent, SIGTERM to exit in ${Math.round(tookMs)} ms, ${health.answers.length} readiness answers`,
        );
      } finally {
        stopClients.abort();
        betConnection.destroy();
        healthConnection.destroy();
      }
    });
  },
);
