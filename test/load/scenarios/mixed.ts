import { Money } from '../../../src/shared/money.ts';
import type { RequestRecord } from '../support/closed-loop.ts';
import {
  CURRENCY,
  clientAnswerOf,
  externalTransactionIdOf,
  idempotencyKeyOf,
  type JsonBody,
  type LoadWallet,
  liveApi,
  openWallets,
  postTransaction,
  requestRecordOf,
  runHttpRepetition,
  type TransactionAnswer,
} from '../support/repetition.ts';
import type { CheckResult } from '../support/report.ts';
import {
  answersMatchDatabase,
  balancesMatchClient,
  type ClientAnswer,
  KNOWN_OUTCOME_STATUSES,
  NOT_EXERCISED,
  noReferenceReversedTwice,
  noTransactionNotSent,
  type ResolvedOutcome,
  resolveOutcomes,
  type StoredTransaction,
  settledStatus,
  storedBalances,
  storedTransactionsOf,
  unknownOutcomesResolved,
} from '../support/verify.ts';
import type { Scenario, ScenarioContext } from './scenario.ts';

// Replays, key conflicts, rejections and contested refunds on a few wallets whose balances go
// both ways and reach zero. Each client draws its operations from its own seeded generator; what
// it can replay, contest or refund depends on the answers it got, so a seed fixes the draws, not
// the requests. The oracle never guesses the order in which the lock served the requests: it
// checks the sums and what every outcome recorded.

const WALLETS = 16;
const INITIAL_BALANCE = '200.00';
const ROUND_ID = 'round-mixed';
const GAME_ID = 'game-load';
const EXPECTED_STATUSES: ReadonlySet<number> = new Set([200, 409, 422]);
const BET_AMOUNTS = ['1.00', '5.00', '20.00'] as const;
/** WIN amounts: 1.00 to 20.00 in steps of 1.00. */
const WIN_STEPS = 20;
// Cumulative shares of the draws: BET 45%, WIN 15%, REFUND 10%, replay 20%, conflict 10%.
const BET_UNTIL = 0.45;
const WIN_UNTIL = 0.6;
const REFUND_UNTIL = 0.7;
const REPLAY_UNTIL = 0.9;
/** The share of refunds sent twice at once. */
const CONTESTED_SHARE = 0.25;
/** What a conflict adds to the amount of the request whose key it reuses. */
const CONFLICT_DELTA = '1.00';

// ---- the client --------------------------------------------------------------------------------

/** A seeded generator of numbers in [0, 1) (mulberry32): the same seed, the same sequence. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** The seed of one client: seed × 1000 + worker. */
export function clientSeed(seed: number, worker: number): number {
  return seed * 1000 + worker;
}

export type MixedKind = 'BET' | 'WIN' | 'REFUND';

/** A new transaction of a client: what its request carries. */
export interface MixedTransaction {
  readonly key: string;
  readonly externalTransactionId: string;
  readonly walletId: string;
  readonly kind: MixedKind;
  /** Decimal text with 2 places. */
  readonly amount: string;
  /** REFUND only: the BET it reverts. */
  readonly referenceExternalTransactionId?: string;
}

/** A new transaction answered with 200 or 422: what replays and conflicts reuse. */
export interface AnsweredTransaction {
  readonly transaction: MixedTransaction;
  readonly answer: TransactionAnswer;
}

export type MixedOperation =
  /** A new BET, WIN or REFUND. */
  | { readonly type: 'new'; readonly transaction: MixedTransaction }
  /** The same refund twice at once, under two keys and two provider transaction ids. */
  | {
      readonly type: 'contested';
      readonly transactions: readonly [MixedTransaction, MixedTransaction];
    }
  /** The same key and the same body again. */
  | { readonly type: 'replay'; readonly original: AnsweredTransaction }
  /** The same key with another amount. */
  | { readonly type: 'conflict'; readonly original: AnsweredTransaction; readonly amount: string };

/** One operation and its answers: one per request, in the order of its transactions. */
export interface MixedRecord {
  readonly operation: MixedOperation;
  readonly answers: readonly TransactionAnswer[];
}

