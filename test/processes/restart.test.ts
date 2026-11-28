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
import { sessionsBlockedBy, waitForWaitersFrom } from './support/database-sessions.ts';
import { expectFinalConsistency } from './support/final-consistency.ts';
import { type Instance, killAllInstances, SIGNALS_ARE_DELIVERED } from './support/instances.ts';
import { createProcessEnv, type ProcessEnv } from './support/process-env.ts';

// Restart of the service with final consistency: three instances share the database and the
// queues while an HTTP load and a queue load run. One instance is killed; while it is down, another
// one is stopped (SIGTERM where signals are delivered, SIGKILL on Windows); then both start again.
// The queue picks them, never time: the first instance to ack a message and then the first of the
// two others. Each one's ack is held at its SQS proxy, so it dies with a message received, applied
// and not acked. From the first held ack on, the first one's receives go unanswered, so once each
// of its loops is done with the message it had, the rest of the queue load goes to the two others.
// Each death waits for a quarter, then half, of the HTTP load to be answered; only then does the
// test lock a wallet of its own, send a bet of it to the instance and, once PostgreSQL shows that
// bet waiting for the lock, send the signal, so the instance dies with a request it cannot have
// answered and nothing of the load is awaited in between. The killed instance's message comes back
// as a duplicate delivery and its bet is sent again to another instance; the stopped one finishes
// both. Every wallet ends equal to its ledger, and every message and every HTTP transaction is
// applied once.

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
/**
 * How long after its ack was held a death may come: the 5 s visibility of the file's queue, half
 * the 10 s deadline of an SQS call. Past it the broker hands the held message to another instance
 * while its holder still runs, and the death would no longer be what brings it back. The window
 * holds the wait for the HTTP answers and, for the first death, the wait for the second held ack;
 * for the second death, the first death too. It is a guard of the test, failed by a machine too
 * slow or stalled, not an assertion on the service.
 */
const KILL_WITHIN_MS = 5_000;
/**
 * Each death also waits until more than this many HTTP bets were answered, a quarter and a half
 * of the load, so that it comes in the middle of it.
 */
const FIRST_DEATH_AFTER = HTTP_BETS / 4;
const SECOND_DEATH_AFTER = HTTP_BETS / 2;
const TRIGGER_INTERVAL_MS = 5;
/** The 5 s visibility of the file's queue, plus room for a long poll to take the message back. */
const REDELIVERY_TIMEOUT_MS = 20_000;
const LOG_INTERVAL_MS = 25;
/** A SIGTERM waits for the consumer's long poll (up to 5 s) and its drain (up to 10 s). */
const EXIT_TIMEOUT_MS = 20_000;
const EXIT_INTERVAL_MS = 25;

/**
 * Below the pool of 20 connections of an instance, with room for its workers and for the one bet
 * the test makes wait for a lock, which goes over it.
 */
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

interface Reply {
  readonly status: number;
  readonly body: Json;
}

/** The final reply to a bet, the process that gave it and the attempts it took. */
interface Answer extends Reply {
  readonly instance: Instance;
  readonly attempts: number;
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
  readonly answer: Promise<Answer>;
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
  /** Sessions of the instance PostgreSQL showed blocked by the test's lock, read before the signal. */
  readonly blockedInPostgres: number;
  /** The final answer to the bet that waited for the test's lock at this death. */
  readonly waitingAnswer: Promise<Answer>;
  /** HTTP bets already answered when the signal went out. */
  readonly httpAnswered: number;
  /** Handled wager transactions logged by all the instances at that moment. */
  readonly handled: number;
  readonly code: number;
  /** From the signal to the exit of the process. */
  readonly exitMs: number;
}

