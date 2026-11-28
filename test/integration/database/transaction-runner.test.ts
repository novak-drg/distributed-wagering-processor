import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { DriverException } from '@mikro-orm/core';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../../src/app.module.ts';
import { MikroOrmTransactionRunner } from '../../../src/database/mikro-orm-transaction-runner.ts';
import {
  isUniqueViolation,
  NestedTransactionError,
  TransactionRequiredError,
  violatedConstraint,
} from '../../../src/database/persistence-errors.ts';
import { InboxMessageRecord } from '../../../src/messaging/infrastructure/persistence/inbox-message.record.ts';
import { InsufficientFundsError, PersistenceError } from '../../../src/shared/errors.ts';
import { Money } from '../../../src/shared/money.ts';
import {
  TRANSACTION_RUNNER,
  type TransactionRunner,
} from '../../../src/shared/transaction-runner.ts';
import { WagerTransactionRecord } from '../../../src/wagering/infrastructure/persistence/wager-transaction.record.ts';
import { Wallet } from '../../../src/wallet/domain/wallet.ts';
import { MikroOrmWalletRepository } from '../../../src/wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts';
import {
  WalletRecord,
  type WalletRow,
} from '../../../src/wallet/infrastructure/persistence/wallet.record.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId, openWallet, transactionRow } from '../support/fixtures.ts';

function walletRow(): WalletRow {
  const at = new Date();
  return {
    id: newId(),
    playerId: `player-${newId()}`,
    currency: 'BRL',
    balance: '0.00',
    version: 1,
    createdAt: at,
    updatedAt: at,
  };
}