export interface MixedClientOptions {
  readonly seed: number;
  readonly walletIds: readonly string[];
  /** The provider transaction id of the client's n-th new transaction, counted from 0. */
  readonly externalIdOf: (sequence: number) => string;
  readonly keyOf: (externalTransactionId: string) => string;
}

const pick = <T>(items: readonly T[], roll: number): T | undefined =>
  items[Math.floor(roll * items.length)];

/** Removes and returns the item at `roll` of `items`, moving the last one into its place. */
function takeAt<T>(items: T[], roll: number): T | undefined {
  const index = Math.floor(roll * items.length);
  const item = items[index];
  if (item === undefined) {
    return undefined;
  }
  const last = items.pop();
  if (last !== undefined && index < items.length) {
    items[index] = last;
  }
  return item;
}

const plus = (amount: string, delta: string): string =>
  Money.from({ amount, currency: CURRENCY })
    .add(Money.from({ amount: delta, currency: CURRENCY }))
    .toJSON().amount;

/** The transactions of a new or contested operation; none for a replay or a conflict. */
export function newTransactionsOf(operation: MixedOperation): readonly MixedTransaction[] {
  switch (operation.type) {
    case 'new':
      return [operation.transaction];
    case 'contested':
      return operation.transactions;
    default:
      return [];
  }
}

/**
 * One client of the mixed scenario: draws its next operation and learns from the answers what it
 * may replay, conflict with or refund. Every operation takes five draws, whatever it turns out to
 * be, so the draws of a seed never depend on the answers.
 */
export class MixedClient {
  private readonly random: () => number;
  /** New transactions answered with 200 or 422. */
  private readonly answered: AnsweredTransaction[] = [];
  /** BETs answered PROCESSED and not chosen for a refund yet. */
  private readonly refundable: AnsweredTransaction[] = [];
  private sequence = 0;

  constructor(private readonly options: MixedClientOptions) {
    if (options.walletIds.length === 0) {
      throw new Error('a mixed client needs wallets');
    }
    this.random = seededRandom(options.seed);
  }

  next(): MixedOperation {
    const roll = this.random();
    const walletRoll = this.random();
    const amountRoll = this.random();
    const pickRoll = this.random();
    const contestRoll = this.random();

    const walletId = pick(this.options.walletIds, walletRoll) ?? '';
    const bet = (): MixedOperation => ({
      type: 'new',
      transaction: this.create('BET', walletId, pick(BET_AMOUNTS, amountRoll) ?? '1.00'),
    });
    if (roll < BET_UNTIL) {
      return bet();
    }
    if (roll < WIN_UNTIL) {
      const amount = `${Math.floor(amountRoll * WIN_STEPS) + 1}.00`;
      return { type: 'new', transaction: this.create('WIN', walletId, amount) };
    }
    if (roll < REFUND_UNTIL) {
      const reverted = takeAt(this.refundable, pickRoll)?.transaction;
      if (reverted === undefined) {
        return bet();
      }
      const refund = () =>
        this.create('REFUND', reverted.walletId, reverted.amount, reverted.externalTransactionId);
      return contestRoll < CONTESTED_SHARE
        ? { type: 'contested', transactions: [refund(), refund()] }
        : { type: 'new', transaction: refund() };
    }
    const original = pick(this.answered, pickRoll);
    if (original === undefined) {
      return bet();
    }
    if (roll < REPLAY_UNTIL) {
      return { type: 'replay', original };
    }
    return {
      type: 'conflict',
      original,
      amount: plus(original.transaction.amount, CONFLICT_DELTA),
    };
  }

  /** What the answers of an operation make available to replay, conflict with or refund. */
  record({ operation, answers }: MixedRecord): void {
    for (const [index, transaction] of newTransactionsOf(operation).entries()) {
      const answer = answers[index];
      if (answer === undefined || (answer.status !== 200 && answer.status !== 422)) {
        continue;
      }
      const answered = { transaction, answer };
      this.answered.push(answered);
      if (
        transaction.kind === 'BET' &&
        answer.status === 200 &&
        answer.body?.status === 'PROCESSED'
      ) {
        this.refundable.push(answered);
      }
    }
  }

