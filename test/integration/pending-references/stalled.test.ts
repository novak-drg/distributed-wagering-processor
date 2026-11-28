import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { PollingLoop } from '../../../src/platform/polling-loop.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import { pendingReferencesPass } from '../../../src/workers/workers.module.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { pollUntil } from '../support/poll.ts';
import {
  brl,
  command,
  createHarness,
  expectEveryWalletIntact,
  FixedClock,
  newWallet,
  storedTransaction,
} from '../wagering-application/support.ts';
import { arrive, at, createWorker, linesOf } from './support.ts';

// Due transactions whose settlement and recovery both fail on every pass, as a permanent database
// fault would make them: a trigger created only in this file's database refuses every UPDATE of a
// waiting transaction. A pass then records nothing, and the polling loop must back off instead of
// reading the same rows again at once. Followed through the loop's own log lines, never through
// elapsed time.

const T0 = new Date('2026-11-27T12:00:00.000Z');
const WAITING = 3;
const BATCH_SIZE = 20;
const MAX_FAILURE_DELAY_MS = 2_000;
const TIMEOUT_MS = 30_000;

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db?.drop();
});

async function refuseUpdatesOfWaitingTransactions(): Promise<void> {
  await db.sql(`CREATE FUNCTION test_refuse_waiting_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'PENDING_REFERENCE' THEN
    RAISE EXCEPTION 'this test refuses to change a waiting transaction' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;`);
  await db.sql(`CREATE TRIGGER test_refuse_waiting_update
  BEFORE UPDATE ON wager_transactions
  FOR EACH ROW EXECUTE FUNCTION test_refuse_waiting_update();`);
}

describe('a pass that can record none of its due transactions', () => {
  it(
    'makes the loop back off with growing pauses instead of reading the same rows again at once',
    async () => {
      const clock = new FixedClock(T0);
      const arrivals = createHarness(db, { clock });
      const waiting = [];
      // One wallet each: a transaction that could not be recorded holds the later ones of its own
      // wallet back, so only separate wallets have every candidate tried in each pass.
      for (let index = 0; index < WAITING; index += 1) {
        const wallet = await newWallet(db, '100.00');
        waiting.push(
          await arrive(
            arrivals,
            command(wallet, {
              kind: WagerTransactionKind.Refund,
              referenceExternalTransactionId: `ext-missing-${index}-${Bun.randomUUIDv7()}`,
              money: brl('5.00'),
            }),
          ),
        );
      }
      await refuseUpdatesOfWaitingTransactions();
      clock.set(at(T0, 60_000));
      const { worker, logger } = createWorker(db, { clock, batchSize: BATCH_SIZE });
      const loop = new PollingLoop(
        pendingReferencesPass(worker, BATCH_SIZE),
        { name: 'pending-references', idleDelayMs: 0, maxFailureDelayMs: MAX_FAILURE_DELAY_MS },
        logger,
      );

      loop.start();
      try {
        await pollUntil(
          'three failed passes',
          async () => (linesOf(logger, 'worker pass failed').length >= 3 ? true : undefined),
          { timeoutMs: 20_000, intervalMs: 20 },
        );
      } finally {
        await loop.stop(10_000);
      }

      const passes = linesOf(logger, 'worker pass failed');
      expect(
        passes.slice(0, 3).map((line) => [line.fields.consecutiveFailures, line.fields.retryInMs]),
      ).toEqual([
        [1, 1_000],
        [2, 2_000],
        [3, MAX_FAILURE_DELAY_MS],
      ]);
      for (const line of passes) {
        expect(line.level).toBe('warn');
        expect(line.fields).toMatchObject({
          worker: 'pending-references',
          errorName: 'PendingReferencesStalledError',
        });
      }
      // Each pass tried every candidate twice (settlement, then recovery) and no more: the number
      // of failure lines follows the backed-off passes, not the speed of the loop.
      const failures = linesOf(logger, 'pending reference resolution failed');
      expect(failures).toHaveLength(passes.length * WAITING * 2);
      expect(failures.slice(0, WAITING * 2).map((line) => line.fields.step)).toEqual(
        Array.from({ length: WAITING }, () => ['SETTLE', 'RECOVER']).flat(),
      );
      for (const tx of waiting) {
        expect(await storedTransaction(db, tx.id)).toMatchObject({
          status: 'PENDING_REFERENCE',
          attempts: 0,
        });
      }
      expect(await expectEveryWalletIntact(db)).toBe(WAITING);
    },
    TIMEOUT_MS,
  );
});
