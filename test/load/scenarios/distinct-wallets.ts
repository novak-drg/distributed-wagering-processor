import { Money } from '../../../src/shared/money.ts';
import {
  answeredProcessed,
  CURRENCY,
  clientAnswerOf,
  externalTransactionIdOf,
  idempotencyKeyOf,
  type LoadWallet,
  liveApi,
  openWallets,
  postTransaction,
  requestRecordOf,
  runHttpRepetition,
  type TransactionSubmission,
} from '../support/repetition.ts';
import type { CheckResult } from '../support/report.ts';
import {
  answersMatchDatabase,
  balancesMatchClient,
  betsAsExpected,
  type ClientAnswer,
  KNOWN_OUTCOME_STATUSES,
  noTransactionNotSent,
  type ResolvedOutcome,
  resolveOutcomes,
  settledStatus,
  storedBalances,
  storedTransactionsOf,
  unknownOutcomesResolved,
} from '../support/verify.ts';
import type { Scenario, ScenarioContext } from './scenario.ts';

// Throughput without contention: client w only uses wallets 4w to 4w + 3, in turn, so no two
// requests are ever in flight on the same wallet. Every request is a new BET of 1.00.

export const WALLETS_PER_CLIENT = 4;
const INITIAL_BALANCE = '1000000.00';
export const BET_AMOUNT = '1.00';
const ROUND_ID = 'round-distinct';
const GAME_ID = 'game-load';
const EXPECTED_STATUSES: ReadonlySet<number> = new Set([200]);

/** One BET the client sent, with what it was answered. */
export interface SentBet {
  readonly walletId: string;
  readonly answer: ClientAnswer;
}

/** The wallet client `worker` uses on its `iteration`-th request. */
export function walletIndexOf(worker: number, iteration: number): number {
  return worker * WALLETS_PER_CLIENT + (iteration % WALLETS_PER_CLIENT);
}

/**
 * The balance each wallet must end with: its initial balance minus 1.00 for every BET whose
 * outcome, known or looked up, is PROCESSED. A debit the server applied twice breaks it even when
 * the ledger agrees with itself.
 */
export function expectedBalances(
  wallets: readonly LoadWallet[],
  sent: readonly SentBet[],
  resolved: ReadonlyMap<string, ResolvedOutcome>,
): Map<string, string> {
  const balances = new Map(
    wallets.map((wallet) => [
      wallet.id,
      Money.from({ amount: wallet.initialBalance, currency: CURRENCY }),
    ]),
  );
  const bet = Money.from({ amount: BET_AMOUNT, currency: CURRENCY });
  for (const { walletId, answer } of sent) {
    const balance = balances.get(walletId);
    if (balance !== undefined && settledStatus(answer, resolved) === 'PROCESSED') {
      balances.set(walletId, balance.subtract(bet));
    }
  }
  return new Map([...balances].map(([walletId, balance]) => [walletId, balance.toJSON().amount]));
}

/**
 * The oracle of BETs of 1.00, once the system is quiet: the unknown outcomes looked up, every BET
 * PROCESSED, the answers against the database, nothing stored that was not sent, and each
 * wallet's balance.
 */
export async function verifyBets(
  context: ScenarioContext,
  wallets: readonly LoadWallet[],
  sent: readonly SentBet[],
): Promise<CheckResult[]> {
  const api = liveApi(context);
  const answers = sent.map((bet) => bet.answer);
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
    betsAsExpected(answers, resolved),
    answersMatchDatabase(answers, stored, resolved),
    noTransactionNotSent(new Set(answers.map((answer) => answer.key)), stored),
    balancesMatchClient(
      expectedBalances(wallets, sent, resolved),
      await storedBalances(context.db, walletIds),
    ),
  ];
}

export const distinctWallets: Scenario = {
  name: 'distinct',

  planConcurrency(instances) {
    return instances === 1 ? [1, 32] : [64];
  },

  async runRepetition(context, concurrency, repetition) {
    if (concurrency === undefined) {
      throw new Error('the distinct scenario needs a number of clients');
    }
    const instances = context.instances.length;
    const wallets = await openWallets(context, WALLETS_PER_CLIENT * concurrency, INITIAL_BALANCE);
    const sent: SentBet[] = [];

    const request = async (worker: number, iteration: number) => {
      const wallet = wallets[walletIndexOf(worker, iteration)];
      const api = context.apis[worker % instances];
      if (wallet === undefined || api === undefined) {
        throw new Error('no wallet or instance for this client');
      }
      const externalTransactionId = externalTransactionIdOf({
        scenario: 'distinct',
        instances,
        concurrency,
        repetition,
        worker,
        iteration,
      });
      const submission: TransactionSubmission = {
        key: idempotencyKeyOf(context.providerId, externalTransactionId),
        body: {
          providerId: context.providerId,
          externalTransactionId,
          playerId: wallet.playerId,
          walletId: wallet.id,
          roundId: ROUND_ID,
          gameId: GAME_ID,
          kind: 'BET',
          money: { amount: BET_AMOUNT, currency: CURRENCY },
        },
      };
      const answer = await postTransaction(api.baseUrl, submission);
      sent.push({
        walletId: wallet.id,
        answer: clientAnswerOf(submission, externalTransactionId, answer),
      });
      return { ...requestRecordOf(answer), succeeded: answeredProcessed(answer) };
    };

    return runHttpRepetition({
      context,
      repetition,
      concurrency,
      expectedStatuses: EXPECTED_STATUSES,
      walletIds: wallets.map((wallet) => wallet.id),
      request,
      verify: () => verifyBets(context, wallets, sent),
    });
  },
};
