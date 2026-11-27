import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { type EntityManager, MikroORM } from '@mikro-orm/postgresql';
import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '../../../src/config/config.module.ts';
import {
  buildMikroOrmOptions,
  POOL_ACQUIRE_TIMEOUT_MS,
  POOL_MAX_CONNECTIONS,
} from '../../../src/database/mikro-orm.config.ts';
import {
  DEFAULT_TRANSACTION_RUNNER_OPTIONS,
  MikroOrmTransactionRunner,
  TRANSACTION_RUNNER_OPTIONS,
  type TransactionRunnerOptions,
} from '../../../src/database/mikro-orm-transaction-runner.ts';
import { INBOX_REPOSITORY } from '../../../src/messaging/domain/inbox-repository.ts';
import { OUTBOX_REPOSITORY } from '../../../src/messaging/domain/outbox-repository.ts';
import { MessagingPersistenceModule } from '../../../src/messaging/infrastructure/persistence/messaging-persistence.module.ts';
import { MikroOrmInboxRepository } from '../../../src/messaging/infrastructure/persistence/mikro-orm-inbox.repository.ts';
import { MikroOrmOutboxRepository } from '../../../src/messaging/infrastructure/persistence/mikro-orm-outbox.repository.ts';
import { PrometheusMetrics } from '../../../src/platform/prometheus-metrics.ts';
import { TransientFailureError } from '../../../src/shared/errors.ts';
import { METRICS } from '../../../src/shared/metrics.ts';
import {
  TRANSACTION_RUNNER,
  type TransactionRunner,
} from '../../../src/shared/transaction-runner.ts';
import {
  WAGER_TRANSACTION_REPOSITORY,
  type WagerTransactionRepository,
} from '../../../src/wagering/domain/wager-transaction-repository.ts';
import { MikroOrmWagerTransactionRepository } from '../../../src/wagering/infrastructure/persistence/mikro-orm-wager-transaction.repository.ts';
import { WageringPersistenceModule } from '../../../src/wagering/infrastructure/persistence/wagering-persistence.module.ts';
import { LEDGER_READER } from '../../../src/wallet/domain/ledger-reader.ts';
import {
  WALLET_REPOSITORY,
  type WalletRepository,
} from '../../../src/wallet/domain/wallet-repository.ts';
import { LockTimingWalletRepository } from '../../../src/wallet/infrastructure/persistence/lock-timing-wallet.repository.ts';
import { MikroOrmLedgerReader } from '../../../src/wallet/infrastructure/persistence/mikro-orm-ledger-reader.ts';
import { MikroOrmWalletRepository } from '../../../src/wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts';
import { WalletPersistenceModule } from '../../../src/wallet/infrastructure/persistence/wallet-persistence.module.ts';
import { findClosedPort } from '../support/app-factory.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { integrationConfig } from '../support/env.ts';
import { openWallet } from '../support/fixtures.ts';

// The runner's per-transaction timeouts, the pool limits, and how connection, lock and pool
// failures leave run. Waits are proven by gates the holder opens once it holds what the other side
// needs, never by sleeping.

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

interface SessionTimeouts {
  lockTimeout: string;
  statementTimeout: string;
  idleInTransactionTimeout: string;
  pid: number;
}

async function show(em: EntityManager, setting: string): Promise<string> {
  const [row] = await em.execute<Record<string, string>[]>(`SHOW ${setting}`);
  const value = row?.[setting];
  if (value === undefined) {
    throw new Error(`SHOW ${setting} returned nothing`);
  }
  return value;
}

/** The three timeouts as SHOW reports them, and the backend pid, on `em`'s connection. */
async function sessionTimeouts(em: EntityManager): Promise<SessionTimeouts> {
  const [session] = await em.execute<{ pid: number }[]>('SELECT pg_backend_pid() AS pid');
  if (session === undefined) {
    throw new Error('pg_backend_pid() returned no row');
  }
  return {
    lockTimeout: await show(em, 'lock_timeout'),
    statementTimeout: await show(em, 'statement_timeout'),
    idleInTransactionTimeout: await show(em, 'idle_in_transaction_session_timeout'),
    pid: session.pid,
  };
}

async function failureOf(attempt: Promise<unknown>): Promise<unknown> {
  return attempt.then(
    () => {
      throw new Error('expected the run to fail');
    },
    (caught: unknown) => caught,
  );
}

function expectTransient(error: unknown, reason: string, code: string): void {
  expect(error).toBeInstanceOf(TransientFailureError);
  expect(error).toMatchObject({ name: 'TransientFailureError', reason, code });
  expect((error as Error).cause).toBeUndefined();
}

const SHORT: TransactionRunnerOptions = {
  lockTimeoutMs: 200,
  statementTimeoutMs: 10_000,
  idleInTransactionTimeoutMs: 10_000,
};

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db?.drop();
});

