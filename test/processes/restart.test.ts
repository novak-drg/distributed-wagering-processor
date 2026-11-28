import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import {
  CURRENCY,
  GAME,
  holdWalletLocks,
  IDEMPOTENCY_KEY,
  interleave,
  type LockHolder,
  PROVIDER,
  ROUND,
} from '../integration/api/support.ts';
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
import { waitForWaitersFrom } from './support/database-sessions.ts';
import { expectFinalConsistency } from './support/final-consistency.ts';
import { type Instance, killAllInstances, SIGNALS_ARE_DELIVERED } from './support/instances.ts';
import { createProcessEnv, type ProcessEnv } from './support/process-env.ts';

// Restart of the service with final consistency: three instances share the database and the
// queues while an HTTP load and a queue load run. One instance is killed; while it is down, another
// one is stopped (SIGTERM where signals are delivered, SIGKILL on Windows); then both start again.
// The queue picks them, never time: the first instance to ack a message and then the first of the
// two others. Each one's ack is held at its SQS proxy, so it dies with a message received and not
// acked, and an HTTP bet sent to it waits for a wallet lock the test holds, so it dies with a
// request it cannot have answered; each death also waits for a quarter, then half, of the HTTP
// load to be answered. The killed instance's message comes back to be received again and its bet
// is sent again to another instance. Every wallet ends equal to its ledger, and every message and
// every HTTP transaction is applied once.

setDefaultTimeout(120_000);

const NAMES = ['instance-1', 'instance-2', 'instance-3'] as const;
const WALLETS = 4;
const OPENING_BALANCE = '1000.00';
const STAKE = { amount: '1.00', currency: CURRENCY };
const HTTP_BETS_PER_WALLET = 15;
const HTTP_BETS = WALLETS * HTTP_BETS_PER_WALLET;
/** Two of them are referenced by the refunds and go at the end of the load. */
const QUEUE_BETS_PER_WALLET = 15;
const REFUNDS_PER_WALLET = 2;
/** 1000.00 minus 30 bets of 1.00, plus the 2 refunds that give two of them back. */
const EXPECTED_BALANCE = '972.00';
/** 1000.00 minus the one bet that waits for its lock at one of the deaths. */
const LOCKED_WALLET_BALANCE = '999.00';
markSensitiveAmount(OPENING_BALANCE, STAKE.amount, EXPECTED_BALANCE, LOCKED_WALLET_BALANCE);

/** A long poll takes a message as soon as it arrives, and handling it takes milliseconds. */
const HELD_TIMEOUT_MS = 15_000;
const HELD_INTERVAL_MS = 5;
/** Half the 10 s deadline of an SQS call: past it, the caller may give the held call up alive. */
const KILL_WITHIN_MS = 5_000;
/**
 * Each death also waits until more than this many HTTP bets were answered, a quarter and a half
 * of the load, so that it comes in the middle of it.
 */
const FIRST_DEATH_AFTER = HTTP_BETS / 4;
const SECOND_DEATH_AFTER = HTTP_BETS / 2;
/** The held acks must still be young at the signal, so the answers cannot be awaited longer. */
const TRIGGER_TIMEOUT_MS = KILL_WITHIN_MS;
const TRIGGER_INTERVAL_MS = 5;
/** The 5 s visibility of the file's queue, plus room for a long poll to take the message back. */
const REDELIVERY_TIMEOUT_MS = 20_000;
const LOG_INTERVAL_MS = 25;
/** A SIGTERM waits for the consumer's long poll (up to 5 s) and its drain (up to 10 s). */
const EXIT_TIMEOUT_MS = 20_000;
const EXIT_INTERVAL_MS = 25;

/** Below the pool of 20 connections of an instance, with room for its workers. */
const MAX_IN_FLIGHT_PER_INSTANCE = 8;
/** A provider resends the same request with the same key, up to this many attempts in all. */
const MAX_ATTEMPTS = 10;
const RETRY_DELAY_MS = 50;
/** No answer this long is a hang, not a network error. */
const REQUEST_TIMEOUT_MS = 20_000;

