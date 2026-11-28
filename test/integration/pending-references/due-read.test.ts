import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import { TransactionRequiredError } from '../../../src/database/persistence-errors.ts';
import { Money } from '../../../src/shared/money.ts';
import { WagerTransaction } from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import type { DuePendingReferencesFilter } from '../../../src/wagering/domain/wager-transaction-repository.ts';
import { MikroOrmWagerTransactionRepository } from '../../../src/wagering/infrastructure/persistence/mikro-orm-wager-transaction.repository.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { DEFAULT_PROVIDER_ID, newId, openWallet, payloadHash } from '../support/fixtures.ts';
import { createObserver } from '../wagering-application/support.ts';
import { holdWalletLock } from './support.ts';

// How findDuePendingReferences shares a read between wallets, and how it leaves out a wallet whose
// row another session holds. It reads the whole table, so this file owns its database and builds
// one fixed data set; every test only reads it.

const T = Date.parse('2026-11-26T12:00:00.000Z');
const at = (offsetMs: number) => new Date(T + offsetMs);
/** Every row of the data set is due by then. */
const LATER = at(60_000);

let db: TestDatabase;
let observer: MikroORM;
let repository: MikroOrmWagerTransactionRepository;
const walletIds: string[] = [];
/** Ids by name: a1..a3 of the first wallet, b1 and b2 of the second, c1 of the third. */
const ids = new Map<string, string>();

beforeAll(async () => {
  db = await createTestDatabase();
  observer = await createObserver(db);
  repository = new MikroOrmWagerTransactionRepository(db.runner);
  // Started waiting at these offsets, so due 1 s later: the first wallet's three rows are the
  // oldest of the table, in front of the others.
  const schedule: [wallet: number, name: string, startedAt: number][] = [
    [0, 'a1', 0],
    [0, 'a2', 5],
    [0, 'a3', 10],
    [1, 'b1', 20],
    [1, 'b2', 25],
    [2, 'c1', 30],
  ];
  for (let index = 0; index < 3; index += 1) {
    const { wallet } = await openWallet(db, { balance: '0.00' });
    walletIds.push(wallet.id);
  }
  await db.runner.run(async () => {
    for (const [wallet, name, startedAt] of schedule) {
      const externalTransactionId = `ext-${newId()}`;
      const transaction = WagerTransaction.create({
        id: newId(),
        providerId: DEFAULT_PROVIDER_ID,
        externalTransactionId,
        idempotencyKey: `${DEFAULT_PROVIDER_ID}:${externalTransactionId}`,
        payloadHash: payloadHash(),
        walletId: walletIds[wallet] as string,
        playerId: `player-${newId()}`,
        roundId: 'round-1',
        gameId: 'game-1',
        kind: WagerTransactionKind.Refund,
        money: Money.from({ amount: '10.00', currency: 'BRL' }),
        referenceExternalTransactionId: `ext-${newId()}`,
        createdAt: at(startedAt),
      });
      transaction.markPendingReference(at(startedAt));
      await repository.insert(transaction);
      ids.set(name, transaction.id);
    }
  });
});

afterAll(async () => {
  await observer?.close(true);
  await db?.drop();
});

function walletId(index: number): string {
  return walletIds[index] as string;
}

/** The read in a runner transaction of its own, as the worker makes it. */
async function dueNames(
  now: Date,
  limit = 100,
  filter?: DuePendingReferencesFilter,
): Promise<string[]> {
  const names = new Map([...ids].map(([name, id]) => [id, name]));
  return (await db.runner.run(() => repository.findDuePendingReferences(now, limit, filter))).map(
    ({ id }) => names.get(id) ?? id,
  );
}

describe('findDuePendingReferences across wallets', () => {
  it('gives the wallets turns: the oldest due row of each, then the second ones, each turn oldest first', async () => {
    expect(await dueNames(LATER)).toEqual(['a1', 'b1', 'c1', 'a2', 'b2', 'a3']);
  });

  it('keeps one wallet from filling the limit while others have due rows', async () => {
    expect(await dueNames(LATER, 3)).toEqual(['a1', 'b1', 'c1']);
    expect(await dueNames(LATER, 4)).toEqual(['a1', 'b1', 'c1', 'a2']);
  });

  it('takes the turns among the rows due at now only', async () => {
    // b1 is due at 1 020, b2 and c1 later.
    expect(await dueNames(at(1_020))).toEqual(['a1', 'b1', 'a2', 'a3']);
    expect(await dueNames(at(1_019))).toEqual(['a1', 'a2', 'a3']);
  });

  it('gives a wallet alone all of its due rows, oldest first, up to the limit', async () => {
    expect(await dueNames(at(1_010), 2)).toEqual(['a1', 'a2']);
  });
});

describe('findDuePendingReferences with wallets to skip while locked', () => {
  it('leaves out, without waiting, the rows of a listed wallet another session holds', async () => {
    const holder = await holdWalletLock(observer, walletId(0));
    try {
      // The runner's transaction waits 5 s for a lock and then fails: the probe waits for none.
      const read = await dueNames(LATER, 100, { skipWhileLocked: [walletId(0)] });
      expect(read).toEqual(['b1', 'c1', 'b2']);
      // Not listed, a held wallet is read as usual.
      expect(await dueNames(LATER)).toEqual(['a1', 'b1', 'c1', 'a2', 'b2', 'a3']);
    } finally {
      await holder.release();
    }
  });

  it('reads a listed wallet that is free as usual', async () => {
    expect(await dueNames(LATER, 100, { skipWhileLocked: [walletId(0), walletId(1)] })).toEqual([
      'a1',
      'b1',
      'c1',
      'a2',
      'b2',
      'a3',
    ]);
  });

  it('releases the lock of a free listed wallet before it reads, in the transaction of the read', async () => {
    const lockedFromElsewhere = async (): Promise<boolean> => {
      try {
        await observer.em
          .fork()
          .transactional((em) =>
            em.execute('SELECT id FROM wallets WHERE id = ? FOR UPDATE NOWAIT', [walletId(1)]),
          );
        return false;
      } catch {
        return true;
      }
    };

    const [read, during] = await db.runner.run(async () => {
      const due = await repository.findDuePendingReferences(LATER, 100, {
        skipWhileLocked: [walletId(1)],
      });
      return [due.length, await lockedFromElsewhere()] as const;
    });

    expect(read).toBe(6);
    expect(during).toBe(false);
  });

  it('refuses to probe outside a transaction', async () => {
    await expect(
      repository.findDuePendingReferences(LATER, 100, { skipWhileLocked: [walletId(0)] }),
    ).rejects.toBeInstanceOf(TransactionRequiredError);
  });

  it('ignores an id that is not a uuid, which no wallet has', async () => {
    expect(await dueNames(LATER, 100, { skipWhileLocked: ['not-a-uuid', "x'; --"] })).toEqual([
      'a1',
      'b1',
      'c1',
      'a2',
      'b2',
      'a3',
    ]);
  });
});
