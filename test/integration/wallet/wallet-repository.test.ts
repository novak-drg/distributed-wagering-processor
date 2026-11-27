import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  TransactionRequiredError,
  violatedConstraint,
} from '../../../src/database/persistence-errors.ts';
import {
  ConcurrentModificationError,
  DomainError,
  PersistenceError,
  WalletAlreadyExistsError,
} from '../../../src/shared/errors.ts';
import { Money } from '../../../src/shared/money.ts';
import { LedgerDirection } from '../../../src/wallet/domain/ledger-direction.ts';
import { SystemAccount } from '../../../src/wallet/domain/system-account.ts';
import { SystemLedgerEntry } from '../../../src/wallet/domain/system-ledger-entry.ts';
import { Wallet } from '../../../src/wallet/domain/wallet.ts';
import { WalletLedgerEntry } from '../../../src/wallet/domain/wallet-ledger-entry.ts';
import { MikroOrmWalletRepository } from '../../../src/wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts';
import { SystemLedgerEntryRecord } from '../../../src/wallet/infrastructure/persistence/system-ledger-entry.record.ts';
import { walletToRow } from '../../../src/wallet/infrastructure/persistence/wallet.mapper.ts';
import { WalletRecord } from '../../../src/wallet/infrastructure/persistence/wallet.record.ts';
import { ledgerEntryToRow } from '../../../src/wallet/infrastructure/persistence/wallet-ledger-entry.mapper.ts';
import { WalletLedgerEntryRecord } from '../../../src/wallet/infrastructure/persistence/wallet-ledger-entry.record.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import {
  INTERNAL_PROVIDER_ID,
  insertTransaction,
  newId,
  openEmptyWallet,
  openWallet,
  walletBalances,
} from '../support/fixtures.ts';

let db: TestDatabase;
let wallets: MikroOrmWalletRepository;

beforeAll(async () => {
  db = await createTestDatabase();
  wallets = new MikroOrmWalletRepository(db.runner);
});

afterAll(async () => {
  await db?.drop();
});

function brl(amount: string): Money {
  return Money.from({ amount, currency: 'BRL' });
}

/** The error `work` rejects with. Fails the test when it resolves. */
async function failureOf(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  throw new Error('expected the operation to fail');
}

/** A wallet that has not been stored yet, opened by the domain. */
function newWallet(options: { playerId?: string; currency?: string; at?: Date } = {}): Wallet {
  return Wallet.open({
    id: newId(),
    playerId: options.playerId ?? `player-${newId()}`,
    initialBalance: Money.zero(options.currency ?? 'BRL'),
    at: options.at ?? new Date(),
  }).wallet;
}

async function lockOrFail(id: string): Promise<Wallet> {
  const wallet = await wallets.lockById(id);
  if (wallet === undefined) {
    throw new Error('the wallet to lock does not exist');
  }
  return wallet;
}

type MovementKind = 'BET' | 'WIN';

/**
 * Moves `wallet` through the domain and the repository, inside the current runner transaction.
 * The PROCESSED transaction the ledger trigger demands is inserted first: the trigger checks the
 * entry against it.
 */
async function move(
  wallet: Wallet,
  kind: MovementKind,
  amount: string,
  at: Date = new Date(),
): Promise<WalletLedgerEntry> {
  const money = Money.from({ amount, currency: wallet.currency });
  const transactionId = newId();
  const movement = { money, transactionId, entryId: newId(), at };
  const entry = kind === 'BET' ? wallet.debit(movement) : wallet.credit(movement);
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
      createdAt: at,
      processedAt: at,
    },
    db.runner.transactionalEntityManager(),
  );
  await wallets.applyMovement(wallet, entry, counterpartOf(entry, kind));
  return entry;
}

/** The house side of a movement of `kind`: BET goes to STAKES, WIN comes from PAYOUTS. */
function counterpartOf(
  entry: WalletLedgerEntry,
  kind: MovementKind | 'OPENING',
): SystemLedgerEntry {
  const account =
    kind === 'BET'
      ? SystemAccount.Stakes
      : kind === 'WIN'
        ? SystemAccount.Payouts
        : SystemAccount.Funding;
  return SystemLedgerEntry.counterpartOf(entry, account);
}

