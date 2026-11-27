import { Money } from '../../../src/shared/money.ts';
import {
  answeredProcessed,
  CURRENCY,
  clientAnswerOf,
  externalTransactionIdOf,
  idempotencyKeyOf,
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
import type { Scenario } from './scenario.ts';

// Lock contention: every client on one wallet, each request a new BET of 0.01. The wallet's
// throughput is the inverse of how long its lock is held, with one instance or three, since the
// lock is in the database.

const INITIAL_BALANCE = '99999999.00';
const BET_AMOUNT = '0.01';
const ROUND_ID = 'round-hot';
const GAME_ID = 'game-load';
/**
 * Only 200 is expected. A 503 is a transient failure (a lock or pool wait that ran out): it counts
 * in the error rate and among the conflicts that became failures, never as a success, and the
 * oracle resolves its outcome by looking it up.
 */
const EXPECTED_STATUSES: ReadonlySet<number> = new Set([200]);

/**
 * The balance the hot wallet must end with: its initial balance minus 0.01 for every BET whose
 * outcome, known or looked up, is PROCESSED.
 */
export function expectedHotBalance(
  initialBalance: string,
  answers: readonly ClientAnswer[],
  resolved: ReadonlyMap<string, ResolvedOutcome>,
): string {
  const bet = Money.from({ amount: BET_AMOUNT, currency: CURRENCY });
  let balance = Money.from({ amount: initialBalance, currency: CURRENCY });
  for (const answer of answers) {
    if (settledStatus(answer, resolved) === 'PROCESSED') {
      balance = balance.subtract(bet);
    }
  }
  return balance.toJSON().amount;
}

export const hotWallet: Scenario = {
  name: 'hot',

  planConcurrency(instances) {
    return instances === 1 ? [32] : [64];
  },

  async runRepetition(context, concurrency, repetition) {
    if (concurrency === undefined) {
      throw new Error('the hot scenario needs a number of clients');
    }
    const instances = context.instances.length;
    const [wallet] = await openWallets(context, 1, INITIAL_BALANCE);
    if (wallet === undefined) {
      throw new Error('the hot wallet was not opened');
    }
    const answers: ClientAnswer[] = [];

    const request = async (worker: number, iteration: number) => {
      const api = context.apis[worker % instances];
      if (api === undefined) {
        throw new Error('no instance for this client');
      }
      const externalTransactionId = externalTransactionIdOf({
        scenario: 'hot',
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
      answers.push(clientAnswerOf(submission, externalTransactionId, answer));
      return { ...requestRecordOf(answer), succeeded: answeredProcessed(answer) };
    };

    const walletIds = [wallet.id];
    const verify = async (): Promise<CheckResult[]> => {
      const api = liveApi(context);
      const unknown = answers
        .filter((answer) => !KNOWN_OUTCOME_STATUSES.has(answer.status))
        .map((answer) => answer.externalTransactionId);
      const resolved =
        api === undefined || unknown.length === 0
          ? new Map<string, ResolvedOutcome>()
          : await resolveOutcomes(api, context.providerId, unknown);
      const stored = await storedTransactionsOf(context.db, walletIds);
      return [
        unknownOutcomesResolved(answers, resolved),
        betsAsExpected(answers, resolved),
        answersMatchDatabase(answers, stored, resolved),
        noTransactionNotSent(new Set(answers.map((answer) => answer.key)), stored),
        balancesMatchClient(
          new Map([[wallet.id, expectedHotBalance(wallet.initialBalance, answers, resolved)]]),
          await storedBalances(context.db, walletIds),
        ),
      ];
    };

    return runHttpRepetition({
      context,
      repetition,
      concurrency,
      expectedStatuses: EXPECTED_STATUSES,
      walletIds,
      request,
      verify,
    });
  },
};
