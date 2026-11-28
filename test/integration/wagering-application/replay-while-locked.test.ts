import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import type { InboxRepository } from '../../../src/messaging/domain/inbox-repository.ts';
import { MikroOrmInboxRepository } from '../../../src/messaging/infrastructure/persistence/mikro-orm-inbox.repository.ts';
import { seriesKey } from '../../../src/platform/in-memory-metrics.ts';
import type {
  ApplyContext,
  ApplyWagerTransactionOutcome,
  SubmitWagerTransactionCommand,
} from '../../../src/wagering/application/apply-wager-transaction.contract.ts';
import { holdWalletLock } from '../consumer/support.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId, openWallet } from '../support/fixtures.ts';
import { markSensitiveAmount } from '../support/log-hygiene.ts';
import { LOCK_NOT_AVAILABLE, lockState, settledWithoutWaiting } from '../support/wallet-lock.ts';
import {
  bound,
  brl,
  CONSUMER,
  command,
  createHarness,
  createObserver,
  expectEveryWalletIntact,
  expectWalletIntact,
  gate,
  type Harness,
  inboxRow,
  ledgerOf,
  newWallet,
  tablesSnapshot,
  transactionsOf,
  type WalletRef,
  waitForLockWaiters,
} from './support.ts';

// Balances these tests expect: no log line may hold them.
markSensitiveAmount('75.00', '50.00');

// Section 9: a request already decided answers as a replay, or as a key conflict with another
// payload. Section 14, hot wallet: that answer does not queue on the wallet lock. Another session
// holds the wallet row locked for the whole run, and PostgreSQL is asked whether any session is
// blocked by it; nothing sleeps.

const TIMEOUT_MS = 30_000;
const CONTEXT: ApplyContext = { correlationId: 'correlation-replay-while-locked' };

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

function summary(outcome: ApplyWagerTransactionOutcome): unknown {
  if (outcome.type !== 'RESULT') {
    return { type: outcome.type };
  }
  return {
    id: outcome.transaction.id,
    status: outcome.transaction.status,
    balance: outcome.transaction.observedBalance?.toJSON().amount,
    idempotentReplay: outcome.idempotentReplay,
  };
}

/** A wallet of 100.00 with a processed BET of 25.00, and a harness of its own. */
async function placedBet(): Promise<{
  wallet: WalletRef;
  harness: Harness;
  placed: SubmitWagerTransactionCommand;
  original: ApplyWagerTransactionOutcome;
}> {
  const wallet = await newWallet(db, '100.00');
  const harness = createHarness(db);
  const placed = command(wallet);
  const original = await harness.useCase.execute(placed, CONTEXT);
  expect(summary(original)).toMatchObject({ status: 'PROCESSED', idempotentReplay: false });
  return { wallet, harness, placed, original };
}

describe('a key already stored, with the wallet lock held by another session', () => {
  it(
    'answers the replay of a PROCESSED transaction while the lock stays held',
    async () => {
      const { wallet, harness, placed, original } = await placedBet();
      const before = await tablesSnapshot(db);
      const holder = await holdWalletLock(observer, wallet.id);
      let replay: ApplyWagerTransactionOutcome;
      let state: string;
      try {
        replay = await settledWithoutWaiting(
          observer,
          holder.pid,
          harness.useCase.execute(placed, CONTEXT),
        );
        state = await lockState(observer, wallet.id);
      } finally {
        await holder.release();
      }

      expect(summary(replay)).toEqual({
        ...(summary(original) as object),
        balance: '75.00',
        idempotentReplay: true,
      });
      expect(state).toBe(LOCK_NOT_AVAILABLE);
      expect(await tablesSnapshot(db)).toEqual(before);
      expect(
        harness.metrics.snapshot().counters[
          seriesKey('wager_transactions_total', { status: 'PROCESSED', replay: 'true' })
        ],
      ).toBe(1);
      expect(harness.logger.lines.at(-1)).toMatchObject({
        level: 'info',
        message: 'wager transaction handled',
        fields: { outcome: 'RESULT', status: 'PROCESSED', idempotentReplay: true },
      });
      await expectWalletIntact(db, wallet.id);
    },
    TIMEOUT_MS,
  );

  it(
    'answers the same key with another payload as IDEMPOTENCY_CONFLICT while the lock stays held',
    async () => {
      const { wallet, harness, placed } = await placedBet();
      const before = await tablesSnapshot(db);
      const holder = await holdWalletLock(observer, wallet.id);
      let conflict: ApplyWagerTransactionOutcome;
      let state: string;
      try {
        conflict = await settledWithoutWaiting(
          observer,
          holder.pid,
          harness.useCase.execute({ ...placed, money: brl('50.00') }, CONTEXT),
        );
        state = await lockState(observer, wallet.id);
      } finally {
        await holder.release();
      }

      expect(conflict).toEqual({ type: 'IDEMPOTENCY_CONFLICT' });
      expect(state).toBe(LOCK_NOT_AVAILABLE);
      expect(await tablesSnapshot(db)).toEqual(before);
      expect(
        harness.metrics.snapshot().counters[
          seriesKey('idempotency_conflicts_total', { conflict: 'IDEMPOTENCY_KEY' })
        ],
      ).toBe(1);
      await expectWalletIntact(db, wallet.id);
    },
    TIMEOUT_MS,
  );

  it(
    'still queues a new request on the lock, and applies it once the lock is released',
    async () => {
      const { wallet, harness } = await placedBet();
      const holder = await holdWalletLock(observer, wallet.id);
      const running = harness.useCase.execute(command(wallet), CONTEXT);
      try {
        await waitForLockWaiters(observer, 1, holder.pid);
      } finally {
        await holder.release();
      }

      expect(summary(await running)).toMatchObject({
        status: 'PROCESSED',
        balance: '50.00',
        idempotentReplay: false,
      });
      await expectWalletIntact(db, wallet.id);
    },
    TIMEOUT_MS,
  );
});

