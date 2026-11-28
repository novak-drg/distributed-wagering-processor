import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import { Money } from '../../../src/shared/money.ts';
import { WagerTransaction } from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import type { DuePendingReferencesFilter } from '../../../src/wagering/domain/wager-transaction-repository.ts';
import {
  DUE_READ_HEAD_BATCHES,
  MikroOrmWagerTransactionRepository,
} from '../../../src/wagering/infrastructure/persistence/mikro-orm-wager-transaction.repository.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { DEFAULT_PROVIDER_ID, newId, openWallet, payloadHash } from '../support/fixtures.ts';
import { createObserver } from '../wagering-application/support.ts';
import { holdWalletLock } from './support.ts';

// How deep findDuePendingReferences looks for the turns of the wallets: only among the rows due
// first, DUE_READ_HEAD_BATCHES times the limit. One wallet has exactly that many due rows for a
// limit of 2 in front of the one row of another wallet. The file owns its database and builds this
// data set once; every test only reads it.

const T = Date.parse('2026-11-26T12:00:00.000Z');
const at = (offsetMs: number) => new Date(T + offsetMs);
/** The head of a read with a limit of 2. */
const HEAD = 2 * DUE_READ_HEAD_BATCHES;
/** Every row of the data set is due by then. */
const LATER = at(HEAD + 60_000);

let db: TestDatabase;
let observer: MikroORM;
let repository: MikroOrmWagerTransactionRepository;
let crowdedWallet: string;
/** Ids by name: a1..a<HEAD> of the crowded wallet, b1 of the other one. */
const ids = new Map<string, string>();

beforeAll(async () => {
  db = await createTestDatabase();
  observer = await createObserver(db);
  repository = new MikroOrmWagerTransactionRepository(db.runner);
  const crowded = (await openWallet(db, { balance: '0.00' })).wallet.id;
  const other = (await openWallet(db, { balance: '0.00' })).wallet.id;
  crowdedWallet = crowded;
  // Started waiting one millisecond apart, so due 1 s later in this order: a1..a<HEAD>, then b1.
  const schedule: [walletId: string, name: string, startedAt: number][] = [];
  for (let index = 1; index <= HEAD; index += 1) {
    schedule.push([crowded, `a${index}`, index]);
  }
  schedule.push([other, 'b1', HEAD + 1]);
  await db.runner.run(async () => {
    for (const [walletId, name, startedAt] of schedule) {
      const externalTransactionId = `ext-${newId()}`;
      const transaction = WagerTransaction.create({
        id: newId(),
        providerId: DEFAULT_PROVIDER_ID,
        externalTransactionId,
        idempotencyKey: `${DEFAULT_PROVIDER_ID}:${externalTransactionId}`,
        payloadHash: payloadHash(),
        walletId,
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
}, 60_000);

afterAll(async () => {
  await observer?.close(true);
  await db?.drop();
});

async function dueNames(limit: number, filter?: DuePendingReferencesFilter): Promise<string[]> {
  const names = new Map([...ids].map(([name, id]) => [id, name]));
  const due = await db.runner.run(() => repository.findDuePendingReferences(LATER, limit, filter));
  return due.map(({ id }) => names.get(id) ?? id);
}

describe('findDuePendingReferences over more due rows than its head', () => {
  it('gives no turn to a wallet whose rows are all behind the head', async () => {
    expect(await dueNames(2)).toEqual(['a1', 'a2']);
  });

  it('gives the turns among the rows of the head', async () => {
    // With a limit of 3 the head is deeper and reaches b1.
    expect(await dueNames(3)).toEqual(['a1', 'b1', 'a2']);
  });

  it('cuts the head after it leaves out the rows of a listed wallet another session holds', async () => {
    const holder = await holdWalletLock(observer, crowdedWallet);
    try {
      expect(await dueNames(2, { skipWhileLocked: [crowdedWallet] })).toEqual(['b1']);
    } finally {
      await holder.release();
    }
  });
});