async function storedWallet(id: string) {
  return db.orm.em.fork().findOne(WalletRecord, { id });
}

async function storedEntries(walletId: string) {
  return db.orm.em
    .fork()
    .find(WalletLedgerEntryRecord, { walletId }, { orderBy: { walletVersion: 'asc' } });
}

async function transactionExists(id: string): Promise<boolean> {
  return (await db.sql('SELECT 1 FROM wager_transactions WHERE id = ?', [id])).length === 1;
}

async function expectConsistent(walletId: string): Promise<void> {
  const balances = await walletBalances(db, walletId);
  expect(balances.stored).toBe(balances.reconstructed);
}

describe('MikroOrmWalletRepository: insert and read', () => {
  it('round-trips every field through the table, dates with milliseconds included', async () => {
    const wallet = newWallet({ at: new Date('2026-11-26T10:11:12.345Z') });

    await db.runner.run(() => wallets.insert(wallet));

    const stored = await storedWallet(wallet.id);
    expect(stored).toMatchObject(walletToRow(wallet));
    const [raw] = await db.sql<{ balance: string; version: number; created_ms: string }>(
      `SELECT balance::text AS balance, version, to_char(created_at AT TIME ZONE 'UTC', 'MS') AS created_ms
         FROM wallets WHERE id = ?`,
      [wallet.id],
    );
    expect(raw).toEqual({ balance: '0.00', version: 1, created_ms: '345' });

    const found = await wallets.findById(wallet.id);
    expect(found).toBeInstanceOf(Wallet);
    expect(found && walletToRow(found)).toEqual(walletToRow(wallet));
    expect(found?.createdAt.toISOString()).toBe('2026-11-26T10:11:12.345Z');
  });

  it('round-trips a moved wallet: balance, version and updatedAt with milliseconds', async () => {
    const { wallet: opened } = await openWallet(db, {
      balance: '100.00',
      at: new Date('2026-11-26T08:00:00.001Z'),
    });
    const at = new Date('2026-11-26T09:30:15.678Z');

    const moved = await db.runner.run(async () => {
      const wallet = await lockOrFail(opened.id);
      await move(wallet, 'WIN', '0.01', at);
      return wallet;
    });

    const found = await wallets.findById(opened.id);
    expect(found && walletToRow(found)).toEqual(walletToRow(moved));
    expect(found?.balance.toJSON()).toEqual({ amount: '100.01', currency: 'BRL' });
    expect(found?.version).toBe(2);
    expect(found?.createdAt.toISOString()).toBe('2026-11-26T08:00:00.001Z');
    expect(found?.updatedAt.toISOString()).toBe('2026-11-26T09:30:15.678Z');
    await expectConsistent(opened.id);
  });

  it('refuses a second wallet for the same player and currency with WalletAlreadyExistsError', async () => {
    const first = newWallet();
    const second = newWallet({ playerId: first.playerId });
    await db.runner.run(() => wallets.insert(first));

    const error = await failureOf(db.runner.run(() => wallets.insert(second)));

    expect(error).toBeInstanceOf(WalletAlreadyExistsError);
    // The cause is the driver error reduced to safe fields: its detail named the player.
    const cause = (error as Error).cause;
    expect(cause).toBeInstanceOf(PersistenceError);
    expect(cause).toMatchObject({ code: '23505', table: 'wallets' });
    expect(violatedConstraint(cause)).toBe('wallets_player_currency_key');
    expect((cause as Error).message).not.toContain(first.playerId);
    expect(await storedWallet(second.id)).toBeNull();
  });

  it('accepts the same player in another currency', async () => {
    const brlWallet = newWallet();
    const usdWallet = newWallet({ playerId: brlWallet.playerId, currency: 'USD' });

    await db.runner.run(() => wallets.insert(brlWallet));
    await db.runner.run(() => wallets.insert(usdWallet));

    expect((await wallets.findById(usdWallet.id))?.currency).toBe('USD');
    expect((await wallets.findById(brlWallet.id))?.currency).toBe('BRL');
  });

  it('lets any other database error through untranslated, as a PersistenceError', async () => {
    const first = newWallet();
    await db.runner.run(() => wallets.insert(first));
    // Same id, another player: the primary key, not the (player, currency) uniqueness.
    const clash = Wallet.rehydrate({ ...walletState(first), playerId: `player-${newId()}` });

    const error = await failureOf(db.runner.run(() => wallets.insert(clash)));

    expect(error).not.toBeInstanceOf(DomainError);
    expect(error).toBeInstanceOf(PersistenceError);
    expect(error).toMatchObject({ code: '23505', table: 'wallets' });
    expect(violatedConstraint(error)).toBe('wallets_pkey');
  });

  it('returns undefined for an id that does not exist', async () => {
    expect(await wallets.findById(newId())).toBeUndefined();
    expect(await db.runner.run(() => wallets.lockById(newId()))).toBeUndefined();
  });

  it.each(['not-a-uuid', '', '0196f1c2-7a3b-7c4d-8e5f', "' OR 1=1 --"])(
    'returns undefined for the malformed id %p without querying',
    async (id) => {
      // A query would fail with 22P02 and abort the transaction; the follow-up SELECT proves none ran.
      const result = await db.runner.run(async () => {
        const found = await wallets.findById(id);
        const locked = await wallets.lockById(id);
        await db.runner.transactionalEntityManager().execute('SELECT 1');
        return { found, locked };
      });

      expect(result).toEqual({ found: undefined, locked: undefined });
      expect(await wallets.findById(id)).toBeUndefined();
    },
  );
});