  private create(
    kind: MixedKind,
    walletId: string,
    amount: string,
    referenceExternalTransactionId?: string,
  ): MixedTransaction {
    const externalTransactionId = this.options.externalIdOf(this.sequence);
    this.sequence += 1;
    return {
      key: this.options.keyOf(externalTransactionId),
      externalTransactionId,
      walletId,
      kind,
      amount,
      ...(referenceExternalTransactionId === undefined ? {} : { referenceExternalTransactionId }),
    };
  }
}

// ---- the requests ------------------------------------------------------------------------------

/** Where one client's requests go. */
export interface MixedTarget {
  readonly providerId: string;
  readonly wallets: ReadonlyMap<string, LoadWallet>;
  /** The client's own instance: its new transactions. */
  readonly baseUrl: string;
  /**
   * The next instance: replays, conflicts and the second request of a contested refund, so that
   * with more than one instance they cross processes. The same as baseUrl with one instance.
   */
  readonly otherBaseUrl: string;
}

/** The body of a request for `transaction`, with `amount` as its amount. */
export function bodyOf(
  providerId: string,
  wallet: LoadWallet,
  transaction: MixedTransaction,
  amount: string,
): JsonBody {
  return {
    providerId,
    externalTransactionId: transaction.externalTransactionId,
    playerId: wallet.playerId,
    walletId: wallet.id,
    roundId: ROUND_ID,
    gameId: GAME_ID,
    kind: transaction.kind,
    money: { amount, currency: CURRENCY },
    ...(transaction.referenceExternalTransactionId === undefined
      ? {}
      : { referenceExternalTransactionId: transaction.referenceExternalTransactionId }),
  };
}

/** Sends the requests of an operation, a contested refund's two at once, and records the answers. */
export async function sendOperation(
  target: MixedTarget,
  operation: MixedOperation,
): Promise<MixedRecord> {
  const send = (transaction: MixedTransaction, amount: string, baseUrl: string) => {
    const wallet = target.wallets.get(transaction.walletId);
    if (wallet === undefined) {
      throw new Error('a mixed transaction on a wallet of another repetition');
    }
    return postTransaction(baseUrl, {
      key: transaction.key,
      body: bodyOf(target.providerId, wallet, transaction, amount),
    });
  };
  let answers: TransactionAnswer[];
  switch (operation.type) {
    case 'new':
      answers = [await send(operation.transaction, operation.transaction.amount, target.baseUrl)];
      break;
    case 'contested': {
      const [first, second] = operation.transactions;
      answers = await Promise.all([
        send(first, first.amount, target.baseUrl),
        send(second, second.amount, target.otherBaseUrl),
      ]);
      break;
    }
    case 'replay': {
      const { transaction } = operation.original;
      answers = [await send(transaction, transaction.amount, target.otherBaseUrl)];
      break;
    }
    case 'conflict':
      answers = [await send(operation.original.transaction, operation.amount, target.otherBaseUrl)];
      break;
  }
  return { operation, answers };
}

/**
 * The closed loop's record of an operation. A contested refund is one operation of its client
 * with two answers: the record is the one with a status the scenario does not expect, if any,
 * otherwise the one that is not 200, so the error rate and the codes still show what went wrong.
 */
export function operationRecordOf(answers: readonly TransactionAnswer[]): RequestRecord {
  const chosen =
    answers.find((answer) => !EXPECTED_STATUSES.has(answer.status)) ??
    answers.find((answer) => answer.status !== 200) ??
    answers[0];
  return chosen === undefined ? { status: 0, code: 'NoRequest' } : requestRecordOf(chosen);
}

const answeredAs = (
  answer: TransactionAnswer | undefined,
  status: number,
  transactionStatus: string,
  failureCode?: string,
): boolean =>
  answer !== undefined &&
  answer.status === status &&
  answer.body?.status === transactionStatus &&
  (failureCode === undefined || answer.body?.failureCode === failureCode);