function signal(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

class WorkFailed extends Error {
  override readonly name = 'WorkFailed';
}

describe('MikroOrmTransactionRunner', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
  });

  afterAll(async () => {
    await db?.drop();
  });

  async function walletExists(id: string): Promise<boolean> {
    return (await db.sql('SELECT 1 FROM wallets WHERE id = ?', [id])).length === 1;
  }

  it('commits what the work wrote when it resolves, and returns its result', async () => {
    const wallet = walletRow();

    const result = await db.runner.run(async () => {
      await db.runner.transactionalEntityManager().insert(WalletRecord, wallet);
      return 'done';
    });

    expect(result).toBe('done');
    expect(await walletExists(wallet.id)).toBe(true);
  });

  it('runs at READ COMMITTED', async () => {
    const [row] = await db.runner.run(() =>
      db.runner
        .transactionalEntityManager()
        .execute<{ transaction_isolation: string }[]>('SHOW transaction_isolation'),
    );

    expect(row?.transaction_isolation).toBe('read committed');
  });

  it('rolls back everything and rethrows the same error when the work rejects', async () => {
    const wallet = walletRow();
    const transaction = transactionRow({ walletId: wallet.id, playerId: wallet.playerId });
    const messageId = `message-${newId()}`;
    const thrown = new WorkFailed('work failed after writing');
    const seen: unknown[] = [];

    const error = await db.runner
      .run(async () => {
        const tx = db.runner.transactionalEntityManager();
        await tx.insert(WalletRecord, wallet);
        await tx.insert(WagerTransactionRecord, transaction);
        // Still the same transaction after several driver round trips: the store survived them.
        const later = db.runner.transactionalEntityManager();
        seen.push(later === tx, db.runner.entityManager() === tx, later.isInTransaction());
        await later.insert(InboxMessageRecord, {
          consumerName: 'consumer',
          messageId,
          payloadHash: 'a'.repeat(64),
          receivedAt: new Date(),
          processedAt: null,
        });
        throw thrown;
      })
      .catch((caught: unknown) => caught);

    expect(error).toBe(thrown);
    expect(error).toBeInstanceOf(WorkFailed);
    expect(seen).toEqual([true, true, true]);
    expect(await walletExists(wallet.id)).toBe(false);
    expect(await db.sql('SELECT 1 FROM wager_transactions WHERE id = ?', [transaction.id])).toEqual(
      [],
    );
    expect(await db.sql('SELECT 1 FROM inbox_messages WHERE message_id = ?', [messageId])).toEqual(
      [],
    );
  });

  it('refuses a run inside a run with NestedTransactionError, rolling the outer one back', async () => {
    const wallet = walletRow();

    const error = await db.runner
      .run(async () => {
        await db.runner.transactionalEntityManager().insert(WalletRecord, wallet);
        await db.runner.run(async () => 'nested');
      })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(NestedTransactionError);
    expect(await walletExists(wallet.id)).toBe(false);
  });

  it('throws TransactionRequiredError from transactionalEntityManager() outside run', () => {
    expect(() => db.runner.transactionalEntityManager()).toThrow(TransactionRequiredError);
  });

  it('gives a fresh auto-commit EntityManager from entityManager() outside run', async () => {
    const first = db.runner.entityManager();
    const second = db.runner.entityManager();
    const wallet = walletRow();
    await first.insert(WalletRecord, wallet);

    expect(first).not.toBe(second);
    expect(first.isInTransaction()).toBe(false);
    expect(await walletExists(wallet.id)).toBe(true);
  });

  it('runs parallel transactions on different connections that do not see each other uncommitted rows', async () => {
    const left = { wallet: walletRow(), wrote: signal(), read: signal() };
    const right = { wallet: walletRow(), wrote: signal(), read: signal() };

    const work = (mine: typeof left, theirs: typeof left) =>
      db.runner.run(async () => {
        const tx = db.runner.transactionalEntityManager();
        await tx.insert(WalletRecord, mine.wallet);
        mine.wrote.resolve();
        await theirs.wrote.promise;
        const visible = await tx.execute('SELECT 1 FROM wallets WHERE id = ?', [theirs.wallet.id]);
        const [session] = await tx.execute<{ pid: number }[]>('SELECT pg_backend_pid() AS pid');
        mine.read.resolve();
        // Second gate: stay open until the other side has read too. Otherwise one side could
        // commit first, and under READ COMMITTED the slower SELECT would see the committed row.
        await theirs.read.promise;
        return { visible: visible.length, pid: session?.pid };
      });

    const [fromLeft, fromRight] = await Promise.all([work(left, right), work(right, left)]);

    expect(fromLeft.visible).toBe(0);
    expect(fromRight.visible).toBe(0);
    expect(fromLeft.pid).toBeDefined();
    expect(fromLeft.pid).not.toBe(fromRight.pid);
    expect(await walletExists(left.wallet.id)).toBe(true);
    expect(await walletExists(right.wallet.id)).toBe(true);
  });

  describe('errors that leave run', () => {
    async function failureOfRun(work: () => Promise<unknown>): Promise<unknown> {
      return db.runner.run(work).then(
        () => {
          throw new Error('expected the run to fail');
        },
        (caught: unknown) => caught,
      );
    }

    function expectPersistenceError(
      error: unknown,
      fields: { code: string; constraint: string; table: string },
    ): void {
      expect(error).toBeInstanceOf(PersistenceError);
      expect(error).not.toBeInstanceOf(DriverException);
      expect(error).toMatchObject(fields);
      expect((error as PersistenceError).cause).toBeUndefined();
      expect(violatedConstraint(error)).toBe(fields.constraint);
    }

    it('turns a UNIQUE violation into a PersistenceError with its code and constraint', async () => {
      const first = walletRow();
      await db.orm.em.fork().insert(WalletRecord, first);
      const second = { ...walletRow(), playerId: first.playerId };

      const error = await failureOfRun(() =>
        db.runner.transactionalEntityManager().insert(WalletRecord, second),
      );

      expectPersistenceError(error, {
        code: '23505',
        constraint: 'wallets_player_currency_key',
        table: 'wallets',
      });
      expect(isUniqueViolation(error, 'wallets_player_currency_key')).toBe(true);
      expect((error as Error).message).not.toContain(first.playerId);
      expect(await walletExists(second.id)).toBe(false);
    });

    it('turns a CHECK violation into a PersistenceError with its code and constraint', async () => {
      const wallet = { ...walletRow(), balance: '-123.45' };

      const error = await failureOfRun(() =>
        db.runner.transactionalEntityManager().insert(WalletRecord, wallet),
      );

      expectPersistenceError(error, {
        code: '23514',
        constraint: 'wallets_balance_non_negative',
        table: 'wallets',
      });
      expect((error as Error).message).not.toContain(wallet.playerId);
      expect((error as Error).message).not.toContain('-123.45');
    });

    it('turns a RAISE from one of our triggers into a PersistenceError', async () => {
      const wallet = walletRow();
      await db.orm.em.fork().insert(WalletRecord, wallet);

      const error = await failureOfRun(() =>
        db.runner
          .transactionalEntityManager()
          .execute('DELETE FROM wallets WHERE id = ?', [wallet.id]),
      );

      expectPersistenceError(error, {
        code: '23000',
        constraint: 'wallets_no_delete',
        table: 'wallets',
      });
      expect(await walletExists(wallet.id)).toBe(true);
    });

    it('turns the raw pg error of a deferred trigger, raised at COMMIT, into a PersistenceError', async () => {
      const { wallet } = await openWallet(db, { balance: '100.00' });
      // PROCESSED and moving the balance, but without its ledger entry: only COMMIT notices.
      const processed = transactionRow({
        walletId: wallet.id,
        playerId: wallet.playerId,
        status: 'PROCESSED',
      });
      let workResolved = false;

      const error = await failureOfRun(async () => {
        await db.runner.transactionalEntityManager().insert(WagerTransactionRecord, processed);
        workResolved = true;
      });

      expect(workResolved).toBe(true);
      expectPersistenceError(error, {
        code: '23000',
        constraint: 'wager_transactions_processed_has_ledger_entry',
        table: 'wager_transactions',
      });
      expect(await db.sql('SELECT 1 FROM wager_transactions WHERE id = ?', [processed.id])).toEqual(
        [],
      );
    });

    it('lets a domain error out as the same object', async () => {
      const thrown = new InsufficientFundsError('the wallet has not enough balance');
      const wallet = walletRow();

      const error = await failureOfRun(async () => {
        await db.runner.transactionalEntityManager().insert(WalletRecord, wallet);
        throw thrown;
      });

      expect(error).toBe(thrown);
      expect(await walletExists(wallet.id)).toBe(false);
    });

    it('lets a driver error the work caught and replaced stay replaced', async () => {
      const wallet = walletRow();
      await db.orm.em.fork().insert(WalletRecord, wallet);
      const replaced = new WorkFailed('handled the duplicate');
      const seen: unknown[] = [];

      const error = await failureOfRun(async () => {
        const raw = await db.runner
          .transactionalEntityManager()
          .insert(WalletRecord, wallet)
          .catch((caught: unknown) => caught);
        // Inside run the repositories still see the driver error, which they translate.
        seen.push(raw instanceof DriverException, violatedConstraint(raw));
        throw replaced;
      });

      expect(error).toBe(replaced);
      expect(seen).toEqual([true, 'wallets_pkey']);
    });
  });

  describe('work left running after run ended', () => {
    /** Catches what `attempt` throws or rejects with, so the late work can report it. */
    async function outcomeOf(attempt: () => unknown): Promise<unknown> {
      try {
        return await attempt();
      } catch (error) {
        return error;
      }
    }

    it('sees no transaction: a late write fails, a late read and a new run work', async () => {
      const ended = signal();
      const outerWallet = walletRow();
      const lateWallet = walletRow();
      const unwritten = Wallet.open({
        id: newId(),
        playerId: `player-${newId()}`,
        initialBalance: Money.zero('BRL'),
        at: new Date(),
      }).wallet;
      const wallets = new MikroOrmWalletRepository(db.runner);
      const leftRunning: Promise<Record<string, unknown>>[] = [];

      await db.runner.run(async () => {
        await db.runner.transactionalEntityManager().insert(WalletRecord, outerWallet);
        // Started without await: it keeps this run's async context after run returns.
        leftRunning.push(
          (async () => {
            // Still inside the active run: a run here really is nested.
            const whileActive = await outcomeOf(() => db.runner.run(async () => 'nested'));
            await ended.promise;
            const lateWrite = await outcomeOf(() => wallets.insert(unwritten));
            const lateManager = await outcomeOf(() => db.runner.transactionalEntityManager());
            const reader = db.runner.entityManager();
            const [read] = await reader.execute<{ found: number }[]>(
              'SELECT count(*)::integer AS found FROM wallets WHERE id = ?',
              [outerWallet.id],
            );
            const newRun = await db.runner.run(async () => {
              const tx = db.runner.transactionalEntityManager();
              await tx.insert(WalletRecord, lateWallet);
              return { inTransaction: tx.isInTransaction(), reader: tx === reader };
            });
            return {
              whileActive,
              lateWrite,
              lateManager,
              readerInTransaction: reader.isInTransaction(),
              found: read?.found,
              newRun,
            };
          })(),
        );
      });
      ended.resolve();
      const [late] = leftRunning;
      if (late === undefined) {
        throw new Error('the late work was never started');
      }
      const result = await late;

      expect(result.whileActive).toBeInstanceOf(NestedTransactionError);
      expect(result.lateWrite).toBeInstanceOf(TransactionRequiredError);
      expect(result.lateManager).toBeInstanceOf(TransactionRequiredError);
      expect(result.readerInTransaction).toBe(false);
      expect(result.found).toBe(1);
      expect(result.newRun).toEqual({ inTransaction: true, reader: false });
      expect(await walletExists(outerWallet.id)).toBe(true);
      expect(await walletExists(lateWallet.id)).toBe(true);
      expect(await walletExists(unwritten.id)).toBe(false);
    });

    it('sees no transaction after a run that rolled back either', async () => {
      const ended = signal();
      const leftRunning: Promise<unknown>[] = [];

      const error = await db.runner
        .run(async () => {
          leftRunning.push(
            (async () => {
              await ended.promise;
              return outcomeOf(() => db.runner.transactionalEntityManager());
            })(),
          );
          throw new WorkFailed('roll back');
        })
        .catch((caught: unknown) => caught);
      ended.resolve();

      expect(error).toBeInstanceOf(WorkFailed);
      expect(await leftRunning[0]).toBeInstanceOf(TransactionRequiredError);
    });
  });

  it('is provided by the Nest container under TRANSACTION_RUNNER', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.forRoot(db.config)],
    }).compile();
    try {
      const runner = moduleRef.get<TransactionRunner>(TRANSACTION_RUNNER);
      const concrete = moduleRef.get(MikroOrmTransactionRunner);
      const wallet = walletRow();

      expect(runner).toBeInstanceOf(MikroOrmTransactionRunner);
      // TRANSACTION_RUNNER is an alias: repositories and use cases share one runner.
      expect(runner === concrete).toBe(true);

      await runner.run(async () => {
        await concrete.transactionalEntityManager().insert(WalletRecord, wallet);
      });

      expect(await walletExists(wallet.id)).toBe(true);
    } finally {
      await moduleRef.close();
    }
  });
});