const SECOND_STOP = SIGNALS_ARE_DELIVERED ? 'SIGTERM' : 'SIGKILL';

type Json = Record<string, unknown>;

interface Wallet {
  readonly id: string;
  readonly playerId: string;
}

interface HttpBet {
  readonly key: string;
  readonly body: Json;
}

interface Answer {
  readonly status: number;
  readonly body: Json;
}

interface WalletLoad {
  readonly walletId: string;
  readonly httpBets: readonly HttpBet[];
  /** The refunds first, then the bets they do not reference. */
  readonly head: readonly WagerMessage[];
  /** The bets the refunds reference: the end of the load. */
  readonly tail: readonly WagerMessage[];
  readonly refunds: readonly WagerMessage[];
}

/** A call held at a proxy, and when the proxy took it. */
interface Taken {
  readonly held: HeldCall;
  /** performance.now() at the moment the proxy took the call. */
  readonly heldAt: number;
  /** True once the caller's connection went away. */
  callerGone(): boolean;
}

/** A death made ready: the instance holds a message unacked and a bet waiting for a lock. */
interface Ready {
  readonly taken: Taken;
  readonly instance: Instance;
  readonly held: { readonly messageId: string; readonly receiveCount: number };
  readonly lock: LockHolder;
}

interface Death {
  readonly instance: Instance;
  readonly signal: 'SIGKILL' | 'SIGTERM';
  /** From the moment its ack was held to the signal. */
  readonly heldForMs: number;
  /** The messageId of the message whose ack was held when the signal went out. */
  readonly heldMessageId: string;
  /** Its receive count on the receive that brought it to the instance. */
  readonly heldReceiveCount: number;
  /** Messages the instance had received and not acked nor given back, by its proxy. */
  readonly unacked: number;
  /** HTTP requests the provider had in flight to the instance. */
  readonly httpInFlight: number;
  /** HTTP bets already answered when the signal went out. */
  readonly httpAnswered: number;
  /** Handled wager transactions logged by all the instances at that moment. */
  readonly handled: number;
  readonly code: number;
  /** From the signal to the exit of the process. */
  readonly exitMs: number;
}

/** At most `limit` requests in flight to each instance; the others wait for a free slot. */
class InFlightLimit {
  private readonly inFlight = new Map<string, number>();
  private readonly waiting = new Map<string, (() => void)[]>();
  /** The most requests seen in flight to one instance at the same time. */
  peak = 0;

  constructor(private readonly limit: number) {}

  /** Requests in flight to the instance now. */
  of(name: string): number {
    return this.inFlight.get(name) ?? 0;
  }

  async run<T>(name: string, work: () => Promise<T>): Promise<T> {
    while ((this.inFlight.get(name) ?? 0) >= this.limit) {
      await new Promise<void>((resolve) => {
        const queue = this.waiting.get(name) ?? [];
        queue.push(resolve);
        this.waiting.set(name, queue);
      });
    }
    const count = (this.inFlight.get(name) ?? 0) + 1;
    this.inFlight.set(name, count);
    this.peak = Math.max(this.peak, count);
    try {
      return await work();
    } finally {
      this.inFlight.set(name, (this.inFlight.get(name) ?? 1) - 1);
      this.waiting.get(name)?.shift()?.();
    }
  }
}

/**
 * A provider that sends each bet to an instance and, on a network error or a 503, sends the same
 * request with the same key to the next instance that is running.
 */
class ProviderClient {
  readonly limit = new InFlightLimit(MAX_IN_FLIGHT_PER_INSTANCE);
  /** Attempts after the first one, over every bet. */
  resent = 0;
  answered = 0;

  constructor(
    private readonly env: ProcessEnv,
    private readonly stop: AbortSignal,
  ) {}

