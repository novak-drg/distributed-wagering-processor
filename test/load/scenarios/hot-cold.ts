import { MAX_CONCURRENCY } from '../support/args.ts';
import type { RequestRecord } from '../support/closed-loop.ts';
import {
  answeredProcessed,
  CURRENCY,
  clientAnswerOf,
  externalTransactionIdOf,
  idempotencyKeyOf,
  type LoadWallet,
  openWallets,
  postTransaction,
  requestRecordOf,
  runHttpRepetition,
  type TransactionSubmission,
} from '../support/repetition.ts';
import {
  BET_AMOUNT,
  type SentBet,
  verifyBets,
  WALLETS_PER_CLIENT,
  walletIndexOf,
} from './distinct-wallets.ts';
import type { Scenario } from './scenario.ts';

// A hot wallet beside cold ones, on the same instances and in the same window: what the lock queue
// of one wallet does to requests for others, which share its instances' connection pools. The
// first COLD_CLIENTS clients of a block use wallets of their own, as in the distinct scenario; the
// others all send to one wallet. A block of COLD_CLIENTS clients has no hot wallet: it is the cold
// wallets' baseline, on the same instances, just before. Every request is a new BET of 1.00.

/** Clients on cold wallets in every block, few next to the hot wallet's. */
export const COLD_CLIENTS = 4;
const INITIAL_BALANCE = '1000000.00';
const ROUND_ID = 'round-hot-cold';
const GAME_ID = 'game-load';
const EXPECTED_STATUSES: ReadonlySet<number> = new Set([200]);

/** A block's clients: the cold ones first, every other one on the hot wallet. */
export function clientsOf(concurrency: number): { readonly cold: number; readonly hot: number } {
  const cold = Math.min(COLD_CLIENTS, concurrency);
  return { cold, hot: concurrency - cold };
}

export const hotCold: Scenario = {
  name: 'hot-cold',

  planConcurrency() {
    // The baseline, then as many clients as the generator holds, 60 of them on the hot wallet.
    return [COLD_CLIENTS, MAX_CONCURRENCY];
  },

  async runRepetition(context, concurrency, repetition) {
    if (concurrency === undefined) {
      throw new Error('the hot-cold scenario needs a number of clients');
    }
    const instances = context.instances.length;
    const { cold, hot } = clientsOf(concurrency);
    const coldWallets = await openWallets(context, WALLETS_PER_CLIENT * cold, INITIAL_BALANCE);
    const [hotWallet] = hot === 0 ? [] : await openWallets(context, 1, INITIAL_BALANCE);
    const wallets = hotWallet === undefined ? coldWallets : [...coldWallets, hotWallet];
    const sent: SentBet[] = [];

    // Client `client` of the block, cold from 0 and hot from `cold` on, picks the instance and
    // numbers the provider transaction ids, so no two clients share one.
    const bet = async (
      client: number,
      iteration: number,
      wallet: LoadWallet,
    ): Promise<RequestRecord> => {
      const api = context.apis[client % instances];
      if (api === undefined) {
        throw new Error('no instance for this client');
      }
      const externalTransactionId = externalTransactionIdOf({
        scenario: 'hot-cold',
        instances,
        concurrency,
        repetition,
        worker: client,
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

    const coldRequest = (worker: number, iteration: number): Promise<RequestRecord> => {
      const wallet = coldWallets[walletIndexOf(worker, iteration)];
      if (wallet === undefined) {
        throw new Error('no wallet for this client');
      }
      return bet(worker, iteration, wallet);
    };

    return runHttpRepetition({
      context,
      repetition,
      concurrency: cold,
      expectedStatuses: EXPECTED_STATUSES,
      walletIds: wallets.map((wallet) => wallet.id),
      request: coldRequest,
      verify: () => verifyBets(context, wallets, sent),
      ...(hotWallet === undefined
        ? {}
        : {
            hot: {
              concurrency: hot,
              request: (worker: number, iteration: number) =>
                bet(cold + worker, iteration, hotWallet),
            },
          }),
    });
  },
};
