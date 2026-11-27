import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { seriesKey } from '../../../src/platform/in-memory-metrics.ts';
import { DuplicateTransactionError, TransientFailureError } from '../../../src/shared/errors.ts';
import type {
  ApplyContext,
  ApplyWagerTransactionOutcome,
  SubmitWagerTransactionCommand,
} from '../../../src/wagering/application/apply-wager-transaction.contract.ts';
import type { WagerTransaction } from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import type { WagerTransactionRepository } from '../../../src/wagering/domain/wager-transaction-repository.ts';
import { WagerTransactionStatus } from '../../../src/wagering/domain/wager-transaction-status.ts';
import { MikroOrmWagerTransactionRepository } from '../../../src/wagering/infrastructure/persistence/mikro-orm-wager-transaction.repository.ts';
import { Wallet } from '../../../src/wallet/domain/wallet.ts';
import type { WalletRepository } from '../../../src/wallet/domain/wallet-repository.ts';
import { MikroOrmWalletRepository } from '../../../src/wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId } from '../support/fixtures.ts';
import { markSensitiveAmount } from '../support/log-hygiene.ts';
import {
  bound,
  brl,
  CONSUMER,
  command,
  createHarness,
  eventsOf,
  expectEveryWalletIntact,
  expectWalletIntact,
  gate,
  inboxRow,
  newKey,
  newWallet,
  tablesSnapshot,
  transactionsOf,
  walletState,
} from './support.ts';

// Balances and amounts these tests expect: no log line may hold them.
markSensitiveAmount('65.00', '75.00');

// Section 9 idempotency and section 7 rule 7 through the use case, including the path where the
// unique index decides between two requests the wallet lock does not serialize.

/** How many times each gated race runs, each on new wallets. */
const ROUNDS = 5;
const TIMEOUT_MS = 30_000;
const CONTEXT: ApplyContext = { correlationId: 'correlation-idempotency' };

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db?.drop();
});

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

describe('replay (section 7, rule 7)', () => {
  it('returns the original transaction and the balance observed then, after the balance moved', async () => {
    const harness = createHarness(db);
    const wallet = await newWallet(db, '100.00');
    const original = command(wallet);
    const first = resultOf(await harness.useCase.execute(original, CONTEXT));
    await harness.useCase.execute(command(wallet, { money: brl('10.00') }), CONTEXT);
    expect(await walletState(db, wallet.id)).toEqual({ balance: '65.00', version: 3 });
    const before = await tablesSnapshot(db);

    const replay = resultOf(await harness.useCase.execute(original, CONTEXT));

    expect(replay.idempotentReplay).toBe(true);
    expect(replay.transaction.id).toBe(first.transaction.id);
    expect(replay.transaction.status).toBe(first.transaction.status);
    expect(replay.transaction.observedBalance?.toJSON()).toEqual({
      amount: '75.00',
      currency: 'BRL',
    });
    expect(await tablesSnapshot(db)).toEqual(before);
    expect(await eventsOf(db, first.transaction.id)).toHaveLength(2);
    await expectWalletIntact(db, wallet.id);
  });

  it.each([
    [
      'a rejection',
      (walletId: { id: string; playerId: string }) => command(walletId, { money: brl('500.00') }),
    ],
    [
      'a pending reference',
      (walletId: { id: string; playerId: string }) =>
        command(walletId, {
          kind: WagerTransactionKind.Refund,
          referenceExternalTransactionId: `ext-${newId()}`,
        }),
    ],
  ])('replays %s as it was recorded', async (_label, build) => {
    const harness = createHarness(db);
    const wallet = await newWallet(db, '100.00');
    const cmd = build(wallet);
    const first = resultOf(await harness.useCase.execute(cmd, CONTEXT));
    await harness.useCase.execute(command(wallet, { kind: WagerTransactionKind.Win }), CONTEXT);
    const before = await tablesSnapshot(db);

    const replay = resultOf(await harness.useCase.execute(cmd, CONTEXT));

    expect(replay.idempotentReplay).toBe(true);
    expect({
      id: replay.transaction.id,
      status: replay.transaction.status,
      failureCode: replay.transaction.failureCode,
      balance: replay.transaction.observedBalance?.toJSON(),
    }).toEqual({
      id: first.transaction.id,
      status: first.transaction.status,
      failureCode: first.transaction.failureCode,
      balance: first.transaction.observedBalance?.toJSON(),
    });
    expect(await tablesSnapshot(db)).toEqual(before);
  });
});