  /** The final answer to `bet`, first sent to the instance at `first` (round robin). */
  async submit(bet: HttpBet, first: number): Promise<Answer> {
    let index = first;
    for (let attempt = 1; ; attempt += 1) {
      if (this.stop.aborted) {
        throw new Error('the HTTP load was stopped');
      }
      const name = this.runningFrom(index);
      index = NAMES.indexOf(name);
      const answer = await this.limit.run(name, () => this.post(name, bet));
      if (answer !== undefined && answer.status !== 503) {
        this.answered += 1;
        return answer;
      }
      if (attempt === MAX_ATTEMPTS) {
        throw new Error(`a bet got no answer in ${MAX_ATTEMPTS} attempts`);
      }
      this.resent += 1;
      index += 1;
      // The pause of a provider between two attempts; it orders nothing.
      await Bun.sleep(RETRY_DELAY_MS);
    }
  }

  /** The first running instance from `index` on, in round robin. */
  private runningFrom(index: number): (typeof NAMES)[number] {
    for (let step = 0; step < NAMES.length; step += 1) {
      const name = NAMES[(index + step) % NAMES.length] as (typeof NAMES)[number];
      if (this.env.instances.get(name)?.running) {
        return name;
      }
    }
    return NAMES[index % NAMES.length] as (typeof NAMES)[number];
  }