// These copies skip the read before the lock: they still meet on the lock, so only the first marks
// the inbox row and the others, under the lock, find it processed.
const COPIES = 5;

describe('copies of a message evaluated again, whose key another request already stored', () => {
  it(
    `answer one replay and ${COPIES - 1} duplicates, with no transient failure`,
    async () => {
      const wallet = { id: newId(), playerId: `player-${newId()}` };
      const messageId = `msg-${newId()}`;
      const cmd = command(wallet);
      const queued: ApplyContext = { ...CONTEXT, inbox: { consumerName: CONSUMER, messageId } };
      // The first delivery: no wallet, so nothing is recorded and the inbox row stays unprocessed.
      expect((await createHarness(db).useCase.execute(cmd, queued)).type).toBe('WALLET_NOT_FOUND');
      await openWallet(db, { id: wallet.id, playerId: wallet.playerId, balance: '100.00' });
      // The same operation, over HTTP, stores the key.
      const stored = await createHarness(db).useCase.execute(cmd, CONTEXT);
      expect(summary(stored)).toMatchObject({ status: 'PROCESSED', idempotentReplay: false });

      // Every copy is held right after its inbox check until all of them have passed it.
      const allPastTheInbox = gate(COPIES);
      const copies = Array.from({ length: COPIES }, () => {
        const real = new MikroOrmInboxRepository(db.runner);
        let checked = false;
        const inbox: InboxRepository = {
          ...bound(real),
          find: async (consumerName, id) => {
            const found = await real.find(consumerName, id);
            if (!checked) {
              checked = true;
              await allPastTheInbox();
            }
            return found;
          },
        };
        return createHarness(db, { inbox }).useCase.execute(cmd, queued);
      });
      const settled = await Promise.allSettled(copies);

      const outcomes = settled.map((result) =>
        result.status === 'fulfilled'
          ? result.value.type === 'RESULT'
            ? `RESULT:${result.value.idempotentReplay}`
            : result.value.type
          : `THROWN:${(result.reason as Error).name}`,
      );
      expect(outcomes.sort()).toEqual([
        ...Array(COPIES - 1).fill('DUPLICATE_DELIVERY'),
        'RESULT:true',
      ]);
      expect((await transactionsOf(db, wallet.id)).map((tx) => tx.id)).toEqual([
        stored.type === 'RESULT' ? stored.transaction.id : '',
      ]);
      expect((await ledgerOf(db, wallet.id)).filter((e) => e.direction === 'DEBIT')).toHaveLength(
        1,
      );
      expect((await inboxRow(db, messageId))?.processedAt).not.toBeNull();
      await expectWalletIntact(db, wallet.id);
    },
    TIMEOUT_MS,
  );
});

describe('every wallet this file touched', () => {
  it('keeps balance equal to the sum of its ledger, with no gap in the chain', async () => {
    expect(await expectEveryWalletIntact(db)).toBe(4);
  });
});