describe('MikroOrmWalletRepository: opening', () => {
  it('opens a wallet with a balance: wallet, OPENING transaction and opening entry in one run', async () => {
    const at = new Date('2026-11-26T11:22:33.444Z');
    const openingTransactionId = newId();
    const { wallet, openingEntry } = Wallet.open({
      id: newId(),
      playerId: `player-${newId()}`,
      initialBalance: brl('150.00'),
      at,
      openingTransactionId,
      openingEntryId: newId(),
    });
    if (openingEntry === undefined) {
      throw new Error('a positive initial balance yields an opening entry');
    }

    await db.runner.run(async () => {
      await wallets.insert(wallet);
      await insertTransaction(
        db,
        {
          id: openingTransactionId,
          walletId: wallet.id,
          playerId: wallet.playerId,
          kind: 'OPENING',
          providerId: INTERNAL_PROVIDER_ID,
          externalTransactionId: `opening:${wallet.id}`,
          idempotencyKey: `${INTERNAL_PROVIDER_ID}:opening:${wallet.id}`,
          roundId: 'opening',
          gameId: 'opening',
          amount: '150.00',
          observedBalanceAmount: '150.00',
          createdAt: at,
          processedAt: at,
        },
        db.runner.transactionalEntityManager(),
      );
      await wallets.appendOpeningEntry(openingEntry, counterpartOf(openingEntry, 'OPENING'));
    });

    const found = await wallets.findById(wallet.id);
    expect(found?.balance.toJSON()).toEqual({ amount: '150.00', currency: 'BRL' });
    expect(found?.version).toBe(1);
    const entries = await storedEntries(wallet.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject(ledgerEntryToRow(openingEntry));
    expect(entries[0]?.createdAt.toISOString()).toBe('2026-11-26T11:22:33.444Z');
    const counterparts = await db.orm.em
      .fork()
      .find(SystemLedgerEntryRecord, { walletEntryId: openingEntry.id });
    expect(counterparts).toHaveLength(1);
    expect(counterparts[0]).toMatchObject({
      walletEntryId: openingEntry.id,
      transactionId: openingTransactionId,
      account: 'FUNDING',
      direction: 'DEBIT',
      amount: '150.00',
      currency: 'BRL',
    });
    expect(counterparts[0]?.createdAt.toISOString()).toBe('2026-11-26T11:22:33.444Z');
    await expectConsistent(wallet.id);
  });

  it('opens a wallet with zero balance: no transaction and no entry', async () => {
    const wallet = newWallet();

    await db.runner.run(() => wallets.insert(wallet));

    const found = await wallets.findById(wallet.id);
    expect(found?.balance.toJSON()).toEqual({ amount: '0.00', currency: 'BRL' });
    expect(found?.version).toBe(1);
    expect(await storedEntries(wallet.id)).toEqual([]);
    expect(await walletBalances(db, wallet.id)).toEqual({
      stored: '0.00',
      reconstructed: '0.00',
      entryCount: 0,
    });
  });

  it('refuses an opening entry that is not at wallet version 1, before any SQL', async () => {
    const { wallet } = await openEmptyWallet(db);
    const entry = WalletLedgerEntry.create({
      id: newId(),
      walletId: wallet.id,
      transactionId: newId(),
      direction: LedgerDirection.Credit,
      money: brl('10.00'),
      balanceBefore: brl('0.00'),
      balanceAfter: brl('10.00'),
      walletVersion: 2,
      createdAt: new Date(),
    });

    const outcome = await db.runner.run(async () => {
      const error = await failureOf(
        wallets.appendOpeningEntry(entry, counterpartOf(entry, 'OPENING')),
      );
      // Still usable: had the INSERT reached PostgreSQL, the trigger would have aborted it.
      await db.runner.transactionalEntityManager().execute('SELECT 1');
      return error;
    });

    expect(outcome).toBeInstanceOf(Error);
    expect(outcome).not.toBeInstanceOf(DomainError);
    expect((outcome as Error).message).toBe('an opening entry belongs to wallet version 1');
    expect(await storedEntries(wallet.id)).toEqual([]);
  });

  it('refuses an opening entry that does not start from zero, before any SQL', async () => {
    const { wallet } = await openEmptyWallet(db);
    const entry = WalletLedgerEntry.create({
      id: newId(),
      walletId: wallet.id,
      transactionId: newId(),
      direction: LedgerDirection.Credit,
      money: brl('10.00'),
      balanceBefore: brl('5.00'),
      balanceAfter: brl('15.00'),
      walletVersion: 1,
      createdAt: new Date(),
    });

    const outcome = await db.runner.run(async () => {
      const error = await failureOf(
        wallets.appendOpeningEntry(entry, counterpartOf(entry, 'OPENING')),
      );
      // Still usable: had the INSERT reached PostgreSQL, the trigger would have aborted it.
      await db.runner.transactionalEntityManager().execute('SELECT 1');
      return error;
    });

    expect(outcome).toBeInstanceOf(Error);
    expect(outcome).not.toBeInstanceOf(DomainError);
    expect((outcome as Error).message).toBe('an opening entry starts from a zero balance');
    expect(await storedEntries(wallet.id)).toEqual([]);
  });

  it('refuses an opening counterpart that does not mirror the entry, before any SQL', async () => {
    const { wallet } = await openEmptyWallet(db);
    const entry = WalletLedgerEntry.create({
      id: newId(),
      walletId: wallet.id,
      transactionId: newId(),
      direction: LedgerDirection.Credit,
      money: brl('10.00'),
      balanceBefore: brl('0.00'),
      balanceAfter: brl('10.00'),
      walletVersion: 1,
      createdAt: new Date(),
    });
    const smaller = WalletLedgerEntry.create({
      id: entry.id,
      walletId: wallet.id,
      transactionId: entry.transactionId,
      direction: LedgerDirection.Credit,
      money: brl('9.99'),
      balanceBefore: brl('0.00'),
      balanceAfter: brl('9.99'),
      walletVersion: 1,
      createdAt: entry.createdAt,
    });

    const outcome = await db.runner.run(async () => {
      const error = await failureOf(
        wallets.appendOpeningEntry(entry, counterpartOf(smaller, 'OPENING')),
      );
      // Still usable: had the INSERT reached PostgreSQL, the trigger would have aborted it.
      await db.runner.transactionalEntityManager().execute('SELECT 1');
      return error;
    });

    expect(outcome).toBeInstanceOf(Error);
    expect(outcome).not.toBeInstanceOf(DomainError);
    expect((outcome as Error).message).toBe('the counterpart does not mirror the ledger entry');
    expect(await storedEntries(wallet.id)).toEqual([]);
  });
});

describe('MikroOrmWalletRepository: applyMovement', () => {
  it('applies a credit: balance, version and the CREDIT entry are stored', async () => {
    const { wallet: opened } = await openWallet(db, { balance: '100.00' });

    const { wallet, entry } = await db.runner.run(async () => {
      const locked = await lockOrFail(opened.id);
      const applied = await move(locked, 'WIN', '25.50');
      return { wallet: locked, entry: applied };
    });

    const stored = await storedWallet(opened.id);
    expect(stored).toMatchObject({ balance: '125.50', version: 2 });
    expect(stored?.updatedAt.getTime()).toBe(wallet.updatedAt.getTime());
    const entries = await storedEntries(opened.id);
    expect(entries).toHaveLength(2);
    expect(entries[1]).toMatchObject({
      ...ledgerEntryToRow(entry),
      direction: 'CREDIT',
      amount: '25.50',
      balanceBefore: '100.00',
      balanceAfter: '125.50',
      walletVersion: 2,
    });
    await expectConsistent(opened.id);
  });

  it('applies a debit: balance, version and the DEBIT entry are stored', async () => {
    const { wallet: opened } = await openWallet(db, { balance: '100.00' });

    const entry = await db.runner.run(async () =>
      move(await lockOrFail(opened.id), 'BET', '100.00'),
    );

    expect(await storedWallet(opened.id)).toMatchObject({ balance: '0.00', version: 2 });
    const entries = await storedEntries(opened.id);
    expect(entries[1]).toMatchObject({
      ...ledgerEntryToRow(entry),
      direction: 'DEBIT',
      amount: '100.00',
      balanceBefore: '100.00',
      balanceAfter: '0.00',
      walletVersion: 2,
    });
    // Then the counterpart, written by the same call: the stake the house now holds.
    const [counterpart] = await db.orm.em
      .fork()
      .find(SystemLedgerEntryRecord, { walletEntryId: entry.id });
    expect(counterpart).toMatchObject({
      transactionId: entry.transactionId,
      account: 'STAKES',
      direction: 'CREDIT',
      amount: '100.00',
      currency: 'BRL',
    });
    await expectConsistent(opened.id);
  });

  it('applies several movements in one run, each with its own version', async () => {
    const { wallet: opened } = await openWallet(db, { balance: '50.00' });

    await db.runner.run(async () => {
      const wallet = await lockOrFail(opened.id);
      await move(wallet, 'BET', '20.00');
      await move(wallet, 'WIN', '5.25');
      await move(wallet, 'BET', '0.25');
    });

    expect(await storedWallet(opened.id)).toMatchObject({ balance: '35.00', version: 4 });
    expect((await storedEntries(opened.id)).map((entry) => entry.walletVersion)).toEqual([
      1, 2, 3, 4,
    ]);
    await expectConsistent(opened.id);
  });

  it('refuses a wallet read at a stale version with ConcurrentModificationError, writing nothing', async () => {
    const { wallet: opened } = await openWallet(db, { balance: '100.00' });
    // Read without the lock, as a caller that forgot lockById would.
    const stale = await wallets.findById(opened.id);
    if (stale === undefined) {
      throw new Error('the opened wallet must exist');
    }
    // Someone else moves the wallet after `stale` was read.
    await db.runner.run(async () => move(await lockOrFail(opened.id), 'WIN', '10.00'));
    const transactionId = newId();

    const error = await failureOf(
      db.runner.run(async () => {
        const entry = stale.debit({
          money: brl('30.00'),
          transactionId,
          entryId: newId(),
          at: new Date(),
        });
        await insertTransaction(
          db,
          {
            id: transactionId,
            walletId: stale.id,
            playerId: stale.playerId,
            kind: 'BET',
            status: 'PROCESSED',
            amount: '30.00',
            observedBalanceAmount: entry.balanceAfter.toJSON().amount,
          },
          db.runner.transactionalEntityManager(),
        );
        await wallets.applyMovement(stale, entry, counterpartOf(entry, 'BET'));
      }),
    );

    expect(error).toBeInstanceOf(ConcurrentModificationError);
    // The run rolled back as a whole: the transaction row written before the UPDATE is gone too.
    expect(await transactionExists(transactionId)).toBe(false);
    expect(await storedWallet(opened.id)).toMatchObject({ balance: '110.00', version: 2 });
    expect(await storedEntries(opened.id)).toHaveLength(2);
    await expectConsistent(opened.id);
  });

  it('refuses a wallet whose balance differs from its row at the same version with ConcurrentModificationError, writing nothing', async () => {
    const { wallet: opened } = await openWallet(db, { balance: '100.00' });
    const read = await wallets.findById(opened.id);
    if (read === undefined) {
      throw new Error('the opened wallet must exist');
    }
    // Version 1 as stored, but 999.00 instead of the 100.00 in the row: the debit below would
    // start the entry from a balance the ledger never had.
    const drifted = Wallet.rehydrate({ ...walletState(read), balance: brl('999.00') });
    const transactionId = newId();

    const error = await failureOf(
      db.runner.run(async () => {
        const entry = drifted.debit({
          money: brl('10.00'),
          transactionId,
          entryId: newId(),
          at: new Date(),
        });
        await insertTransaction(
          db,
          {
            id: transactionId,
            walletId: drifted.id,
            playerId: drifted.playerId,
            kind: 'BET',
            status: 'PROCESSED',
            amount: '10.00',
            observedBalanceAmount: entry.balanceAfter.toJSON().amount,
          },
          db.runner.transactionalEntityManager(),
        );
        await wallets.applyMovement(drifted, entry, counterpartOf(entry, 'BET'));
      }),
    );

    expect(error).toBeInstanceOf(ConcurrentModificationError);
    expect(await transactionExists(transactionId)).toBe(false);
    expect(await storedWallet(opened.id)).toMatchObject({ balance: '100.00', version: 1 });
    expect(await storedEntries(opened.id)).toHaveLength(1);
    await expectConsistent(opened.id);
  });

  describe('guards before any SQL', () => {
    // A wallet already moved in memory to version 2 with balance 110.00.
    function movedWallet(id: string): Wallet {
      return Wallet.rehydrate({
        id,
        playerId: 'player-guard',
        currency: 'BRL',
        balance: brl('110.00'),
        version: 2,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }

    function creditEntry(overrides: { walletId: string; walletVersion?: number; after?: string }) {
      const after = overrides.after ?? '110.00';
      return WalletLedgerEntry.create({
        id: newId(),
        walletId: overrides.walletId,
        transactionId: newId(),
        direction: LedgerDirection.Credit,
        money: brl('10.00'),
        balanceBefore: brl(after).subtract(brl('10.00')),
        balanceAfter: brl(after),
        walletVersion: overrides.walletVersion ?? 2,
        createdAt: new Date(),
      });
    }

    it.each([
      [
        'an entry of another wallet',
        (_id: string) => creditEntry({ walletId: newId() }),
        'the ledger entry belongs to another wallet',
      ],
      [
        'an entry at another version',
        (id: string) => creditEntry({ walletId: id, walletVersion: 3 }),
        'the ledger entry walletVersion differs from the wallet version',
      ],
      [
        'an entry ending at another balance',
        (id: string) => creditEntry({ walletId: id, after: '120.00' }),
        'the ledger entry balanceAfter differs from the wallet balance',
      ],
    ])('refuses %s', async (_label, entryFor, message) => {
      const { wallet: opened } = await openWallet(db, { balance: '100.00' });
      const wallet = movedWallet(opened.id);
      const entry = entryFor(opened.id);

      const outcome = await db.runner.run(async () => {
        const error = await failureOf(
          wallets.applyMovement(wallet, entry, counterpartOf(entry, 'WIN')),
        );
        // Still usable: no statement reached PostgreSQL.
        await db.runner.transactionalEntityManager().execute('SELECT 1');
        return error;
      });

      expect(outcome).toBeInstanceOf(Error);
      expect(outcome).not.toBeInstanceOf(DomainError);
      expect((outcome as Error).message).toBe(message);
      expect(await storedWallet(opened.id)).toMatchObject({ balance: '100.00', version: 1 });
      expect(await storedEntries(opened.id)).toHaveLength(1);
    });

    it('refuses a counterpart that mirrors another entry', async () => {
      const { wallet: opened } = await openWallet(db, { balance: '100.00' });
      const wallet = movedWallet(opened.id);
      const entry = creditEntry({ walletId: opened.id });
      const counterpart = counterpartOf(creditEntry({ walletId: opened.id }), 'WIN');

      const outcome = await db.runner.run(async () => {
        const error = await failureOf(wallets.applyMovement(wallet, entry, counterpart));
        // Still usable: no statement reached PostgreSQL.
        await db.runner.transactionalEntityManager().execute('SELECT 1');
        return error;
      });

      expect(outcome).toBeInstanceOf(Error);
      expect(outcome).not.toBeInstanceOf(DomainError);
      expect((outcome as Error).message).toBe('the counterpart does not mirror the ledger entry');
      expect(await storedWallet(opened.id)).toMatchObject({ balance: '100.00', version: 1 });
      expect(await storedEntries(opened.id)).toHaveLength(1);
    });
  });
});

describe('MikroOrmWalletRepository: transactions', () => {
  it('refuses every write and lockById outside runner.run with TransactionRequiredError', async () => {
    const wallet = newWallet();
    const { wallet: opened } = await openWallet(db, { balance: '100.00' });
    const moved = await wallets.findById(opened.id);
    if (moved === undefined) {
      throw new Error('the opened wallet must exist');
    }
    const entry = moved.credit({
      money: brl('1.00'),
      transactionId: newId(),
      entryId: newId(),
      at: new Date(),
    });
    const opening = WalletLedgerEntry.create({
      id: newId(),
      walletId: wallet.id,
      transactionId: newId(),
      direction: LedgerDirection.Credit,
      money: brl('1.00'),
      balanceBefore: brl('0.00'),
      balanceAfter: brl('1.00'),
      walletVersion: 1,
      createdAt: new Date(),
    });

    const attempts = [
      () => wallets.insert(wallet),
      () => wallets.appendOpeningEntry(opening, counterpartOf(opening, 'OPENING')),
      () => wallets.lockById(opened.id),
      () => wallets.lockById('not-a-uuid'),
      () => wallets.applyMovement(moved, entry, counterpartOf(entry, 'WIN')),
    ];

    for (const attempt of attempts) {
      expect(await failureOf(attempt())).toBeInstanceOf(TransactionRequiredError);
    }
    expect(await storedWallet(wallet.id)).toBeNull();
    expect(await storedWallet(opened.id)).toMatchObject({ balance: '100.00', version: 1 });
  });

  it('reads its own uncommitted writes inside the same run, and nobody else does', async () => {
    const wallet = newWallet();

    const seen = await db.runner.run(async () => {
      await wallets.insert(wallet);
      const inserted = await wallets.findById(wallet.id);
      const outside = await db.sql('SELECT 1 FROM wallets WHERE id = ?', [wallet.id]);
      return { inserted: inserted?.version, outside: outside.length };
    });

    expect(seen).toEqual({ inserted: 1, outside: 0 });
  });

  it('returns the new state after a movement in the same run, not a cached one', async () => {
    const { wallet: opened } = await openWallet(db, { balance: '100.00' });

    const seen = await db.runner.run(async () => {
      const locked = await lockOrFail(opened.id);
      const before = await wallets.findById(opened.id);
      await move(locked, 'BET', '40.00');
      const found = await wallets.findById(opened.id);
      const relocked = await wallets.lockById(opened.id);
      return [before, found, relocked].map((w) => w && walletToRow(w));
    });

    expect(seen.map((row) => row && { balance: row.balance, version: row.version })).toEqual([
      { balance: '100.00', version: 1 },
      { balance: '60.00', version: 2 },
      { balance: '60.00', version: 2 },
    ]);
    await expectConsistent(opened.id);
  });
});

function walletState(wallet: Wallet) {
  return {
    id: wallet.id,
    playerId: wallet.playerId,
    currency: wallet.currency,
    balance: wallet.balance,
    version: wallet.version,
    createdAt: wallet.createdAt,
    updatedAt: wallet.updatedAt,
  };
}