  /** The answer of the instance, or undefined on a network error. */
  private async post(name: string, bet: HttpBet): Promise<Answer | undefined> {
    const instance = this.env.instances.get(name);
    if (instance === undefined) {
      return undefined;
    }
    let status: number;
    let text: string;
    try {
      const response = await fetch(`${instance.baseUrl}/wagering/transactions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [IDEMPOTENCY_KEY]: bet.key },
        body: JSON.stringify(bet.body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      status = response.status;
      text = await response.text();
    } catch (error) {
      if ((error as { name?: unknown }).name === 'TimeoutError') {
        throw new Error(`${name} did not answer a bet within ${REQUEST_TIMEOUT_MS} ms`);
      }
      return undefined;
    }
    return { status, body: text === '' ? {} : (JSON.parse(text) as Json) };
  }
}

let env: ProcessEnv;
/** Ends the HTTP load if the test is left before it ends. */
const stop = new AbortController();
/** Holds armed by the test; disarmed in afterAll so a failure cannot leave one to match later. */
const holds: Hold[] = [];
/** Wallet locks the test holds; released in afterAll if a failure left one held. */
const locks = new Set<LockHolder>();

beforeAll(async () => {
  env = await createProcessEnv();
  // Every start settles before the hook ends, so none is still retrying when afterAll cleans up.
  await valuesOf(NAMES.map((name) => env.start(name)));
});

afterAll(async () => {
  stop.abort();
  for (const hold of holds) {
    hold.cancel();
  }
  try {
    await valuesOf([...locks].map(releaseLock));
  } finally {
    try {
      await env?.close();
    } finally {
      await killAllInstances();
    }
  }
});

/** Commits the holder's transaction, once. */
async function releaseLock(lock: LockHolder): Promise<void> {
  if (locks.delete(lock)) {
    await lock.release();
  }
}

function current(name: string): Instance {
  const instance = env.instances.get(name);
  if (instance === undefined) {
    throw new Error(`no instance named ${name}`);
  }
  return instance;
}

/** The lines with this message of every instance the file started, the dead ones included. */
function linesOfAll(message: string): LogRecord[] {
  return env.started.flatMap((instance) => instance.withMessage(message));
}

function handledCount(): number {
  return linesOfAll('wager transaction handled').length;
}

/** Resolves once the provider got more than `limit` final answers to its HTTP bets. */
async function answeredPast(client: ProviderClient, limit: number): Promise<void> {
  try {
    await pollUntil(
      `more than ${limit} HTTP bets answered`,
      async () => {
        if (stop.signal.aborted) {
          throw new Error('the test was left');
        }
        return client.answered > limit ? true : undefined;
      },
      { timeoutMs: TRIGGER_TIMEOUT_MS, intervalMs: TRIGGER_INTERVAL_MS },
    );
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; answered so far: ${client.answered}`,
    );
  }
}

/** The ack of a message of the file's wager queue, held before the broker sees it. */
function ackRule(): HoldRule {
  return { action: 'DeleteMessage', when: 'before-forward', queueName: env.queues.names.queue };
}

/** The first ack sent through any of these instances' proxies is held; the others pass. */
function holdFirstAckOf(names: readonly string[]): Hold {
  const turn: HoldTurn = { taken: false };
  const armed = names.map((name) => {
    const proxy = env.proxies.get(name);
    if (proxy === undefined) {
      throw new Error(`no proxy for ${name}`);
    }
    return proxy.hold(ackRule(), turn);
  });
  const hold: Hold = {
    held: Promise.race(armed.map((each) => each.held)),
    cancel: () => {
      for (const each of armed) {
        each.cancel();
      }
    },
  };
  holds.push(hold);
  return hold;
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

/** The messages that the wager queue's receives through `proxy` delivered. */
function receivedThrough(proxy: SqsProxy): Record<string, unknown>[] {
  return proxy.callsOf('ReceiveMessage').flatMap((call) => {
    const messages = call.response?.Messages;
    return Array.isArray(messages) ? (messages as Record<string, unknown>[]) : [];
  });
}

/** Received through `proxy` and neither deleted nor given back by an answered call. */
function unackedAt(proxy: SqsProxy): number {
  const settled = new Set(
    proxy.calls
      .filter(
        (call) =>
          (call.action === 'DeleteMessage' || call.action === 'ChangeMessageVisibility') &&
          call.status !== undefined,
      )
      .map((call) => call.input.ReceiptHandle),
  );
  return receivedThrough(proxy).filter((message) => !settled.has(message.ReceiptHandle)).length;
}

/** The messageId and the receive count of the message whose ack is held. */
function heldMessageOf(held: HeldCall): { messageId: string; receiveCount: number } {
  const receipt = held.call.input.ReceiptHandle;
  const message = receivedThrough(held.proxy).find((each) => each.ReceiptHandle === receipt);
  const body = typeof message?.Body === 'string' ? message.Body : undefined;
  const attributes = message?.Attributes as Record<string, unknown> | undefined;
  if (body === undefined) {
    throw new Error('the held ack is not of a message its instance received');
  }
  return {
    messageId: String((JSON.parse(body) as { messageId?: unknown }).messageId),
    receiveCount: Number(attributes?.ApproximateReceiveCount),
  };
}

/** The `queue message handled` line of `messageId` on a later receive, by any process but `dead`. */
function handledAgain(messageId: string, dead: Instance): Promise<LogRecord> {
  return pollUntil(
    `the message whose ack died with ${dead.name} handled again`,
    async () =>
      env.started
        .filter((instance) => instance !== dead)
        .flatMap((instance) => instance.withMessage('queue message handled'))
        .find((line) => line.messageId === messageId && Number(line.receiveCount) > 1),
    { timeoutMs: REDELIVERY_TIMEOUT_MS, intervalMs: LOG_INTERVAL_MS },
  );
}

/** The exit code, once the process exited within EXIT_TIMEOUT_MS. */
async function exitWithin(instance: Instance, exit: Promise<number>): Promise<number> {
  await pollUntil(`${instance.name} exited`, async () => (instance.running ? undefined : true), {
    timeoutMs: EXIT_TIMEOUT_MS,
    intervalMs: EXIT_INTERVAL_MS,
  });
  return exit;
}

/** Waits for every promise and returns their values, or throws the first failure. */
async function valuesOf<T>(promises: readonly Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(promises);
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  if (failure !== undefined) {
    throw failure.reason;
  }
  return results.map((result) => (result as PromiseFulfilledResult<T>).value);
}

async function openWallets(count: number): Promise<Wallet[]> {
  const wallets: Wallet[] = [];
  for (let index = 0; index < count; index += 1) {
    const playerId = `player-${newId()}`;
    markSensitiveText(playerId);
    const response = await env.api(NAMES[index % NAMES.length] as string).post('/wallets', {
      playerId,
      initialBalance: { amount: OPENING_BALANCE, currency: CURRENCY },
    });
    expect(response.status).toBe(201);
    wallets.push({ id: String(response.body.id), playerId: String(response.body.playerId) });
  }
  return wallets;
}

function httpBet(wallet: Wallet): HttpBet {
  const externalTransactionId = `ext-${newId()}`;
  const key = `${PROVIDER}:${externalTransactionId}`;
  markSensitiveText(key);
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
      money: STAKE,
    },
  };
}