/**
 * Whether the answers of an operation are the success it expects: a new BET 200 PROCESSED or 422
 * for insufficient funds, a new WIN or REFUND 200 PROCESSED, a contested refund one 200 PROCESSED
 * and one 422 already reversed, a replay the original's answer, a conflict 409. A 503 or no answer
 * never is.
 */
export function operationSucceeded({ operation, answers }: MixedRecord): boolean {
  const [first, second] = answers;
  switch (operation.type) {
    case 'new':
      return (
        answeredAs(first, 200, 'PROCESSED') ||
        (operation.transaction.kind === 'BET' &&
          answeredAs(first, 422, 'REJECTED', 'INSUFFICIENT_FUNDS'))
      );
    case 'contested': {
      const reversed = (answer: TransactionAnswer | undefined) =>
        answeredAs(answer, 422, 'REJECTED', 'REFERENCE_ALREADY_REVERSED');
      return (
        (answeredAs(first, 200, 'PROCESSED') && reversed(second)) ||
        (reversed(first) && answeredAs(second, 200, 'PROCESSED'))
      );
    }
    case 'replay':
      return first !== undefined && sameAsOriginal(first, operation.original.answer);
    case 'conflict':
      return first?.status === 409 && first.body?.code === 'IDEMPOTENCY_KEY_CONFLICT';
  }
}

/** The closed loop's record of an operation: its answer, whether it succeeded, its requests. */
export function loopRecordOf(record: MixedRecord): RequestRecord {
  return {
    ...operationRecordOf(record.answers),
    succeeded: operationSucceeded(record),
    requests: record.answers.length,
  };
}

// ---- the oracle --------------------------------------------------------------------------------

/** A new transaction the client sent, with its answer as the database checks compare it. */
export interface SentTransaction {
  readonly transaction: MixedTransaction;
  readonly answer: ClientAnswer;
  readonly raw: TransactionAnswer;
  /** One of a refund sent twice at once. */
  readonly contested: boolean;
}

/** Every new transaction of the records, a contested refund's two included, in order. */
export function sentTransactionsOf(records: readonly MixedRecord[]): SentTransaction[] {
  const sent: SentTransaction[] = [];
  for (const { operation, answers } of records) {
    for (const [index, transaction] of newTransactionsOf(operation).entries()) {
      const raw = answers[index] ?? { status: 0, errorName: 'NoAnswer' };
      // clientAnswerOf reads the key and what the body asks for: kind, wallet and amount.
      const submission = {
        key: transaction.key,
        body: {
          kind: transaction.kind,
          walletId: transaction.walletId,
          money: { amount: transaction.amount, currency: CURRENCY },
        },
      };
      sent.push({
        transaction,
        answer: clientAnswerOf(submission, transaction.externalTransactionId, raw),
        raw,
        contested: operation.type === 'contested',
      });
    }
  }
  return sent;
}

/** A response the server decided, as opposed to none or a transient failure (0 or 5xx). */
const isAnswered = (status: number): boolean => status !== 0 && status < 500;

/**
 * What a new transaction ended as: PROCESSED, REJECTED:<failureCode>, NOT_APPLIED (looked up and
 * never stored), UNRESOLVED (the lookup failed) or, for an answer that is neither 200 PROCESSED
 * nor 422 REJECTED, its status and transaction status.
 */
export function outcomeOf(
  answer: ClientAnswer,
  resolved: ReadonlyMap<string, ResolvedOutcome>,
): string {
  if (isAnswered(answer.status)) {
    if (answer.status === 200 && answer.transactionStatus === 'PROCESSED') {
      return 'PROCESSED';
    }
    if (answer.status === 422 && answer.transactionStatus === 'REJECTED') {
      return `REJECTED:${answer.failureCode}`;
    }
    return `HTTP ${answer.status} ${answer.transactionStatus ?? ''}`.trim();
  }
  const outcome = resolved.get(answer.externalTransactionId);
  if (outcome === undefined || outcome.found === 'unknown') {
    return 'UNRESOLVED';
  }
  if (!outcome.found) {
    return 'NOT_APPLIED';
  }
  return outcome.status === 'REJECTED' ? `REJECTED:${outcome.failureCode}` : outcome.status;
}