describe('conflicts', () => {
  it('the same key with another payload is IDEMPOTENCY_CONFLICT and writes nothing', async () => {
    const harness = createHarness(db);
    const wallet = await newWallet(db, '100.00');
    const original = command(wallet);
    await harness.useCase.execute(original, CONTEXT);
    const before = await tablesSnapshot(db);

    const outcome = await harness.useCase.execute({ ...original, money: brl('26.00') }, CONTEXT);

    expect(outcome).toEqual({ type: 'IDEMPOTENCY_CONFLICT' });
    expect(await tablesSnapshot(db)).toEqual(before);
    expect(
      harness.metrics.snapshot().counters[
        seriesKey('idempotency_conflicts_total', { conflict: 'IDEMPOTENCY_KEY' })
      ],
    ).toBe(1);
  });

  it('the same provider transaction under another key is EXTERNAL_TRANSACTION_CONFLICT', async () => {
    const harness = createHarness(db);
    const wallet = await newWallet(db, '100.00');
    const original = command(wallet);
    await harness.useCase.execute(original, CONTEXT);
    const before = await tablesSnapshot(db);

    const outcome = await harness.useCase.execute(
      { ...original, idempotencyKey: newKey('other') },
      CONTEXT,
    );

    expect(outcome).toEqual({ type: 'EXTERNAL_TRANSACTION_CONFLICT' });
    expect(await tablesSnapshot(db)).toEqual(before);
    expect(
      harness.metrics.snapshot().counters[
        seriesKey('idempotency_conflicts_total', { conflict: 'EXTERNAL_TRANSACTION_ID' })
      ],
    ).toBe(1);
  });
});

/**
 * The transaction repository with a gate before insert: both runs have read "nothing stored" for
 * their key and provider pair before either inserts, so the unique index decides.
 */
function gatedInserts(parties: number): {
  transactions: WagerTransactionRepository;
  insertErrors: unknown[];
} {
  const real = new MikroOrmWagerTransactionRepository(db.runner);
  const arrive = gate(parties);
  const insertErrors: unknown[] = [];
  return {
    insertErrors,
    transactions: {
      ...bound(real),
      insert: async (transaction) => {
        await arrive();
        try {
          await real.insert(transaction);
        } catch (error) {
          insertErrors.push(error);
          throw error;
        }
      },
    },
  };
}

