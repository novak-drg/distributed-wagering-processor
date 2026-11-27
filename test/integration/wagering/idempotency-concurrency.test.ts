import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  type DuplicateTransactionConflict,
  DuplicateTransactionError,
} from '../../../src/shared/errors.ts';
import { Money } from '../../../src/shared/money.ts';
import {
  type CreateWagerTransactionProps,
  WagerTransaction,
} from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import { MikroOrmWagerTransactionRepository } from '../../../src/wagering/infrastructure/persistence/mikro-orm-wager-transaction.repository.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { DEFAULT_PROVIDER_ID, newId, openEmptyWallet, payloadHash } from '../support/fixtures.ts';

// Section 5, restriction 2: idempotency rests on the database, not on memory. Every attempt runs in
// its own runner transaction, on its own pooled connection, all at once.

/** Section 13, concurrency scenario 1: the same bet 50 times in parallel. */
const PARALLEL = 50;
/** Below the pool size (pg's default of 10), so every run can hold a connection at the gate. */
const GATED = 8;
const TIMEOUT_MS = 30_000;

let db: TestDatabase;
let repository: MikroOrmWagerTransactionRepository;
let owner: { id: string; playerId: string };

beforeAll(async () => {
  db = await createTestDatabase();
  repository = new MikroOrmWagerTransactionRepository(db.runner);
  const { wallet } = await openEmptyWallet(db);
  owner = { id: wallet.id, playerId: wallet.playerId };
});

afterAll(async () => {
  await db?.drop();
});

function bet(overrides: Partial<CreateWagerTransactionProps> = {}): WagerTransaction {
  const externalTransactionId = overrides.externalTransactionId ?? `ext-${newId()}`;
  return WagerTransaction.create({
    id: newId(),
    providerId: DEFAULT_PROVIDER_ID,
    externalTransactionId,
    idempotencyKey: `${DEFAULT_PROVIDER_ID}:${externalTransactionId}`,
    payloadHash: payloadHash('same payload'),
    walletId: owner.id,
    playerId: owner.playerId,
    roundId: 'round-1',
    gameId: 'game-1',
    kind: WagerTransactionKind.Bet,
    money: Money.from({ amount: '25.00', currency: 'BRL' }),
    createdAt: new Date(),
    ...overrides,
  });
}

/** Resolves for everyone once `parties` callers are waiting on it. */
function gate(parties: number): () => Promise<void> {
  let arrived = 0;
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return () => {
    arrived += 1;
    if (arrived === parties) {
      open();
    }
    return opened;
  };
}

interface Race {
  winners: string[];
  losers: unknown[];
  /** Backend pids seen, one per connection that ran an attempt. */
  connections: Set<number>;
}

/** Inserts every transaction in its own runner transaction, all in parallel. */
async function race(transactions: WagerTransaction[], wait?: () => Promise<void>): Promise<Race> {
  const connections = new Set<number>();
  const results = await Promise.allSettled(
    transactions.map((transaction) =>
      db.runner.run(async () => {
        const [session] = await db.runner
          .transactionalEntityManager()
          .execute<{ pid: number }[]>('SELECT pg_backend_pid() AS pid');
        if (session !== undefined) {
          connections.add(session.pid);
        }
        await wait?.();
        await repository.insert(transaction);
        return transaction.id;
      }),
    ),
  );
  return {
    winners: results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : [])),
    losers: results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : [])),
    connections,
  };
}

function conflictsOf(losers: unknown[]): DuplicateTransactionConflict[] {
  return losers.map((error) => {
    if (!(error instanceof DuplicateTransactionError)) {
      throw error;
    }
    return error.conflict;
  });
}

async function storedIdsForKey(idempotencyKey: string): Promise<string[]> {
  const rows = await db.sql<{ id: string }>(
    'SELECT id FROM wager_transactions WHERE idempotency_key = ?',
    [idempotencyKey],
  );
  return rows.map(({ id }) => id);
}

describe('idempotency under concurrency', () => {
  it(
    `stores one of ${GATED} transactions that insert the same idempotency key at the same moment`,
    async () => {
      const idempotencyKey = `${DEFAULT_PROVIDER_ID}:gated-${newId()}`;
      const attempts = Array.from({ length: GATED }, () => bet({ idempotencyKey }));

      const { winners, losers, connections } = await race(attempts, gate(GATED));

      expect(connections.size).toBe(GATED);
      expect(winners).toHaveLength(1);
      expect(conflictsOf(losers)).toEqual(Array(GATED - 1).fill('IDEMPOTENCY_KEY'));
      expect(await storedIdsForKey(idempotencyKey)).toEqual(winners);
    },
    TIMEOUT_MS,
  );

  it(
    `stores one of ${PARALLEL} parallel inserts with the same idempotency key`,
    async () => {
      const idempotencyKey = `${DEFAULT_PROVIDER_ID}:parallel-${newId()}`;
      const attempts = Array.from({ length: PARALLEL }, () => bet({ idempotencyKey }));

      const { winners, losers, connections } = await race(attempts);

      expect(connections.size).toBeGreaterThan(1);
      expect(winners).toHaveLength(1);
      expect(conflictsOf(losers)).toEqual(Array(PARALLEL - 1).fill('IDEMPOTENCY_KEY'));
      expect(await storedIdsForKey(idempotencyKey)).toEqual(winners);
    },
    TIMEOUT_MS,
  );

  it(
    `stores one of ${PARALLEL} parallel copies of the same request`,
    async () => {
      const externalTransactionId = `replayed-${newId()}`;
      const attempts = Array.from({ length: PARALLEL }, () => bet({ externalTransactionId }));
      const idempotencyKey = `${DEFAULT_PROVIDER_ID}:${externalTransactionId}`;

      const { winners, losers, connections } = await race(attempts);

      expect(connections.size).toBeGreaterThan(1);
      expect(winners).toHaveLength(1);
      // Both unique keys collide; PostgreSQL reports whichever index it checks first.
      for (const conflict of conflictsOf(losers)) {
        expect(['IDEMPOTENCY_KEY', 'EXTERNAL_TRANSACTION_ID']).toContain(conflict);
      }
      expect(losers).toHaveLength(PARALLEL - 1);
      expect(await storedIdsForKey(idempotencyKey)).toEqual(winners);
    },
    TIMEOUT_MS,
  );

  it(
    'stores every one of many parallel inserts with distinct keys',
    async () => {
      const attempts = Array.from({ length: PARALLEL }, () => bet());

      const { winners, losers } = await race(attempts);

      expect(losers).toEqual([]);
      expect(winners.sort()).toEqual(attempts.map(({ id }) => id).sort());
    },
    TIMEOUT_MS,
  );
});