/** Outcomes each kind may end with; NOT_APPLIED only comes from a lookup. */
const EXPECTED_OUTCOMES: Readonly<Record<MixedKind, ReadonlySet<string>>> = {
  BET: new Set(['PROCESSED', 'REJECTED:INSUFFICIENT_FUNDS', 'NOT_APPLIED']),
  WIN: new Set(['PROCESSED', 'NOT_APPLIED']),
  REFUND: new Set(['PROCESSED', 'NOT_APPLIED']),
};

/**
 * The balance each wallet must end with: its initial balance minus every BET and plus every WIN
 * and REFUND whose outcome, known or looked up, is PROCESSED, at the amounts the client sent.
 * Replays and conflicts move nothing.
 */
export function expectedBalances(
  wallets: readonly LoadWallet[],
  records: readonly MixedRecord[],
  resolved: ReadonlyMap<string, ResolvedOutcome>,
): Map<string, string> {
  const balances = new Map(
    wallets.map((wallet) => [
      wallet.id,
      Money.from({ amount: wallet.initialBalance, currency: CURRENCY }),
    ]),
  );
  for (const { transaction, answer } of sentTransactionsOf(records)) {
    const balance = balances.get(transaction.walletId);
    if (balance === undefined || settledStatus(answer, resolved) !== 'PROCESSED') {
      continue;
    }
    const amount = Money.from({ amount: transaction.amount, currency: CURRENCY });
    balances.set(
      transaction.walletId,
      transaction.kind === 'BET' ? balance.subtract(amount) : balance.add(amount),
    );
  }
  return new Map([...balances].map(([walletId, balance]) => [walletId, balance.toJSON().amount]));
}

/**
 * Every new BET ended PROCESSED or REJECTED for insufficient funds, every WIN and every refund
 * not contested PROCESSED, and no first answer said it was a replay. Contested refunds are
 * checked as pairs; an unresolved outcome is left to the check of unknown outcomes.
 */