/**
 * At most `limit` requests in flight to each instance; the others wait for a free slot, except one
 * sent `ahead`, which goes at once and counts as in flight.
 */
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

  async run<T>(name: string, work: () => Promise<T>, ahead = false): Promise<T> {
    while (!ahead && (this.inFlight.get(name) ?? 0) >= this.limit) {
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

  /**
   * The final answer to `bet`, first sent to the instance at `first` (round robin). Its first
   * attempt goes `ahead` of the requests waiting for a free slot when asked; a resend never does.
   */
  async submit(bet: HttpBet, first: number, ahead = false): Promise<Answer> {
    let index = first;
    for (let attempt = 1; ; attempt += 1) {
      if (this.stop.aborted) {
        throw new Error('the HTTP load was stopped');
      }
      const name = this.runningFrom(index);
      index = NAMES.indexOf(name);
      const instance = this.env.instances.get(name);
      const reply = await this.limit.run(
        name,
        () => this.post(instance, bet),
        ahead && attempt === 1,
      );
      if (instance !== undefined && reply !== undefined && reply.status !== 503) {
        this.answered += 1;
        return { ...reply, instance, attempts: attempt };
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

  /** The reply of the instance, or undefined on a network error. */
  private async post(instance: Instance | undefined, bet: HttpBet): Promise<Reply | undefined> {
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
        throw new Error(`${instance.name} did not answer a bet within ${REQUEST_TIMEOUT_MS} ms`);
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

function ageOf(taken: Taken): number {
  return performance.now() - taken.heldAt;
}

/** True once a receive through the proxy of another instance brought the held message again. */
function receivedElsewhere(taken: Taken, messageId: string): boolean {
  return [...env.proxies.values()]
    .filter((proxy) => proxy !== taken.held.proxy)
    .some((proxy) => receivedThrough(proxy).some((message) => messageIdOf(message) === messageId));
}

/**
 * The failure of the test's own window, worded so that it is not read as one of the service.
 * `step` says where the death was, such as "the signal not sent yet".
 */
function tooLate(taken: Taken, step: string, cause?: unknown): Error {
  const detail = cause === undefined ? '' : `; ${cause instanceof Error ? cause.message : cause}`;
  return new Error(
    `precondition of the test, not a result of the service: ${step} ` +
      `${Math.round(ageOf(taken))} ms after the ack of ${taken.held.instance} was held; the death ` +
      `has to come within ${KILL_WITHIN_MS} ms of it, before the held message can be received ` +
      `again, so the machine was too slow or stalled${detail}`,
  );
}

/** Throws tooLate once the window of the held ack is over, or its message went to another instance. */
function withinWindow(taken: Taken, messageId: string, step: string): void {
  const receivedAgain = receivedElsewhere(taken, messageId);
  if (receivedAgain || ageOf(taken) >= KILL_WITHIN_MS) {
    throw tooLate(
      taken,
      step,
      receivedAgain ? 'another instance already received the held message' : undefined,
    );
  }
}

/**
 * Resolves once the provider got more than `limit` final answers to its HTTP bets, waiting no
 * longer than the window of the held ack.
 */
async function answeredPast(client: ProviderClient, limit: number, taken: Taken): Promise<void> {
  const step = `more than ${limit} HTTP bets answered`;
  try {
    await pollUntil(
      step,
      async () => {
        if (stop.signal.aborted) {
          throw new Error('the test was left');
        }
        return client.answered > limit ? true : undefined;
      },
      { timeoutMs: Math.max(KILL_WITHIN_MS - ageOf(taken), 0), intervalMs: TRIGGER_INTERVAL_MS },
    );
  } catch (error) {
    if (stop.signal.aborted) {
      throw error;
    }
    throw tooLate(taken, `${client.answered} HTTP bets answered, not more than ${limit},`);
  }
}

/** The ack of a message of the file's wager queue, held before the broker sees it. */
function ackRule(): HoldRule {
  return { action: 'DeleteMessage', when: 'before-forward', queueName: env.queues.names.queue };
}

function proxyOf(name: string): SqsProxy {
  const proxy = env.proxies.get(name);
  if (proxy === undefined) {
    throw new Error(`no proxy for ${name}`);
  }
  return proxy;
}

/** The first ack sent through any of these proxies is held; the others pass. */
function holdFirstAckAt(proxies: readonly SqsProxy[]): Hold {
  const turn: HoldTurn = { taken: false };
  const armed = proxies.map((proxy) => proxy.hold(ackRule(), turn));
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

/** The call once `held` resolves, with the moment the proxy took it. */
function takenOf(held: Promise<HeldCall>): Promise<Taken> {
  return held.then((call) => {
    let gone = false;
    void call.callerGone.then(() => {
      gone = true;
    });
    return { held: call, heldAt: performance.now(), callerGone: () => gone };
  });
}

/**
 * Holds the first ack of the load, through any instance, then the first ack of one of the two
 * others. The holder's other receive loops would go on taking the load, and could take all of it
 * before the two others ack anything. So once the first ack is held, in the same turn of the event
 * loop, its proxy leaves every receive that reaches it from then on unanswered, never forwarded,
 * and the second hold is armed: each other loop of the holder handles at most one more message,
 * the one it has or the one its receive already sent brings, and the rest of the load goes to the
 * two others. The holder is killed; started again, it gets a new proxy, which forwards them.
 */
function holdTwoAcks(): { readonly first: Promise<Taken>; readonly second: Promise<Taken> } {
  const proxies = NAMES.map(proxyOf);
  const first = holdFirstAckAt(proxies).held;
  const second = first.then((held) => {
    held.proxy.set('ReceiveMessage', 'hang');
    return holdFirstAckAt(proxies.filter((proxy) => proxy !== held.proxy)).held;
  });
  return { first: takenOf(first), second: takenOf(second) };
}

function takenWithin(
  taken: Promise<Taken>,
  description: string,
  timeoutMs = HELD_TIMEOUT_MS,
): Promise<Taken> {
  let value: Taken | undefined;
  void taken.then((each) => {
    value = each;
  });
  return pollUntil(description, async () => value, { timeoutMs, intervalMs: HELD_INTERVAL_MS });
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

/** The messageId in the body of a received message, undefined when it has none. */
function messageIdOf(message: Record<string, unknown>): string | undefined {
  if (typeof message.Body !== 'string') {
    return undefined;
  }
  const { messageId } = JSON.parse(message.Body) as { messageId?: unknown };
  return typeof messageId === 'string' ? messageId : undefined;
}

/** The messageId and the receive count of the message whose ack is held. */
function heldMessageOf(held: HeldCall): { messageId: string; receiveCount: number } {
  const receipt = held.call.input.ReceiptHandle;
  const message = receivedThrough(held.proxy).find((each) => each.ReceiptHandle === receipt);
  const messageId = message === undefined ? undefined : messageIdOf(message);
  const attributes = message?.Attributes as Record<string, unknown> | undefined;
  if (messageId === undefined) {
    throw new Error('the held ack is not of a message its instance received');
  }
  return { messageId, receiveCount: Number(attributes?.ApproximateReceiveCount) };
}

/**
 * The `queue message handled` line that acked `messageId` on a later receive, by any process but
 * `dead`; a retry on the way is skipped.
 */
function handledAgain(messageId: string, dead: Instance): Promise<LogRecord> {
  return pollUntil(
    `the message whose ack died with ${dead.name} handled again`,
    async () =>
      env.started
        .filter((instance) => instance !== dead)
        .flatMap((instance) => instance.withMessage('queue message handled'))
        .find(
          (line) =>
            line.messageId === messageId &&
            Number(line.receiveCount) > 1 &&
            line.disposition === 'ACK',
        ),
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

    /**
     * Right before a death: holds the lock of `bet`'s wallet, sends the bet to the instance that
     * holds `taken`, ahead of the load waiting for a free slot, and waits until PostgreSQL shows
     * that bet waiting for the lock. Nothing of the load is awaited here.
     */
    const prepare = async (taken: Taken, bet: HttpBet): Promise<Ready> => {
      const instance = current(taken.held.instance);
      expect(instance.running).toBe(true);
      const held = heldMessageOf(taken.held);
      const lock = await holdWalletLocks(env.db.orm, [String(bet.body.walletId)]);
      locks.add(lock);
      const answer = client.submit(
        bet,
        NAMES.indexOf(instance.name as (typeof NAMES)[number]),
        true,
      );
      answer.catch(() => {});
      try {
        await waitForWaitersFrom(env.db, lock.pid, [instance.name]);
      } catch (error) {
        throw ageOf(taken) >= KILL_WITHIN_MS
          ? tooLate(taken, 'the bet not seen waiting for the lock yet', error)
          : error;
      }
      return { taken, instance, held, lock, answer };
    };

    /** Signals a ready instance; the counts are read right before the signal, sent synchronously. */
    const cutShort = async (ready: Ready, signal: 'SIGKILL' | 'SIGTERM'): Promise<Death> => {
      const { taken, instance, held, lock } = ready;
      // Still the point the test wants: the held call is open, and its caller has not given it up.
      expect({ callerGone: taken.callerGone() }).toEqual({ callerGone: false });
      const blockedInPostgres = await sessionsBlockedBy(env.db, lock.pid, instance.name);
      withinWindow(taken, held.messageId, 'the signal not sent yet');
      const heldForMs = ageOf(taken);
      const unacked = unackedAt(taken.held.proxy);
      const httpInFlight = client.limit.of(instance.name);
      const httpAnswered = client.answered;
      const handled = handledCount();
      const signalledAt = performance.now();
      let code: number;
      if (signal === 'SIGTERM') {
        const exit = instance.terminate();
        // The stop has begun with the message and the bet still in progress, held by the test;
        // only then are they let go, for the graceful stop to finish them.
        await instance.waitForLog('workers stopping', (line) => line.msg === 'workers stopping');
        withinWindow(taken, held.messageId, 'the stop just begun, the held work not let go yet,');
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
        blockedInPostgres,
        waitingAnswer: ready.answer,
        httpAnswered,
        handled,
        code,
        exitMs,
      };
    };

    // Armed before the first message is sent, so the first hold takes the first ack of the load.
    const acks = holdTwoAcks();
    const heads = valuesOf(loads.map((load) => sendInOrder(load.walletId, load.head)));
    // Awaited below; a failure that comes first is not an unhandled rejection.
    heads.catch(() => {});

    const firstTaken = await takenWithin(acks.first, 'the first ack of the load held');
    // The holder takes at most one more message per loop, so the two others take the rest of the
    // load until one of them acks (holdTwoAcks). That ack has to come within the first one's
    // window, which also holds the HTTP load started after it. Both die soon after, and the
    // messages of both come back within the same visibility timeout.
    let secondTaken: Taken;
    try {
      secondTaken = await takenWithin(
        acks.second,
        'an ack of one of the two others held',
        Math.max(KILL_WITHIN_MS - ageOf(firstTaken), 0),
      );
    } catch (error) {
      throw tooLate(firstTaken, 'no ack of the two others held yet', error);
    }
    // The HTTP load starts now, so that both deaths come in the middle of it; started with the
    // queue load, it ends before the first ack on an idle machine.
    const bets = interleave(loads.map((load) => load.httpBets));
    const http = valuesOf(bets.map((bet, index) => client.submit(bet, index)));
    http.catch(() => {});
    // Each death is made ready only once its share of the load was answered: from the bet waiting
    // for the lock to the signal, nothing of the load is awaited.
    await answeredPast(client, FIRST_DEATH_AFTER, firstTaken);
    const first = await cutShort(await prepare(firstTaken, waitingBets[0]), 'SIGKILL');
    await answeredPast(client, SECOND_DEATH_AFTER, secondTaken);
    const second = await cutShort(await prepare(secondTaken, waitingBets[1]), SECOND_STOP);
    await valuesOf([env.start(first.instance.name), env.start(second.instance.name)]);

    // The end of the load: the bets the refunds wait for, once both instances are back.
    await heads;
    await valuesOf(loads.map((load) => sendInOrder(load.walletId, load.tail)));
    const firstWaiting = await first.waitingAnswer;
    const secondWaiting = await second.waitingAnswer;
    const answers = [...(await http), firstWaiting, secondWaiting];
    // A killed instance never acked its message: another process receives it again.
    const again = await handledAgain(first.heldMessageId, first.instance);
    const secondAgain =
      second.signal === 'SIGKILL'
        ? await handledAgain(second.heldMessageId, second.instance)
        : undefined;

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
    // The killed instance had applied its message: the ack only goes after the commit, so it
    // came back as a duplicate. Its bet, cut off with the connection, went to another process.
    expect(again).toMatchObject({ disposition: 'ACK', reason: 'DUPLICATE_DELIVERY' });
    expect({
      resent: firstWaiting.attempts > 1,
      byAnotherProcess: firstWaiting.instance !== first.instance,
    }).toEqual({ resent: true, byAnotherProcess: true });
    if (SIGNALS_ARE_DELIVERED) {
      // The graceful stop exits with 0 (an end by the signal would be 143).
      expect(second.code).toBe(0);
      const lines = second.instance.logs;
      const indexOf = (found: (line: LogRecord) => boolean): number => lines.findIndex(found);
      const stopping = indexOf((line) => line.msg === 'workers stopping');
      const heldAcked = indexOf(
        (line) => line.msg === 'queue message handled' && line.messageId === second.heldMessageId,
      );
      const consumerStopped = indexOf(
        (line) => line.msg === 'worker stopped' && line.worker === 'queue-consumer',
      );
      const workersStopped = indexOf((line) => line.msg === 'workers stopped');
      const hook = indexOf((line) => line.msg === 'shutdown hook executed');
      // The stop began with the held message in progress and finished it: the instance acked it
      // itself, before its consumer stopped.
      expect(lines[heldAcked]).toMatchObject({
        disposition: 'ACK',
        receiveCount: second.heldReceiveCount,
      });
      expect(stopping).toBeGreaterThanOrEqual(0);
      expect(heldAcked).toBeGreaterThan(stopping);
      expect(consumerStopped).toBeGreaterThan(heldAcked);
      expect(workersStopped).toBeGreaterThan(consumerStopped);
      expect(hook).toBeGreaterThan(workersStopped);
      expect(second.instance.withMessage('shutdown hook executed')[0]?.signal).toBe('SIGTERM');
      expect(second.instance.stderr()).toBe('');
      // It also answered the bet that waited for the lock, on its first attempt.
      expect({
        attempts: secondWaiting.attempts,
        bySameProcess: secondWaiting.instance === second.instance,
      }).toEqual({ attempts: 1, bySameProcess: true });
    } else {
      expect(second.code).toBe(137);
      expect(secondAgain).toMatchObject({ disposition: 'ACK', reason: 'DUPLICATE_DELIVERY' });
      expect({
        resent: secondWaiting.attempts > 1,
        byAnotherProcess: secondWaiting.instance !== second.instance,
      }).toEqual({ resent: true, byAnotherProcess: true });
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
    const unanswered = firstTaken.held.proxy
      .callsOf('ReceiveMessage')
      .filter((call) => call.mode === 'hang').length;
    const told = (death: Death): string =>
      `${death.instance.name} ${death.signal} at ${death.httpAnswered}/${allBets.length} HTTP answered (${death.handled} handled) ` +
      `with ${death.unacked} messages received and not acked (the held ack's message on receive ${death.heldReceiveCount}), ` +
      `${death.httpInFlight} HTTP requests in flight and ${death.blockedInPostgres} of its sessions blocked by the test's lock, ` +
      `${Math.round(death.heldForMs)} ms after its ack was held, exit in ${Math.round(death.exitMs)} ms`;
    console.info(
      `restart: ${told(first)}; ${told(second)}; ` +
        `the second ack held ${Math.round(secondTaken.heldAt - firstTaken.heldAt)} ms after the first, ` +
        `${unanswered} receives of ${first.instance.name} left unanswered after its ack was held; ` +
        `the first held message handled again on receive ${again.receiveCount} as ${again.reason}; ` +
        `${client.resent} HTTP resends, ${replays} replays, at most ${client.limit.peak} in flight per instance; ` +
        `${redelivered} messages received more than once`,
    );
    // Each death cut work short, in the middle of the HTTP load: more than a quarter, then half, of
    // it was answered, and the dying instance had a message received and not acked and a bet it
    // could not answer, which PostgreSQL showed waiting for the test's lock right before the
    // signal. The killed one's message came back to be received again.
    expect(first.unacked).toBeGreaterThan(0);
    expect(second.unacked).toBeGreaterThan(0);
    expect(first.httpInFlight).toBeGreaterThan(0);
    expect(second.httpInFlight).toBeGreaterThan(0);
    expect(first.httpAnswered).toBeGreaterThan(FIRST_DEATH_AFTER);
    expect(second.httpAnswered).toBeGreaterThan(SECOND_DEATH_AFTER);
    expect(first.blockedInPostgres).toBeGreaterThan(0);
    expect(second.blockedInPostgres).toBeGreaterThan(0);
    expect(client.resent).toBeGreaterThan(0);
    expect(redelivered).toBeGreaterThan(0);
  });
});