describe('two requests the wallet lock does not serialize (different wallets)', () => {
  it(
    `same key on two wallets at the same moment: one applies, the other is a conflict (${ROUNDS} rounds)`,
    async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const { transactions, insertErrors } = gatedInserts(2);
        const harness = createHarness(db, { transactions });
        const wallets = [await newWallet(db, '100.00'), await newWallet(db, '100.00')];
        const idempotencyKey = newKey('key');
        const commands = wallets.map((wallet) => command(wallet, { idempotencyKey }));

        const outcomes = await Promise.all(
          commands.map((cmd) => harness.useCase.execute(cmd, CONTEXT)),
        );

        expect(insertErrors).toHaveLength(1);
        expect(insertErrors[0]).toBeInstanceOf(DuplicateTransactionError);
        expect((insertErrors[0] as DuplicateTransactionError).conflict).toBe('IDEMPOTENCY_KEY');
        const winner = outcomes.findIndex((outcome) => outcome.type === 'RESULT');
        expect(winner).toBeGreaterThanOrEqual(0);
        const loser = 1 - winner;
        expect(outcomes[loser]).toEqual({ type: 'IDEMPOTENCY_CONFLICT' });
        const applied = resultOf(outcomes[winner] as ApplyWagerTransactionOutcome);
        expect(applied.idempotentReplay).toBe(false);
        expect(applied.transaction.status).toBe(WagerTransactionStatus.Processed);
        expect(await storedIdsForKey(idempotencyKey)).toEqual([applied.transaction.id]);

        const winnerWallet = wallets[winner] as { id: string };
        const loserWallet = wallets[loser] as { id: string };
        expect(applied.transaction.walletId).toBe(winnerWallet.id);
        expect(await walletState(db, winnerWallet.id)).toEqual({ balance: '75.00', version: 2 });
        expect(await walletState(db, loserWallet.id)).toEqual({ balance: '100.00', version: 1 });
        expect(await transactionsOf(db, loserWallet.id)).toEqual([]);
        expect(
          harness.metrics.snapshot().counters[
            seriesKey('idempotency_conflicts_total', { conflict: 'IDEMPOTENCY_KEY' })
          ],
        ).toBe(1);
      }
    },
    TIMEOUT_MS,
  );

  it(
    `same provider transaction under two keys on two wallets: one applies, the other is a conflict (${ROUNDS} rounds)`,
    async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const { transactions, insertErrors } = gatedInserts(2);
        const harness = createHarness(db, { transactions });
        const wallets = [await newWallet(db, '100.00'), await newWallet(db, '100.00')];
        const externalTransactionId = `ext-${newId()}`;
        const commands = wallets.map((wallet) =>
          command(wallet, { externalTransactionId, idempotencyKey: newKey('key') }),
        );

        const outcomes = await Promise.all(
          commands.map((cmd) => harness.useCase.execute(cmd, CONTEXT)),
        );

        expect(insertErrors).toHaveLength(1);
        expect((insertErrors[0] as DuplicateTransactionError).conflict).toBe(
          'EXTERNAL_TRANSACTION_ID',
        );
        const types = outcomes.map((outcome) => outcome.type).sort();
        expect(types).toEqual(['EXTERNAL_TRANSACTION_CONFLICT', 'RESULT']);
        const stored = await db.sql<{ wallet_id: string }>(
          'SELECT wallet_id FROM wager_transactions WHERE provider_id = ? AND external_transaction_id = ?',
          [commands[0]?.providerId, externalTransactionId],
        );
        expect(stored).toHaveLength(1);
      }
    },
    TIMEOUT_MS,
  );
});

/**
 * The real repository, except that the two lookups by key and by provider pair see nothing until
 * the first insert (or, with `forever`, never): the main run then inserts a request that is
 * already stored and meets the unique index, as a run that read just before a commit would.
 */
function staleLookups(forever = false): WagerTransactionRepository {
  const real = new MikroOrmWagerTransactionRepository(db.runner);
  let hidden = true;
  return {
    ...bound(real),
    findByIdempotencyKey: async (key) => (hidden ? undefined : real.findByIdempotencyKey(key)),
    findByProviderAndExternalId: async (providerId, externalTransactionId) =>
      hidden ? undefined : real.findByProviderAndExternalId(providerId, externalTransactionId),
    insert: async (transaction) => {
      hidden = forever;
      await real.insert(transaction);
    },
  };
}

describe('after a unique violation the request is re-read in a new transaction', () => {
  it('finds the stored request by its key with the same payload: a replay, debited once', async () => {
    const wallet = await newWallet(db, '100.00');
    const original = command(wallet);
    const first = resultOf(await createHarness(db).useCase.execute(original, CONTEXT));
    const harness = createHarness(db, { transactions: staleLookups() });
    const messageId = `msg-${newId()}`;
    const before = await tablesSnapshot(db);

    const outcome = await harness.useCase.execute(original, {
      ...CONTEXT,
      inbox: { consumerName: CONSUMER, messageId },
    });

    const replay = resultOf(outcome);
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.transaction.id).toBe(first.transaction.id);
    expect(replay.transaction.observedBalance?.toJSON().amount).toBe('75.00');
    // The inbox row went down with the rolled-back transaction; a redelivery replays again.
    expect(await inboxRow(db, messageId)).toBeUndefined();
    expect(await tablesSnapshot(db)).toEqual(before);
    expect(
      harness.metrics.snapshot().counters[
        seriesKey('wager_transactions_total', { status: 'PROCESSED', replay: 'true' })
      ],
    ).toBe(1);
    await expectWalletIntact(db, wallet.id);
  });

  it('rethrows the unique violation when the re-read finds nothing', async () => {
    const wallet = await newWallet(db, '100.00');
    const original = command(wallet);
    await createHarness(db).useCase.execute(original, CONTEXT);
    const harness = createHarness(db, { transactions: staleLookups(true) });
    const before = await tablesSnapshot(db);

    const error = await harness.useCase.execute(original, CONTEXT).catch((caught) => caught);

    expect(error).toBeInstanceOf(DuplicateTransactionError);
    expect(await tablesSnapshot(db)).toEqual(before);
    // An error, not an outcome: its failure line only.
    expect(harness.logger.lines.map(({ level, message }) => [level, message])).toEqual([
      ['warn', 'wager transaction failed'],
    ]);
  });
});