export function answersAsExpected(
  records: readonly MixedRecord[],
  resolved: ReadonlyMap<string, ResolvedOutcome>,
): CheckResult {
  let checked = 0;
  let unexpected = 0;
  let markedReplay = 0;
  for (const { transaction, answer, raw, contested } of sentTransactionsOf(records)) {
    if (raw.body?.idempotentReplay === true) {
      markedReplay += 1;
    }
    const outcome = outcomeOf(answer, resolved);
    if (contested || outcome === 'UNRESOLVED') {
      continue;
    }
    checked += 1;
    if (!EXPECTED_OUTCOMES[transaction.kind].has(outcome)) {
      unexpected += 1;
    }
  }
  return {
    name: 'answers as their operation expects',
    passed: checked > 0 && unexpected === 0 && markedReplay === 0,
    detail: `${checked === 0 ? `${NOT_EXERCISED}: ` : ''}${checked} new transactions settled, ${unexpected} unlike their kind expects; ${markedReplay} first answers marked as replays`,
  };
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

/** "<amount> <currency>" of a balance in a body; undefined when the body has none. */
function balanceOf(body: JsonBody | undefined): string | undefined {
  const balance = body?.balance;
  if (typeof balance !== 'object' || balance === null) {
    return undefined;
  }
  const { amount, currency } = balance as Record<string, unknown>;
  return `${text(amount)} ${text(currency)}`;
}

/** Whether a replay answered exactly what its original did, marked as a replay. */
function sameAsOriginal(replay: TransactionAnswer, original: TransactionAnswer): boolean {
  return (
    replay.status === original.status &&
    text(replay.body?.transactionId) === text(original.body?.transactionId) &&
    text(replay.body?.status) === text(original.body?.status) &&
    text(replay.body?.failureCode) === text(original.body?.failureCode) &&
    balanceOf(replay.body) === balanceOf(original.body) &&
    replay.body?.idempotentReplay === true
  );
}

/**
 * Every replay that got an answer returned exactly the original's: the same HTTP status,
 * transactionId, status, failureCode and balance (the one observed when the original was decided),
 * with idempotentReplay: true. A replay without an answer (0 or 5xx) is counted apart.
 */
export function replaysReturnTheOriginal(records: readonly MixedRecord[]): CheckResult {
  let compared = 0;
  let differ = 0;
  let unanswered = 0;
  for (const { operation, answers } of records) {
    if (operation.type !== 'replay') {
      continue;
    }
    const replay = answers[0];
    if (replay === undefined || !isAnswered(replay.status)) {
      unanswered += 1;
      continue;
    }
    compared += 1;
    if (!sameAsOriginal(replay, operation.original.answer)) {
      differ += 1;
    }
  }
  return {
    name: 'replays return the original',
    passed: compared > 0 && differ === 0,
    detail: `${compared === 0 ? `${NOT_EXERCISED}: ` : ''}${compared} replays compared, ${differ} differ, ${unanswered} without an answer`,
  };
}

/**
 * Every conflict that got an answer was 409 IDEMPOTENCY_KEY_CONFLICT, and under each key a conflict
 * reused the database still holds the original transaction, at the original amount.
 */
export function keyConflictsAppliedNothing(
  records: readonly MixedRecord[],
  stored: readonly StoredTransaction[],
): CheckResult {
  const byKey = new Map(stored.map((transaction) => [transaction.idempotencyKey, transaction]));
  let conflicts = 0;
  let wrongAnswer = 0;
  let unanswered = 0;
  let changed = 0;
  for (const { operation, answers } of records) {
    if (operation.type !== 'conflict') {
      continue;
    }
    conflicts += 1;
    const answer = answers[0];
    if (answer === undefined || !isAnswered(answer.status)) {
      unanswered += 1;
    } else if (answer.status !== 409 || answer.body?.code !== 'IDEMPOTENCY_KEY_CONFLICT') {
      wrongAnswer += 1;
    }
    const { transaction, answer: original } = operation.original;
    const row = byKey.get(transaction.key);
    if (
      row === undefined ||
      row.id !== text(original.body?.transactionId) ||
      row.amount !== transaction.amount
    ) {
      changed += 1;
    }
  }
  return {
    name: 'key conflicts applied nothing',
    passed: conflicts > 0 && wrongAnswer === 0 && changed === 0,
    detail: `${conflicts === 0 ? `${NOT_EXERCISED}: ` : ''}${conflicts} conflicts, ${wrongAnswer} not answered 409 IDEMPOTENCY_KEY_CONFLICT, ${unanswered} without an answer; ${changed} keys no longer holding the original transaction`,
  };
}

/**
 * Of each refund sent twice at once, exactly one ended PROCESSED and the other REJECTED with
 * REFERENCE_ALREADY_REVERSED. A pair with a request that never reached the server (looked up and
 * not stored) is counted apart: the other may only be PROCESSED or not stored either.
 */
export function contestedRefundsOneEach(
  records: readonly MixedRecord[],
  resolved: ReadonlyMap<string, ResolvedOutcome>,
): CheckResult {
  let pairs = 0;
  let oneEach = 0;
  let incomplete = 0;
  let unresolved = 0;
  let wrong = 0;
  for (const record of records) {
    if (record.operation.type !== 'contested') {
      continue;
    }
    pairs += 1;
    const outcomes = sentTransactionsOf([record])
      .map(({ answer }) => outcomeOf(answer, resolved))
      .sort();
    const [first, second] = outcomes;
    if (outcomes.includes('UNRESOLVED')) {
      unresolved += 1;
    } else if (first === 'PROCESSED' && second === 'REJECTED:REFERENCE_ALREADY_REVERSED') {
      oneEach += 1;
    } else if (first === 'NOT_APPLIED' && (second === 'NOT_APPLIED' || second === 'PROCESSED')) {
      incomplete += 1;
    } else {
      wrong += 1;
    }
  }
  return {
    name: 'contested refunds: one applied, one already reversed',
    passed: pairs > 0 && wrong === 0 && unresolved === 0,
    detail: `${pairs === 0 ? `${NOT_EXERCISED}: ` : ''}${pairs} refunds sent twice at once: ${oneEach} with one applied and one rejected as already reversed, ${wrong} otherwise, ${incomplete} with a request never stored, ${unresolved} unresolved`,
  };
}

/**
 * The oracle of a mixed repetition, once the system is quiet: the unknown outcomes looked up, the
 * answers against the database, the sums, what each kind of operation expects, the replays, the
 * conflicts and the contested refunds.
 */
export async function verifyMixed(
  context: ScenarioContext,
  wallets: readonly LoadWallet[],
  records: readonly MixedRecord[],
): Promise<CheckResult[]> {
  const api = liveApi(context);
  const answers = sentTransactionsOf(records).map((sent) => sent.answer);
  const unknown = answers
    .filter((answer) => !KNOWN_OUTCOME_STATUSES.has(answer.status))
    .map((answer) => answer.externalTransactionId);
  const resolved =
    api === undefined || unknown.length === 0
      ? new Map<string, ResolvedOutcome>()
      : await resolveOutcomes(api, context.providerId, unknown);
  const walletIds = wallets.map((wallet) => wallet.id);
  const stored = await storedTransactionsOf(context.db, walletIds);
  return [
    unknownOutcomesResolved(answers, resolved),
    answersMatchDatabase(answers, stored, resolved),
    noTransactionNotSent(new Set(answers.map((answer) => answer.key)), stored),
    balancesMatchClient(
      expectedBalances(wallets, records, resolved),
      await storedBalances(context.db, walletIds),
    ),
    answersAsExpected(records, resolved),
    replaysReturnTheOriginal(records),
    keyConflictsAppliedNothing(records, stored),
    contestedRefundsOneEach(records, resolved),
    await noReferenceReversedTwice(context.db, walletIds, { exercised: true }),
  ];
}

export const mixed: Scenario = {
  name: 'mixed',

  planConcurrency(instances) {
    return instances === 1 ? [32] : [64];
  },

  async runRepetition(context, concurrency, repetition) {
    if (concurrency === undefined) {
      throw new Error('the mixed scenario needs a number of clients');
    }
    const instances = context.instances.length;
    const wallets = await openWallets(context, WALLETS, INITIAL_BALANCE);
    const walletsById = new Map(wallets.map((wallet) => [wallet.id, wallet]));
    const walletIds = wallets.map((wallet) => wallet.id);
    const clients = Array.from(
      { length: concurrency },
      (_, worker) =>
        new MixedClient({
          seed: clientSeed(context.options.seed, worker),
          walletIds,
          // Each new transaction of a client takes the next number; a replay or a conflict
          // reuses its original's id and key.
          externalIdOf: (sequence) =>
            externalTransactionIdOf({
              scenario: 'mixed',
              instances,
              concurrency,
              repetition,
              worker,
              iteration: sequence,
            }),
          keyOf: (externalTransactionId) =>
            idempotencyKeyOf(context.providerId, externalTransactionId),
        }),
    );
    const records: MixedRecord[] = [];

    const request = async (worker: number): Promise<RequestRecord> => {
      const client = clients[worker];
      const api = context.apis[worker % instances];
      const other = context.apis[(worker + 1) % instances];
      if (client === undefined || api === undefined || other === undefined) {
        throw new Error('no client or instance for this worker');
      }
      const record = await sendOperation(
        {
          providerId: context.providerId,
          wallets: walletsById,
          baseUrl: api.baseUrl,
          otherBaseUrl: other.baseUrl,
        },
        client.next(),
      );
      client.record(record);
      records.push(record);
      return loopRecordOf(record);
    };

    return runHttpRepetition({
      context,
      repetition,
      concurrency,
      expectedStatuses: EXPECTED_STATUSES,
      walletIds,
      request,
      verify: () => verifyMixed(context, wallets, records),
    });
  },
};