describe('MikroOrmTransactionRunner timeouts', () => {
  it('sets 5 s, 15 s and 30 s inside run by default', async () => {
    const inside = await db.runner.run(() =>
      sessionTimeouts(db.runner.transactionalEntityManager()),
    );

    expect(DEFAULT_TRANSACTION_RUNNER_OPTIONS).toEqual({
      lockTimeoutMs: 5_000,
      statementTimeoutMs: 15_000,
      idleInTransactionTimeoutMs: 30_000,
    });
    expect(inside).toMatchObject({
      lockTimeout: '5s',
      statementTimeout: '15s',
      idleInTransactionTimeout: '30s',
    });
  });

  it('sets the configured values inside run, and the same connection is back to its defaults after', async () => {
    // One connection only, so the reads before and after run are on the connection run used.
    const orm = await MikroORM.init({ ...buildMikroOrmOptions(db.config), pool: { max: 1 } });
    try {
      const runner = new MikroOrmTransactionRunner(orm, {
        lockTimeoutMs: 1234,
        statementTimeoutMs: 4321,
        idleInTransactionTimeoutMs: 9876,
      });
      const before = await sessionTimeouts(orm.em.fork());

      const inside = await runner.run(() => sessionTimeouts(runner.transactionalEntityManager()));
      const after = await sessionTimeouts(orm.em.fork());

      expect(inside).toEqual({
        lockTimeout: '1234ms',
        statementTimeout: '4321ms',
        idleInTransactionTimeout: '9876ms',
        pid: before.pid,
      });
      expect(after).toEqual(before);
      expect(before.lockTimeout).not.toBe('1234ms');
      expect(before.statementTimeout).not.toBe('4321ms');
      expect(before.idleInTransactionTimeout).not.toBe('9876ms');
    } finally {
      await orm.close(true);
    }
  });

  it('refuses timeouts that are not integers of at least 1 ms', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new MikroOrmTransactionRunner(db.orm, { ...SHORT, lockTimeoutMs: bad })).toThrow(
        RangeError,
      );
      expect(
        () => new MikroOrmTransactionRunner(db.orm, { ...SHORT, statementTimeoutMs: bad }),
      ).toThrow(RangeError);
      expect(
        () => new MikroOrmTransactionRunner(db.orm, { ...SHORT, idleInTransactionTimeoutMs: bad }),
      ).toThrow(RangeError);
    }
  });

  it('fails a wait for a wallet lock longer than lock_timeout as LOCK_TIMEOUT', async () => {
    const { wallet } = await openWallet(db, { balance: '100.00' });
    const runner = new MikroOrmTransactionRunner(db.orm, SHORT);
    const wallets = new MikroOrmWalletRepository(runner);
    const holds = deferred();
    const release = deferred();
    const holder = db.orm.em.fork().transactional(async (em) => {
      await em.execute('SELECT id FROM wallets WHERE id = ? FOR UPDATE', [wallet.id]);
      holds.resolve();
      await release.promise;
    });
    await holds.promise;

    const error = await failureOf(runner.run(() => wallets.lockById(wallet.id)));
    release.resolve();
    await holder;

    expectTransient(error, 'LOCK_TIMEOUT', '55P03');
    expect((error as Error).message).not.toContain('canceling');
    // Once the holder is gone the same runner locks the wallet.
    const locked = await runner.run(() => wallets.lockById(wallet.id));
    expect(locked?.id).toBe(wallet.id);
  });

  it('fails a statement longer than statement_timeout as STATEMENT_TIMEOUT', async () => {
    const runner = new MikroOrmTransactionRunner(db.orm, { ...SHORT, statementTimeoutMs: 200 });

    const error = await failureOf(
      runner.run(() => runner.transactionalEntityManager().execute('SELECT pg_sleep(5)')),
    );

    expectTransient(error, 'STATEMENT_TIMEOUT', '57014');
  });

  it('lets a TransientFailureError thrown by the work out as the same object', async () => {
    const thrown = new TransientFailureError('SERIALIZATION_FAILURE', 'REVERSAL');

    const error = await failureOf(
      db.runner.run(async () => {
        throw thrown;
      }),
    );

    expect(error).toBe(thrown);
  });
});