function loadOf(wallet: Wallet): WalletLoad {
  const queueBet = (): WagerMessage => wagerMessage(wallet, { data: { money: STAKE } });
  const referenced = Array.from({ length: REFUNDS_PER_WALLET }, queueBet);
  // Same provider, player, wallet, round, currency and amount as the bet each one refunds.
  const refunds = referenced.map((bet) =>
    wagerMessage(wallet, {
      data: {
        kind: 'REFUND',
        money: STAKE,
        referenceExternalTransactionId: bet.data.externalTransactionId,
      },
    }),
  );
  const others = Array.from({ length: QUEUE_BETS_PER_WALLET - REFUNDS_PER_WALLET }, queueBet);
  return {
    walletId: wallet.id,
    httpBets: Array.from({ length: HTTP_BETS_PER_WALLET }, () => httpBet(wallet)),
    head: [...refunds, ...others],
    tail: referenced,
    refunds,
  };
}

/** Sends the messages one after another in the wallet's group, so the group keeps their order. */
async function sendInOrder(walletId: string, messages: readonly WagerMessage[]): Promise<void> {
  for (const message of messages) {
    await env.queues.send(JSON.stringify(message), { groupId: walletId });
  }
}

describe('restart of the service', () => {
  it(`ends consistent after an instance is killed and another one is stopped by ${SECOND_STOP}, each with a message and an HTTP bet in flight, both started again, in the middle of an HTTP and a queue load`, async () => {
    const opened = await openWallets(WALLETS + 2);
    // One wallet per death, with no other load: a session waiting for its lock is the bet sent
    // there. A wallet of its own keeps the first death's bet, sent again, out of the second's queue.
    const lockedWallets = opened.slice(0, 2);
    const wallets = opened.slice(2);
    const [firstLocked, secondLocked] = lockedWallets;
    if (firstLocked === undefined || secondLocked === undefined) {
      throw new Error('the wallets were not opened');
    }
    const loads = wallets.map(loadOf);
    const client = new ProviderClient(env, stop.signal);
    const waitingBets = [httpBet(firstLocked), httpBet(secondLocked)] as const;
    const waitingAnswers: Promise<Answer>[] = [];

    /**
     * Holds the lock of `bet`'s wallet, sends the bet to the instance that holds `taken` and waits
     * until PostgreSQL shows that bet waiting for the lock.
     */
    const prepare = async (taken: Taken, bet: HttpBet): Promise<Ready> => {
      const instance = current(taken.held.instance);
      expect(instance.running).toBe(true);
      const held = heldMessageOf(taken.held);
      const lock = await holdWalletLocks(env.db.orm, [String(bet.body.walletId)]);
      locks.add(lock);
      const answer = client.submit(bet, NAMES.indexOf(instance.name as (typeof NAMES)[number]));
      answer.catch(() => {});
      waitingAnswers.push(answer);
      await waitForWaitersFrom(env.db, lock.pid, [instance.name]);
      return { taken, instance, held, lock };
    };

    /** Signals a ready instance; the counts are read right before the signal, sent synchronously. */
    const cutShort = async (ready: Ready, signal: 'SIGKILL' | 'SIGTERM'): Promise<Death> => {
      const { taken, instance, held, lock } = ready;
      // Still the point the test wants: the held call is open, and its caller has not given it up.
      expect({ callerGone: taken.callerGone() }).toEqual({ callerGone: false });
      const heldForMs = performance.now() - taken.heldAt;
      expect(heldForMs).toBeLessThan(KILL_WITHIN_MS);
      const unacked = unackedAt(taken.held.proxy);
      const httpInFlight = client.limit.of(instance.name);
      const httpAnswered = client.answered;
      const handled = handledCount();
      const signalledAt = performance.now();
      let code: number;
      if (signal === 'SIGTERM') {
        const exit = instance.terminate();
        // The graceful stop finishes the message and the bet in progress.
        taken.held.release();
        await releaseLock(lock);
        code = await exitWithin(instance, exit);
      } else {
        // The held ack is never let through: a dead process cannot ack.
        await instance.kill();
        code = await instance.exited;
        await releaseLock(lock);
      }
      const exitMs = performance.now() - signalledAt;
      return {
        instance,
        signal,
        heldForMs,
        heldMessageId: held.messageId,
        heldReceiveCount: held.receiveCount,
        unacked,
        httpInFlight,
        httpAnswered,
        handled,
        code,
        exitMs,
      };
    };

    // Armed before the first message is sent, so it holds the first ack of the load.
    const firstHold = holdFirstAckOf(NAMES);
    const heads = valuesOf(loads.map((load) => sendInOrder(load.walletId, load.head)));
    // Awaited below; a failure that comes first is not an unhandled rejection.
    heads.catch(() => {});

    const firstTaken = await takenWithin(firstHold, 'the first ack of the load held');
    // The holder receives nothing more, and the other groups of its batch go on and are acked, so
    // the two other instances take the rest of the load until one of them acks. Both die soon
    // after, and the messages of both come back within the same visibility timeout.
    const others = NAMES.filter((name) => name !== firstTaken.held.instance);
    const secondHold = holdFirstAckOf(others);
    const secondTaken = await takenWithin(secondHold, 'an ack of one of the two others held');
    // Both made ready together and before the HTTP load, so each waiting bet finds a free slot at
    // once and the second held ack does not wait for the first death to be made ready.
    const [firstReady, secondReady] = await valuesOf([
      prepare(firstTaken, waitingBets[0]),
      prepare(secondTaken, waitingBets[1]),
    ]);
    if (firstReady === undefined || secondReady === undefined) {
      throw new Error('a death was not made ready');
    }
    // The HTTP load starts now, so that both deaths come in the middle of it; started with the
    // queue load, it ends before the first ack on an idle machine.
    const bets = interleave(loads.map((load) => load.httpBets));
    const http = valuesOf(bets.map((bet, index) => client.submit(bet, index)));
    http.catch(() => {});
    await answeredPast(client, FIRST_DEATH_AFTER);
    const first = await cutShort(firstReady, 'SIGKILL');
    await answeredPast(client, SECOND_DEATH_AFTER);
    const second = await cutShort(secondReady, SECOND_STOP);
    await valuesOf([env.start(first.instance.name), env.start(second.instance.name)]);

    // The end of the load: the bets the refunds wait for, once both instances are back.
    await heads;
    await valuesOf(loads.map((load) => sendInOrder(load.walletId, load.tail)));
    const answers = [...(await http), ...(await valuesOf(waitingAnswers))];
    // The killed instance never acked its message: another process receives it again.
    const again = await handledAgain(first.heldMessageId, first.instance);

    // Every bet answered as processed, after as many resends as the deaths caused.
    expect(
      answers
        .filter((answer) => answer.status !== 200 || answer.body.status !== 'PROCESSED')
        .map((answer) => ({ status: answer.status, outcome: answer.body.status })),
    ).toEqual([]);

    const messages = loads.flatMap((load) => [...load.head, ...load.tail]);
    const allBets = [...bets, ...waitingBets];
    const report = await expectFinalConsistency(env, {
      appliedMessageIds: messages.map((message) => message.messageId),
      transactions: [
        ...allBets.map((bet) => ({
          providerId: PROVIDER,
          externalTransactionId: String(bet.body.externalTransactionId),
        })),
        ...messages.map((message) => ({
          providerId: message.data.providerId,
          externalTransactionId: message.data.externalTransactionId,
        })),
      ],
      // Each refund is ahead of its bet in the wallet's group, so it waits for it.
      waitedForReference: loads
        .flatMap((load) => load.refunds)
        .map((refund) => ({
          providerId: refund.data.providerId,
          externalTransactionId: refund.data.externalTransactionId,
        })),
      balances: {
        ...Object.fromEntries(wallets.map((wallet) => [wallet.id, EXPECTED_BALANCE])),
        ...Object.fromEntries(lockedWallets.map((wallet) => [wallet.id, LOCKED_WALLET_BALANCE])),
      },
    });
    expect(report.wallets).toBe(WALLETS + 2);

    // Each refund waited for its bet and was settled once by the pending reference worker.
    expect(
      linesOfAll('pending reference handled')
        .filter((line) => line.outcome === 'PROCESSED')
        .map((line) => String(line.externalTransactionId))
        .sort(),
    ).toEqual(
      loads
        .flatMap((load) => load.refunds)
        .map((refund) => refund.data.externalTransactionId)
        .sort(),
    );
    // Instances that lose the race for a candidate skip it; no pass of theirs stalls.
    expect(
      linesOfAll('worker pass failed').filter(
        (line) => line.errorName === 'PendingReferencesStalledError',
      ),
    ).toEqual([]);

    expect(second.instance.name).not.toBe(first.instance.name);
    expect(first.code).toBe(137);
    if (SIGNALS_ARE_DELIVERED) {
      // The graceful stop exits with 0 (an end by the signal would be 143).
      expect(second.code).toBe(0);
      const stopped = second.instance.logs.map((record) => record.msg);
      const stopping = stopped.indexOf('workers stopping');
      const workersStopped = stopped.indexOf('workers stopped');
      const hook = stopped.indexOf('shutdown hook executed');
      expect(stopping).toBeGreaterThanOrEqual(0);
      expect(workersStopped).toBeGreaterThan(stopping);
      expect(hook).toBeGreaterThan(workersStopped);
      expect(second.instance.withMessage('shutdown hook executed')[0]?.signal).toBe('SIGTERM');
      expect(second.instance.stderr()).toBe('');
    } else {
      expect(second.code).toBe(137);
    }
    for (const name of NAMES) {
      expect({ instance: name, stderr: current(name).stderr() }).toEqual({
        instance: name,
        stderr: '',
      });
    }

    const redelivered = new Set(
      linesOfAll('queue message handled')
        .filter((line) => Number(line.receiveCount) > 1)
        .map((line) => line.messageId),
    ).size;
    const replays = answers.filter((answer) => answer.body.idempotentReplay === true).length;
    const told = (death: Death): string =>
      `${death.instance.name} ${death.signal} at ${death.httpAnswered}/${allBets.length} HTTP answered (${death.handled} handled) ` +
      `with ${death.unacked} messages received and not acked (the held ack's message on receive ${death.heldReceiveCount}) ` +
      `and ${death.httpInFlight} HTTP requests in flight, ${Math.round(death.heldForMs)} ms after its ack was held, ` +
      `exit in ${Math.round(death.exitMs)} ms`;
    console.info(
      `restart: ${told(first)}; ${told(second)}; ` +
        `the second ack held ${Math.round(secondTaken.heldAt - firstTaken.heldAt)} ms after the first; ` +
        `the first held message handled again on receive ${again.receiveCount}; ` +
        `${client.resent} HTTP resends, ${replays} replays, at most ${client.limit.peak} in flight per instance; ` +
        `${redelivered} messages received more than once`,
    );
    // Each death cut work short: the dying instance had a message received and not acked and a
    // bet it could not answer; the killed one's bet went out again to another instance, and its
    // message came back to be received again.
    expect(first.unacked).toBeGreaterThan(0);
    expect(second.unacked).toBeGreaterThan(0);
    expect(first.httpInFlight).toBeGreaterThan(0);
    expect(second.httpInFlight).toBeGreaterThan(0);
    expect(first.httpAnswered).toBeLessThan(allBets.length);
    expect(second.httpAnswered).toBeLessThan(allBets.length);
    expect(client.resent).toBeGreaterThan(0);
    expect(redelivered).toBeGreaterThan(0);
  });
});
