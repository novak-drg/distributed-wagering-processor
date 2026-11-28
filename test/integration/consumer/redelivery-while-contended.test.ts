import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import { POOL_MAX_CONNECTIONS } from '../../../src/database/mikro-orm.config.ts';
import type { SqsQueueConsumer } from '../../../src/messaging/sqs/sqs-queue-consumer.ts';
import { walletSlotsFor } from '../../../src/wagering/application/wallet-admission.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { pollUntil } from '../support/poll.ts';
import { createTestQueues, type TestQueues } from '../support/queues.ts';
import { type WagerMessage, wagerMessage } from '../support/wager-messages.ts';
import { LOCK_NOT_AVAILABLE, lockState } from '../support/wallet-lock.ts';
import {
  command,
  createObserver,
  inboxRow,
  ledgerOf,
  newWallet,
  transactionsOf,
  type WalletRef,
  waitForLockWaiters,
} from '../wagering-application/support.ts';
import {
  attributesOf,
  type ConsumerHarness,
  createConsumerHarness,
  expectInvariant,
  type HeldLock,
  holdWalletLock,
  receiveAll,
  waitUntilEmpty,
} from './support.ts';

// Sections 3 and 13 (at-least-once, inbox): a message already applied is delivered again while
// every slot of its wallet in this instance is taken by bets waiting for the row, which a session
// of the test holds. The copy is told apart by its inbox row alone, so it is answered at once and
// never joins the line of the wallet. PostgreSQL shows when the slots are taken; nothing sleeps.

setDefaultTimeout(60_000);

const SLOTS = walletSlotsFor(POOL_MAX_CONNECTIONS);

let db: TestDatabase;
let observer: MikroORM;

beforeAll(async () => {
  db = await createTestDatabase();
  observer = await createObserver(db);
});

afterAll(async () => {
  await observer?.close(true);
  await db?.drop();
});

interface Contended {
  readonly harness: ConsumerHarness;
  readonly consumer: SqsQueueConsumer;
  readonly wallet: WalletRef;
  readonly first: WagerMessage;
  readonly holder: HeldLock;
  /** The bets holding the slots, each settled to its outcome or its error. */
  readonly bets: Promise<unknown>[];
  /** How many of the bets have settled. */
  settledBets(): number;
}

/**
 * Applies a first message through the consumer, then holds its wallet row and starts SLOTS bets on
 * the wallet through the same use case: each takes a slot and waits for the row. The row lock
 * timeout outlasts the test, so the slots stay taken until the holder lets go.
 */
async function contendedAfterFirst(queues: TestQueues): Promise<Contended> {
  const harness = createConsumerHarness(db, queues, {
    lockTimeoutMs: 50_000,
    statementTimeoutMs: 55_000,
  });
  const consumer = harness.consumer();
  const wallet = await newWallet(db, '200.00');
  const first = wagerMessage(wallet);
  await queues.send(JSON.stringify(first), { groupId: wallet.id });
  consumer.start();
  await waitUntilEmpty(queues, 'queue');
  await pollUntil('the first message handled', async () =>
    harness.logger.withMessage('queue message handled').length === 1 ? true : undefined,
  );
  expect((await inboxRow(db, first.messageId))?.processedAt).not.toBeNull();

  const holder = await holdWalletLock(observer, wallet.id);
  let settled = 0;
  const bets = Array.from({ length: SLOTS }, (_, index) =>
    harness.useCase
      .execute(command(wallet), { correlationId: `correlation-slot-${index}` })
      .then(
        (outcome) => outcome,
        (error: unknown) => error,
      )
      .finally(() => {
        settled += 1;
      }),
  );
  await waitForLockWaiters(observer, SLOTS, holder.pid);
  expect(harness.counter('wallet_lock_contentions_total')).toBe(0);
  return { harness, consumer, wallet, first, holder, bets, settledBets: () => settled };
}