describe('collisions the wallet lock makes unreachable become a transient failure', () => {
  it('a second reversal of the same bet meeting the single-reversal index', async () => {
    const wallet = await newWallet(db, '100.00');
    const harness = createHarness(db);
    const bet = resultOf(await harness.useCase.execute(command(wallet), CONTEXT)).transaction;
    const refund = (reference: string): SubmitWagerTransactionCommand =>
      command(wallet, {
        kind: WagerTransactionKind.Refund,
        referenceExternalTransactionId: reference,
      });
    await harness.useCase.execute(refund(bet.externalTransactionId), CONTEXT);
    // A lookup that misses the first reversal, so only the partial unique index can stop this one.
    const real = new MikroOrmWagerTransactionRepository(db.runner);
    const blind = createHarness(db, {
      transactions: { ...bound(real), findReversalState: async () => 'NONE' },
    });
    const before = await tablesSnapshot(db);

    const error = await blind.useCase
      .execute(refund(bet.externalTransactionId), CONTEXT)
      .catch((caught) => caught);

    expect(error).toBeInstanceOf(TransientFailureError);
    expect(error).toMatchObject({ reason: 'SERIALIZATION_FAILURE', code: 'REVERSAL' });
    expect(await tablesSnapshot(db)).toEqual(before);
    // An error, not an outcome: its failure line only.
    expect(blind.logger.lines.map(({ level, message }) => [level, message])).toEqual([
      ['warn', 'wager transaction failed'],
    ]);
    // No outcome is counted; the run is still timed.
    const { counters, histograms } = blind.metrics.snapshot();
    expect(counters).toEqual({});
    expect(Object.keys(histograms)).toEqual(['wager_transaction_processing_seconds']);
    expect(histograms.wager_transaction_processing_seconds).toHaveLength(1);
  });

  it('a wallet guard that matches no row (ConcurrentModificationError)', async () => {
    const wallet = await newWallet(db, '100.00');
    const real = new MikroOrmWalletRepository(db.runner);
    // Hands the use case the locked wallet one version behind what is stored.
    const stale: WalletRepository = {
      ...bound(real),
      lockById: async (id) => {
        const locked = await real.lockById(id);
        return locked === undefined
          ? undefined
          : Wallet.rehydrate({
              id: locked.id,
              playerId: locked.playerId,
              currency: locked.currency,
              balance: locked.balance,
              version: locked.version - 1,
              createdAt: locked.createdAt,
              updatedAt: locked.updatedAt,
            });
      },
    };
    const harness = createHarness(db, { wallets: stale });
    const before = await tablesSnapshot(db);

    const error = await harness.useCase.execute(command(wallet), CONTEXT).catch((caught) => caught);

    expect(error).toBeInstanceOf(TransientFailureError);
    expect(error).toMatchObject({
      reason: 'SERIALIZATION_FAILURE',
      code: 'CONCURRENT_MODIFICATION',
    });
    expect(await tablesSnapshot(db)).toEqual(before);
    // An error, not an outcome: its failure line only.
    expect(harness.logger.lines.map(({ level, message }) => [level, message])).toEqual([
      ['warn', 'wager transaction failed'],
    ]);
  });
});

describe('every wallet this file touched', () => {
  it('keeps balance equal to the sum of its ledger, with no gap in the chain', async () => {
    expect(await expectEveryWalletIntact(db)).toBeGreaterThan(0);
  });
});
