import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Money } from '../../../src/shared/money.ts';
import { SystemAccount } from '../../../src/wallet/domain/system-account.ts';
import { SystemLedgerEntry } from '../../../src/wallet/domain/system-ledger-entry.ts';
import type { Wallet } from '../../../src/wallet/domain/wallet.ts';
import type { WalletLedgerEntry } from '../../../src/wallet/domain/wallet-ledger-entry.ts';
import { MikroOrmWalletRepository } from '../../../src/wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { insertTransaction, newId, openWallet, walletBalances } from '../support/fixtures.ts';
import { pollUntil } from '../support/poll.ts';

// lockById with real parallel transactions on separate connections. Waits are proven by what
// PostgreSQL reports (pg_blocking_pids, NOWAIT), never by sleeping.

const LOCK_NOT_AVAILABLE = '55P03';

let db: TestDatabase;
let wallets: MikroOrmWalletRepository;

beforeAll(async () => {
  db = await createTestDatabase();
  wallets = new MikroOrmWalletRepository(db.runner);
});

afterAll(async () => {
  await db?.drop();
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Backend pid of the current runner transaction's connection. */
async function backendPid(): Promise<number> {
  const [row] = await db.runner
    .transactionalEntityManager()
    .execute<{ pid: number }[]>('SELECT pg_backend_pid() AS pid');
  if (row === undefined) {
    throw new Error('pg_backend_pid() returned no row');
  }
  return row.pid;
}

async function lockOrFail(id: string): Promise<Wallet> {
  const wallet = await wallets.lockById(id);
  if (wallet === undefined) {
    throw new Error('the wallet to lock does not exist');
  }
  return wallet;
}

/** Moves `wallet` inside the current run, after inserting the PROCESSED transaction it needs. */
async function move(
  wallet: Wallet,
  kind: 'BET' | 'WIN',
  amount: string,
): Promise<WalletLedgerEntry> {
  const money = Money.from({ amount, currency: wallet.currency });
  const transactionId = newId();
  const movement = { money, transactionId, entryId: newId(), at: new Date() };
  const entry = kind === 'BET' ? wallet.debit(movement) : wallet.credit(movement);
  // Through the transaction's own EntityManager: from another connection, the FK check on the
  // wallet would wait for the row lock this transaction holds.
  await insertTransaction(
    db,
    {
      id: transactionId,
      walletId: wallet.id,
      playerId: wallet.playerId,
      kind,
      status: 'PROCESSED',
      amount: money.toJSON().amount,
      currency: wallet.currency,
      observedBalanceAmount: entry.balanceAfter.toJSON().amount,
    },
    db.runner.transactionalEntityManager(),
  );
  await wallets.applyMovement(
    wallet,
    entry,
    SystemLedgerEntry.counterpartOf(
      entry,
      kind === 'BET' ? SystemAccount.Stakes : SystemAccount.Payouts,
    ),
  );
  return entry;
}

/** True when PostgreSQL reports session `waiting` blocked by session `holder`. */
async function isBlockedBy(waiting: number, holder: number): Promise<boolean> {
  const [row] = await db.sql<{ blocked: boolean }>(
    'SELECT ?::integer = ANY(pg_blocking_pids(?::integer)) AS blocked',
    [holder, waiting],
  );
  return row?.blocked === true;
}

/** Tries to lock the wallet row from a third connection without waiting; returns the SQLSTATE. */
async function nowaitLockState(walletId: string): Promise<string> {
  try {
    await db.sql('SELECT id FROM wallets WHERE id = ? FOR UPDATE NOWAIT', [walletId]);
    return 'acquired';
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : 'unknown';
  }
}

async function expectConsistent(walletId: string): Promise<void> {
  const balances = await walletBalances(db, walletId);
  expect(balances.stored).toBe(balances.reconstructed);
}

describe('MikroOrmWalletRepository.lockById', () => {
  it('makes a second transaction on the same wallet wait for the first, then see what it committed', async () => {
    const { wallet: opened } = await openWallet(db, { balance: '100.00' });
    const firstHolds = deferred<number>();
    const releaseFirst = deferred();
    const secondStarted = deferred<number>();
    let secondHasLock = false;

    const first = db.runner.run(async () => {
      const wallet = await lockOrFail(opened.id);
      await move(wallet, 'WIN', '25.00');
      firstHolds.resolve(await backendPid());
      await releaseFirst.promise;
    });
    const firstPid = await firstHolds.promise;

    const second = db.runner.run(async () => {
      secondStarted.resolve(await backendPid());
      const wallet = await lockOrFail(opened.id);
      secondHasLock = true;
      const seen = { balance: wallet.balance.toJSON().amount, version: wallet.version };
      await move(wallet, 'BET', '30.00');
      return seen;
    });
    const secondPid = await secondStarted.promise;

    await pollUntil(
      'the second transaction to wait for the row lock of the first',
      async () => ((await isBlockedBy(secondPid, firstPid)) ? true : undefined),
      { timeoutMs: 5_000, intervalMs: 10 },
    );
    // PostgreSQL says the second session is blocked by the first: it has not got the lock.
    expect(secondHasLock).toBe(false);
    // A plain read does not wait and sees only committed state, not the first's credit.
    const outside = await wallets.findById(opened.id);
    expect(outside?.balance.toJSON().amount).toBe('100.00');
    expect(outside?.version).toBe(1);

    releaseFirst.resolve();
    await first;
    const seenBySecond = await second;

    // Under READ COMMITTED the lock wait ends with a re-read of the row the first committed.
    expect(seenBySecond).toEqual({ balance: '125.00', version: 2 });
    const final = await wallets.findById(opened.id);
    expect(final?.balance.toJSON().amount).toBe('95.00');
    expect(final?.version).toBe(3);
    expect((await walletBalances(db, opened.id)).entryCount).toBe(3);
    await expectConsistent(opened.id);
  }, 15_000);

  it('lets transactions on different wallets hold their locks at the same time', async () => {
    const [left, right] = await Promise.all([
      openWallet(db, { balance: '100.00' }),
      openWallet(db, { balance: '100.00' }),
    ]);
    const leftHolds = deferred();
    const rightHolds = deferred();
    const release = deferred();

    const hold = (walletId: string, mine: Deferred<void>, theirs: Deferred<void>) =>
      db.runner.run(async () => {
        const wallet = await lockOrFail(walletId);
        await move(wallet, 'BET', '10.00');
        mine.resolve();
        // Waits for the other transaction to hold its own lock: if locks were shared across
        // wallets, neither would get here and the test would time out.
        await theirs.promise;
        await release.promise;
      });

    const leftRun = hold(left.wallet.id, leftHolds, rightHolds);
    const rightRun = hold(right.wallet.id, rightHolds, leftHolds);
    await Promise.all([leftHolds.promise, rightHolds.promise]);

    // Both rows are locked right now, each by its own transaction.
    expect(await nowaitLockState(left.wallet.id)).toBe(LOCK_NOT_AVAILABLE);
    expect(await nowaitLockState(right.wallet.id)).toBe(LOCK_NOT_AVAILABLE);

    release.resolve();
    await Promise.all([leftRun, rightRun]);

    for (const { wallet } of [left, right]) {
      const found = await wallets.findById(wallet.id);
      expect(found?.balance.toJSON().amount).toBe('90.00');
      expect(found?.version).toBe(2);
      await expectConsistent(wallet.id);
    }
    // Released after commit.
    expect(await nowaitLockState(left.wallet.id)).toBe('acquired');
  }, 15_000);

  it('holds the lock until the transaction rolls back, then the next one sees the old state', async () => {
    const { wallet: opened } = await openWallet(db, { balance: '100.00' });
    const holds = deferred();
    const release = deferred();

    class Abort extends Error {}
    const aborted = db.runner
      .run(async () => {
        const wallet = await lockOrFail(opened.id);
        await move(wallet, 'BET', '60.00');
        holds.resolve();
        await release.promise;
        throw new Abort('roll back');
      })
      .catch((error: unknown) => error);
    await holds.promise;

    expect(await nowaitLockState(opened.id)).toBe(LOCK_NOT_AVAILABLE);
    release.resolve();
    expect(await aborted).toBeInstanceOf(Abort);

    const seen = await db.runner.run(async () => lockOrFail(opened.id));
    expect(seen.balance.toJSON().amount).toBe('100.00');
    expect(seen.version).toBe(1);
    await expectConsistent(opened.id);
  });
});
