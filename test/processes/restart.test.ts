import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import {
  CURRENCY,
  GAME,
  IDEMPOTENCY_KEY,
  interleave,
  PROVIDER,
  ROUND,
} from '../integration/api/support.ts';
import type { LogRecord } from '../integration/support/app-factory.ts';
import { newId } from '../integration/support/fixtures.ts';
import { markSensitiveAmount, markSensitiveText } from '../integration/support/log-hygiene.ts';
import { pollUntil } from '../integration/support/poll.ts';
import { type WagerMessage, wagerMessage } from '../integration/support/wager-messages.ts';
import { expectFinalConsistency } from './support/final-consistency.ts';
import { type Instance, killAllInstances, SIGNALS_ARE_DELIVERED } from './support/instances.ts';
import { createProcessEnv, type ProcessEnv } from './support/process-env.ts';

// Restart of the service with final consistency: three instances share the database and the
// queues while an HTTP load and a queue load run. One instance is killed and started again, then
// another one is stopped (SIGTERM where signals are delivered, SIGKILL on Windows) and started
// again. Each death is triggered by the HTTP answers received so far, never by time, and the test
// proves it cut work short: HTTP bets still unanswered at each signal, requests sent again,
// messages received again. Every wallet ends equal to its ledger, and every message and every
// HTTP transaction is applied once.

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
markSensitiveAmount(OPENING_BALANCE, STAKE.amount, EXPECTED_BALANCE);

/**
 * Deaths fire once more than this many HTTP bets were answered: a quarter and a half of them, so
 * that at each signal many bets are still unanswered.
 */
const FIRST_DEATH_AFTER = HTTP_BETS / 4;
const SECOND_DEATH_AFTER = HTTP_BETS / 2;
const TRIGGER_TIMEOUT_MS = 60_000;
const TRIGGER_INTERVAL_MS = 5;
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

interface Death {
  /** HTTP bets already answered when the signal went out. */
  readonly httpAnswered: number;
  /** Handled wager transactions logged by all the instances at that moment. */
  readonly handled: number;
  readonly instance: Instance;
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
/** Ends the HTTP load and the death triggers if the test is left before they end. */
const stop = new AbortController();

beforeAll(async () => {
  env = await createProcessEnv();
  // Every start settles before the hook ends, so none is still retrying when afterAll cleans up.
  await valuesOf(NAMES.map((name) => env.start(name)));
});

afterAll(async () => {
  stop.abort();
  try {
    await env?.close();
  } finally {
    await killAllInstances();
  }
});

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

async function openWallets(): Promise<Wallet[]> {
  const wallets: Wallet[] = [];
  for (let index = 0; index < WALLETS; index += 1) {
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
  it(`ends consistent after instance-1 is killed and instance-2 is stopped by ${SECOND_STOP}, each started again, in the middle of an HTTP and a queue load`, async () => {
    const wallets = await openWallets();
    const loads = wallets.map(loadOf);
    const client = new ProviderClient(env, stop.signal);

    const bets = interleave(loads.map((load) => load.httpBets));
    const http = valuesOf(bets.map((bet, index) => client.submit(bet, index)));
    const heads = valuesOf(loads.map((load) => sendInOrder(load.walletId, load.head)));
    // Both are awaited below; a failure that comes first is not an unhandled rejection.
    http.catch(() => {});
    heads.catch(() => {});

    // The counts are read right before the signal, which goes out synchronously: nothing can be
    // answered in between.
    const killFirst = async (): Promise<Death> => {
      await answeredPast(client, FIRST_DEATH_AFTER);
      const httpAnswered = client.answered;
      const handled = handledCount();
      const instance = current('instance-1');
      const signalledAt = performance.now();
      await instance.kill();
      const code = await instance.exited;
      const exitMs = performance.now() - signalledAt;
      if (!stop.signal.aborted) {
        await env.start('instance-1');
      }
      return { httpAnswered, handled, instance, code, exitMs };
    };
    const stopSecond = async (): Promise<Death> => {
      await answeredPast(client, SECOND_DEATH_AFTER);
      const httpAnswered = client.answered;
      const handled = handledCount();
      const instance = current('instance-2');
      const signalledAt = performance.now();
      let code: number;
      if (SIGNALS_ARE_DELIVERED) {
        code = await exitWithin(instance, instance.terminate());
      } else {
        await instance.kill();
        code = await instance.exited;
      }
      const exitMs = performance.now() - signalledAt;
      if (!stop.signal.aborted) {
        await env.start('instance-2');
      }
      return { httpAnswered, handled, instance, code, exitMs };
    };
    const [first, second] = await valuesOf([killFirst(), stopSecond()]);
    if (first === undefined || second === undefined) {
      throw new Error('a death did not happen');
    }

    // The end of the load: the bets the refunds wait for, once both instances are back.
    await heads;
    await valuesOf(loads.map((load) => sendInOrder(load.walletId, load.tail)));
    const answers = await http;

    // Every bet answered as processed, after as many resends as the deaths caused.
    expect(
      answers
        .filter((answer) => answer.status !== 200 || answer.body.status !== 'PROCESSED')
        .map((answer) => ({ status: answer.status, outcome: answer.body.status })),
    ).toEqual([]);

    const messages = loads.flatMap((load) => [...load.head, ...load.tail]);
    const report = await expectFinalConsistency(env, {
      appliedMessageIds: messages.map((message) => message.messageId),
      transactions: [
        ...bets.map((bet) => ({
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
      balances: Object.fromEntries(wallets.map((wallet) => [wallet.id, EXPECTED_BALANCE])),
    });
    expect(report.wallets).toBe(WALLETS);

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

    expect(first.code).toBe(137);
    if (SIGNALS_ARE_DELIVERED) {
      // Exit 143 either way on Linux: only the log lines tell the graceful stop.
      expect(second.code).toBe(143);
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
    console.info(
      `restart: instance-1 killed at ${first.httpAnswered}/${bets.length} HTTP answered (${first.handled} handled), exit in ${Math.round(first.exitMs)} ms; ` +
        `instance-2 ${SECOND_STOP} at ${second.httpAnswered}/${bets.length} HTTP answered (${second.handled} handled), exit in ${Math.round(second.exitMs)} ms; ` +
        `${client.resent} HTTP resends, ${replays} replays, at most ${client.limit.peak} in flight per instance; ` +
        `${redelivered} messages received more than once`,
    );
    // Each death cut work short: bets were still unanswered at each signal, some went out again
    // to another instance, and some messages came back to be received again.
    expect(first.httpAnswered).toBeLessThan(bets.length);
    expect(second.httpAnswered).toBeLessThan(bets.length);
    expect(client.resent).toBeGreaterThan(0);
    expect(redelivered).toBeGreaterThan(0);
  });
});