describe('MikroOrmTransactionRunner connection failures', () => {
  it('fails a run against a closed port as CONNECTION', async () => {
    const port = await findClosedPort();
    const orm = await MikroORM.init(
      buildMikroOrmOptions(integrationConfig({ DATABASE_NAME: db.name, DATABASE_PORT: `${port}` })),
    );
    try {
      const runner = new MikroOrmTransactionRunner(orm);
      let workRan = false;

      const error = await failureOf(
        runner.run(async () => {
          workRan = true;
        }),
      );

      expectTransient(error, 'CONNECTION', 'ECONNREFUSED');
      expect(workRan).toBe(false);
    } finally {
      await orm.close(true);
    }
  });

  it('fails a run that waits for a pooled connection longer than allowed as POOL_EXHAUSTED', async () => {
    const orm = await MikroORM.init({
      ...buildMikroOrmOptions(db.config),
      pool: { max: 1 },
      driverOptions: { connectionTimeoutMillis: 200 },
    });
    try {
      const runner = new MikroOrmTransactionRunner(orm);
      const holds = deferred();
      const release = deferred();
      const holder = runner.run(async () => {
        await runner.transactionalEntityManager().execute('SELECT 1');
        holds.resolve();
        await release.promise;
      });
      await holds.promise;
      let workRan = false;

      const error = await failureOf(
        runner.run(async () => {
          workRan = true;
        }),
      );
      release.resolve();
      await holder;

      expectTransient(error, 'POOL_EXHAUSTED', 'POOL_TIMEOUT');
      expect(workRan).toBe(false);
      // The connection came back to the pool: the next run gets it.
      expect(await runner.run(async () => 'ran')).toBe('ran');
    } finally {
      await orm.close(true);
    }
  });

  it('gives the pg pool at most 20 connections and a 5 s wait', async () => {
    const pool = (await db.orm.em.getConnection().getNativeClient()) as {
      options: { max?: number; connectionTimeoutMillis?: number };
    };

    expect(POOL_MAX_CONNECTIONS).toBe(20);
    expect(POOL_ACQUIRE_TIMEOUT_MS).toBe(5_000);
    expect(pool.options.max).toBe(POOL_MAX_CONNECTIONS);
    expect(pool.options.connectionTimeoutMillis).toBe(POOL_ACQUIRE_TIMEOUT_MS);
  });
});

const metrics = new PrometheusMetrics();

/** Stands in for PlatformModule, which provides METRICS globally in the application. */
@Global()
@Module({ providers: [{ provide: METRICS, useValue: metrics }], exports: [METRICS] })
class MetricsModule {}

describe('persistence modules', () => {
  it('provide every repository under its token, over the one runner of DatabaseModule', async () => {
    const { wallet } = await openWallet(db, { balance: '100.00' });
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot(db.config),
        MetricsModule,
        WalletPersistenceModule,
        WageringPersistenceModule,
        MessagingPersistenceModule,
      ],
    }).compile();
    try {
      const lockTimed = moduleRef.get<WalletRepository>(WALLET_REPOSITORY);
      const wallets = moduleRef.get(MikroOrmWalletRepository);
      const transactions = moduleRef.get<WagerTransactionRepository>(WAGER_TRANSACTION_REPOSITORY);
      const repositories = [
        wallets,
        moduleRef.get(LEDGER_READER),
        transactions,
        moduleRef.get(INBOX_REPOSITORY),
        moduleRef.get(OUTBOX_REPOSITORY),
      ];
      const runner = moduleRef.get<TransactionRunner>(TRANSACTION_RUNNER);

      // The wallet token is the class provider with its row locks timed; the others are aliases.
      expect(lockTimed).toBeInstanceOf(LockTimingWalletRepository);
      expect(Reflect.get(lockTimed as object, 'inner') === wallets).toBe(true);
      expect(Reflect.get(lockTimed as object, 'metrics')).toBe(metrics);
      expect(repositories[1]).toBeInstanceOf(MikroOrmLedgerReader);
      expect(transactions).toBeInstanceOf(MikroOrmWagerTransactionRepository);
      expect(repositories[3]).toBeInstanceOf(MikroOrmInboxRepository);
      expect(repositories[4]).toBeInstanceOf(MikroOrmOutboxRepository);
      for (const repository of repositories) {
        expect(Reflect.get(repository as object, 'runner')).toBe(runner);
      }
      expect(moduleRef.get(TRANSACTION_RUNNER_OPTIONS)).toEqual(DEFAULT_TRANSACTION_RUNNER_OPTIONS);

      const read = await runner.run(async () => ({
        wallet: await lockTimed.lockById(wallet.id),
        timeouts: await sessionTimeouts(
          moduleRef.get(MikroOrmTransactionRunner).transactionalEntityManager(),
        ),
      }));

      expect(read.wallet?.id).toBe(wallet.id);
      expect(metrics.snapshot().histograms.wallet_lock_wait_seconds?.count).toBe(1);
      expect(read.timeouts).toMatchObject({
        lockTimeout: '5s',
        statementTimeout: '15s',
        idleInTransactionTimeout: '30s',
      });
    } finally {
      await moduleRef.close();
    }
  });
});
