import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { TransactionRunner } from '../../../src/shared/transaction-runner.ts';
import { WagerTransactionQueriesService } from '../../../src/wagering/application/wager-transaction-queries.service.ts';
import type { WagerTransaction } from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import { MikroOrmWagerTransactionRepository } from '../../../src/wagering/infrastructure/persistence/mikro-orm-wager-transaction.repository.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId } from '../support/fixtures.ts';
import {
  command,
  createHarness,
  expectWalletIntact,
  newWallet,
  PROVIDER,
  type WalletRef,
} from './support.ts';

// WagerTransactionQueries over the real repository: each read in its own runner transaction.

let db: TestDatabase;
let wallet: WalletRef;
let queries: WagerTransactionQueriesService;
let runs = 0;
let bet: WagerTransaction;
let refund: WagerTransaction;

beforeAll(async () => {
  db = await createTestDatabase();
  const counting: TransactionRunner = {
    run: (work) => {
      runs += 1;
      return db.runner.run(work);
    },
  };
  queries = new WagerTransactionQueriesService(
    counting,
    new MikroOrmWagerTransactionRepository(db.runner),
  );

  const harness = createHarness(db);
  wallet = await newWallet(db, '100.00');
  const context = { correlationId: 'correlation-queries' };
  const placed = await harness.useCase.execute(command(wallet), context);
  if (placed.type !== 'RESULT') {
    throw new Error('the bet was not applied');
  }
  bet = placed.transaction;
  const refunded = await harness.useCase.execute(
    command(wallet, {
      kind: WagerTransactionKind.Refund,
      referenceExternalTransactionId: bet.externalTransactionId,
    }),
    context,
  );
  if (refunded.type !== 'RESULT') {
    throw new Error('the refund was not applied');
  }
  refund = refunded.transaction;
});

afterAll(async () => {
  await db?.drop();
});

/** The fields a reader can see, with money and dates in their JSON form. */
function view(tx: WagerTransaction | undefined): unknown {
  return tx === undefined
    ? undefined
    : {
        id: tx.id,
        providerId: tx.providerId,
        externalTransactionId: tx.externalTransactionId,
        idempotencyKey: tx.idempotencyKey,
        payloadHash: tx.payloadHash,
        walletId: tx.walletId,
        playerId: tx.playerId,
        roundId: tx.roundId,
        gameId: tx.gameId,
        kind: tx.kind,
        money: tx.money.toJSON(),
        referenceExternalTransactionId: tx.referenceExternalTransactionId,
        referenceTransactionId: tx.referenceTransactionId,
        status: tx.status,
        failureCode: tx.failureCode,
        observedBalance: tx.observedBalance?.toJSON(),
        attempts: tx.attempts,
        nextAttemptAt: tx.nextAttemptAt?.toISOString(),
        createdAt: tx.createdAt.toISOString(),
        processedAt: tx.processedAt?.toISOString(),
      };
}

async function counted<T>(read: () => Promise<T>): Promise<{ value: T; runs: number }> {
  runs = 0;
  const value = await read();
  return { value, runs };
}

describe('byId', () => {
  it('finds a stored transaction as the use case returned it, in one run', async () => {
    const { value, runs: used } = await counted(() => queries.byId(refund.id));

    expect(view(value)).toEqual(view(refund));
    expect(value?.referenceTransactionId).toBe(bet.id);
    expect(used).toBe(1);
  });

  it.each([
    ['an unknown id', () => newId()],
    ['a malformed id', () => 'not-a-uuid'],
    ['an uppercase id', () => newId().toUpperCase()],
    ['an empty id', () => ''],
  ])('answers undefined for %s', async (_label, id) => {
    const { value, runs: used } = await counted(() => queries.byId(id()));

    expect(value).toBeUndefined();
    expect(used).toBe(1);
  });
});

describe('byProviderAndExternalId', () => {
  it('finds a stored transaction by the provider pair, in one run', async () => {
    const { value, runs: used } = await counted(() =>
      queries.byProviderAndExternalId(PROVIDER, bet.externalTransactionId),
    );

    expect(view(value)).toEqual(view(bet));
    expect(used).toBe(1);
  });

  it.each([
    ['another provider', () => ['provider-other', bet.externalTransactionId]],
    ['an unknown external id', () => [PROVIDER, `ext-${newId()}`]],
    ['a text the database cannot store', () => [PROVIDER, 'ext-\u0000']],
  ])('answers undefined for %s', async (_label, args) => {
    const [providerId, externalTransactionId] = args() as [string, string];

    const { value } = await counted(() =>
      queries.byProviderAndExternalId(providerId, externalTransactionId),
    );

    expect(value).toBeUndefined();
  });
});

describe('the wallet behind the transactions', () => {
  it('has a stored balance that matches its ledger', async () => {
    await expectWalletIntact(db, wallet.id);
  });
});