/** Sends `copy` and waits for the consumer to handle it, failing as soon as a run joins the line. */
async function handledWithoutQueueing(
  contended: Contended,
  queues: TestQueues,
  copy: WagerMessage,
) {
  const { harness, wallet } = contended;
  const brokerMessageId = await queues.send(JSON.stringify(copy), { groupId: wallet.id });
  const handled = () =>
    harness.logger
      .withMessage('queue message handled')
      .find((line) => line.fields.brokerMessageId === brokerMessageId);
  const seen = await pollUntil(
    'the copy handled, or a run of the wallet in line',
    async () => {
      if (handled() !== undefined) {
        return 'handled';
      }
      return harness.counter('wallet_lock_contentions_total') > 0 ? 'joined the line' : undefined;
    },
    { timeoutMs: 20_000, intervalMs: 5 },
  );
  expect(seen).toBe('handled');
  // Answered while every slot is still taken and the row still held.
  expect(contended.settledBets()).toBe(0);
  expect(await lockState(observer, wallet.id)).toBe(LOCK_NOT_AVAILABLE);
  return { brokerMessageId, line: handled() };
}

/** Lets the bets through; the wallet moved by the first message and the bets only. */
async function releasedAndConsistent(contended: Contended): Promise<void> {
  const { harness, wallet, holder } = contended;
  await holder.release();
  for (const outcome of await Promise.all(contended.bets)) {
    expect(outcome).toMatchObject({ type: 'RESULT', idempotentReplay: false });
  }
  const debits = (await ledgerOf(db, wallet.id)).filter((entry) => entry.direction === 'DEBIT');
  expect(debits).toHaveLength(1 + SLOTS);
  expect(await transactionsOf(db, wallet.id)).toHaveLength(1 + SLOTS);
  expect(harness.counter('wallet_lock_contentions_total')).toBe(0);
  await expectInvariant(db, harness, wallet.id);
}

/** Released before the stop, so the bets still waiting for the row can finish. */
async function cleanUp(contended: Contended | undefined, queues: TestQueues): Promise<void> {
  await contended?.holder.release();
  await Promise.all(contended?.bets ?? []);
  await contended?.consumer.stop();
  await queues.delete();
}

describe('a message already applied, delivered again while every slot of its wallet is taken', () => {
  it('is acked as a duplicate from its inbox row, without waiting for a slot', async () => {
    const queues = await createTestQueues();
    let contended: Contended | undefined;
    try {
      contended = await contendedAfterFirst(queues);
      const { harness, first } = contended;

      const { line } = await handledWithoutQueueing(contended, queues, first);

      expect(line?.fields).toMatchObject({
        messageId: first.messageId,
        receiveCount: 1,
        disposition: 'ACK',
        reason: 'DUPLICATE_DELIVERY',
      });
      const useCaseLines = harness.logger
        .withMessage('wager transaction handled')
        .filter((entry) => entry.fields.messageId === first.messageId);
      expect(useCaseLines.map((entry) => entry.fields.outcome)).toEqual([
        'RESULT',
        'DUPLICATE_DELIVERY',
      ]);
      expect(harness.counter('duplicate_deliveries_total')).toBe(1);
      await waitUntilEmpty(queues, 'queue');
      await releasedAndConsistent(contended);
      expect(await queues.counts('dlq')).toEqual({ visible: 0, notVisible: 0 });
    } finally {
      await cleanUp(contended, queues);
    }
  });

  it('is dead-lettered as MESSAGE_ID_CONFLICT under another payload, without waiting for a slot', async () => {
    const queues = await createTestQueues();
    let contended: Contended | undefined;
    try {
      contended = await contendedAfterFirst(queues);
      const { wallet, first } = contended;
      // The same messageId, another operation.
      const reused = wagerMessage(wallet, { messageId: first.messageId });

      const { brokerMessageId, line } = await handledWithoutQueueing(contended, queues, reused);

      expect(line?.fields).toMatchObject({
        messageId: first.messageId,
        disposition: 'DEAD_LETTER',
        reason: 'MESSAGE_ID_CONFLICT',
      });
      const [copy] = await receiveAll(queues, 'dlq', 1);
      expect(attributesOf(copy ?? {})).toMatchObject({
        deadLetterReason: 'MESSAGE_ID_CONFLICT',
        sourceMessageId: brokerMessageId,
      });
      await releasedAndConsistent(contended);
    } finally {
      await cleanUp(contended, queues);
    }
  });
});
