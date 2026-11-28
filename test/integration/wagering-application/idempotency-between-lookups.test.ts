import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { seriesKey } from '../../../src/platform/in-memory-metrics.ts';
import type {
  ApplyContext,
  ApplyWagerTransactionOutcome,
} from '../../../src/wagering/application/apply-wager-transaction.contract.ts';
import type { WagerTransaction } from '../../../src/wagering/domain/wager-transaction.ts';
import type { WagerTransactionRepository } from '../../../src/wagering/domain/wager-transaction-repository.ts';
import { WagerTransactionStatus } from '../../../src/wagering/domain/wager-transaction-status.ts';
import { MikroOrmWagerTransactionRepository } from '../../../src/wagering/infrastructure/persistence/mikro-orm-wager-transaction.repository.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId } from '../support/fixtures.ts';
import { markSensitiveAmount } from '../support/log-hygiene.ts';
import {
  bound,
  CONSUMER,
  command,
  createHarness,
  expectWalletIntact,
  inboxRow,
  newKey,
  newWallet,
  transactionsOf,
  walletState,
} from './support.ts';

// Balances these tests expect: no log line may hold them.
markSensitiveAmount('75.00', '100.00');

// Section 9: the same Idempotency-Key with another payload is a key conflict. Two requests on
// different wallets share the key and the provider pair, so the wallet lock does not serialize
// them, and under READ COMMITTED each lookup reads its own snapshot: the request that wins may
// commit after the lookup by key of the other one and before its lookup by provider pair.

const TIMEOUT_MS = 30_000;
const CONTEXT: ApplyContext = { correlationId: 'correlation-between-lookups' };

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db?.drop();
});

interface HeldLookups {
  transactions: WagerTransactionRepository;
  /** Resolves once the lookup by key under the wallet lock has read, and is held. */
  lookedUp: Promise<void>;
  release: () => void;
  /** Ids each lookup returned, in order (undefined when it found nothing). */
  byKey: (string | undefined)[];
  byProvider: (string | undefined)[];
}

/**
 * The real repository, except that the second lookup by key, the one under the wallet lock, once it
 * has read, waits for `release`: the run that made it has seen nothing under its key, before the
 * lock and under it, and has not looked up its provider pair yet.
 */
function heldAfterKeyLookup(): HeldLookups {
  const real = new MikroOrmWagerTransactionRepository(db.runner);
  let signal: () => void = () => {};
  const lookedUp = new Promise<void>((resolve) => {
    signal = resolve;
  });
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const byKey: (string | undefined)[] = [];
  const byProvider: (string | undefined)[] = [];
  return {
    lookedUp,
    release,
    byKey,
    byProvider,
    transactions: {
      ...bound(real),
      findByIdempotencyKey: async (key) => {
        const found = await real.findByIdempotencyKey(key);
        byKey.push(found?.id);
        if (byKey.length === 2) {
          signal();
          await released;
        }
        return found;
      },
      findByProviderAndExternalId: async (providerId, externalTransactionId) => {
        const found = await real.findByProviderAndExternalId(providerId, externalTransactionId);
        byProvider.push(found?.id);
        return found;
      },
    },
  };
}

function resultOf(outcome: ApplyWagerTransactionOutcome): {
  transaction: WagerTransaction;
  idempotentReplay: boolean;
} {
  if (outcome.type !== 'RESULT') {
    throw new Error(`expected a RESULT, got ${outcome.type}`);
  }
  return outcome;
}

async function storedIdsForKey(idempotencyKey: string): Promise<string[]> {
  const rows = await db.sql<{ id: string }>(
    'SELECT id FROM wager_transactions WHERE idempotency_key = ?',
    [idempotencyKey],
  );
  return rows.map(({ id }) => id);
}

describe('the winner commits between the two lookups of the loser (different wallets)', () => {
  it.each([
    ['over HTTP', false],
    ['from the queue', true],
  ])(
    '%s: the loser is IDEMPOTENCY_CONFLICT, and only the winner wallet moves',
    async (_label, queued) => {
      const [winnerWallet, loserWallet] = [
        await newWallet(db, '100.00'),
        await newWallet(db, '100.00'),
      ];
      const idempotencyKey = newKey('key');
      const externalTransactionId = `ext-${newId()}`;
      const winnerCommand = command(winnerWallet, { idempotencyKey, externalTransactionId });
      const loserCommand = command(loserWallet, { idempotencyKey, externalTransactionId });
      const messageId = `msg-${newId()}`;
      const loserContext: ApplyContext = queued
        ? { ...CONTEXT, inbox: { consumerName: CONSUMER, messageId } }
        : CONTEXT;
      const held = heldAfterKeyLookup();
      const winner = createHarness(db);
      const loser = createHarness(db, { transactions: held.transactions });

      const losing = loser.useCase.execute(loserCommand, loserContext);
      // The loser holds its wallet lock and has read nothing under the key.
      const loserSettledFirst = await Promise.race([
        held.lookedUp.then(() => false),
        losing.then(
          () => true,
          () => true,
        ),
      ]);
      expect(loserSettledFirst).toBe(false);
      const won = resultOf(await winner.useCase.execute(winnerCommand, CONTEXT));
      held.release();
      const lost = await losing;

      expect(won.idempotentReplay).toBe(false);
      expect(won.transaction.status).toBe(WagerTransactionStatus.Processed);
      // The interleaving: nothing by key (before the lock and under it), then the committed winner
      // by provider pair.
      expect(held.byKey).toEqual([undefined, undefined]);
      expect(held.byProvider).toEqual([won.transaction.id]);
      expect(lost).toEqual({ type: 'IDEMPOTENCY_CONFLICT' });
      expect(await storedIdsForKey(idempotencyKey)).toEqual([won.transaction.id]);
      expect(won.transaction.walletId).toBe(winnerWallet.id);
      expect(await walletState(db, winnerWallet.id)).toEqual({ balance: '75.00', version: 2 });
      expect(await walletState(db, loserWallet.id)).toEqual({ balance: '100.00', version: 1 });
      expect(await transactionsOf(db, loserWallet.id)).toEqual([]);
      const counters = loser.metrics.snapshot().counters;
      expect(
        counters[seriesKey('idempotency_conflicts_total', { conflict: 'IDEMPOTENCY_KEY' })],
      ).toBe(1);
      expect(
        counters[seriesKey('idempotency_conflicts_total', { conflict: 'EXTERNAL_TRANSACTION_ID' })],
      ).toBeUndefined();
      if (queued) {
        // A conflict records no effect: a redelivery evaluates again.
        expect((await inboxRow(db, messageId))?.processedAt).toBeNull();
      }
      await expectWalletIntact(db, winnerWallet.id);
      await expectWalletIntact(db, loserWallet.id);
    },
    TIMEOUT_MS,
  );
});
