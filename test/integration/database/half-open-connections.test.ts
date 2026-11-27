import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { MikroORM } from '@mikro-orm/postgresql';
import { buildMikroOrmOptions } from '../../../src/database/mikro-orm.config.ts';
import { MikroOrmTransactionRunner } from '../../../src/database/mikro-orm-transaction-runner.ts';
import { TimeoutClosingClient } from '../../../src/database/timeout-closing-client.ts';
import { classifyTransientFailure } from '../../../src/database/transient-failures.ts';
import { TransientFailureError } from '../../../src/shared/errors.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { integrationConfig } from '../support/env.ts';
import { PgProxy } from '../support/proxies.ts';

// Pooled connections left half-open, as after a failover that sends no reset: the proxy drops what
// goes either way on the connections open at that moment, while new connections reach a healthy
// database. Each dead connection costs one caller one query deadline (1 s here, 20 s in the
// application); the client then closes it, and from then on the pool serves new connections.

setDefaultTimeout(60_000);

const QUERY_TIMEOUT_MS = 1_000;
const POOL_SIZE = 3;
/** One query deadline, and room for a slow machine. */
const ONE_DEADLINE_BOUND_MS = QUERY_TIMEOUT_MS + 1_500;
const RUNNER_OPTIONS = {
  lockTimeoutMs: 200,
  statementTimeoutMs: 500,
  idleInTransactionTimeoutMs: 30_000,
};

/** The pg-pool members this test reads. */
interface NativePool {
  readonly Client: unknown;
  readonly totalCount: number;
  readonly idleCount: number;
}

interface Outcome {
  readonly result?: unknown;
  readonly failure?: unknown;
  readonly tookMs: number;
}

let db: TestDatabase;
let proxy: PgProxy;
let orm: MikroORM;
let pool: NativePool;
let runner: MikroOrmTransactionRunner;

beforeAll(async () => {
  db = await createTestDatabase();
  proxy = new PgProxy();
  await proxy.start();
  const config = integrationConfig({ DATABASE_NAME: db.name, DATABASE_PORT: String(proxy.port) });
  orm = await MikroORM.init({
    ...buildMikroOrmOptions(config, { queryTimeoutMs: QUERY_TIMEOUT_MS }),
    pool: { min: 0, max: POOL_SIZE },
    contextName: 'half-open',
  });
  pool = (await orm.em.getConnection().getNativeClient()) as unknown as NativePool;
  runner = new MikroOrmTransactionRunner(orm, RUNNER_OPTIONS);
});

afterAll(async () => {
  await orm?.close(true);
  await proxy?.stop();
  await db?.drop();
});

/** Fills the pool with POOL_SIZE idle connections, then black-holes every one of them. */
async function poolOfDeadConnections(): Promise<void> {
  // Each run holds its connection while the others start, so each gets one of its own.
  await Promise.all(
    Array.from({ length: POOL_SIZE }, () =>
      runner.run(() => runner.transactionalEntityManager().execute('SELECT pg_sleep(0.2)')),
    ),
  );
  expect(pool.totalCount).toBe(POOL_SIZE);
  expect(pool.idleCount).toBe(POOL_SIZE);
  proxy.blackholeOpen();
}

/** `attempts` calls of `query` in sequence, each with its outcome and duration. */
async function inSequence(attempts: number, query: () => Promise<unknown>): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const startedAt = performance.now();
    const outcome = await query().then(
      (result: unknown) => ({ result }),
      (failure: unknown) => ({ failure }),
    );
    outcomes.push({ ...outcome, tookMs: performance.now() - startedAt });
  }
  return outcomes;
}

describe('pooled connections left half-open', () => {
  it('are built with the client that closes a connection on a query deadline', () => {
    expect(pool.Client).toBe(TimeoutClosingClient);
  });

  it('fail one transaction each, within one query deadline, and the runs after it work', async () => {
    await poolOfDeadConnections();

    const outcomes = await inSequence(POOL_SIZE + 3, () =>
      runner.run(() => runner.transactionalEntityManager().execute('SELECT 1 AS one')),
    );

    for (const { failure, tookMs } of outcomes.slice(0, POOL_SIZE)) {
      expect(failure).toBeInstanceOf(TransientFailureError);
      expect(failure).toMatchObject({ reason: 'CONNECTION', code: 'QUERY_TIMEOUT' });
      expect(tookMs).toBeGreaterThanOrEqual(QUERY_TIMEOUT_MS - 50);
      expect(tookMs).toBeLessThan(ONE_DEADLINE_BOUND_MS);
    }
    for (const outcome of outcomes.slice(POOL_SIZE)) {
      expect(outcome.failure).toBeUndefined();
      expect(outcome.result).toEqual([{ one: 1 }]);
    }
    // The dead connections are gone; the runs after them shared one new connection.
    expect(pool.totalCount).toBe(1);
  });

  it('fail one auto-commit query each, within one query deadline, and the queries after it work', async () => {
    await poolOfDeadConnections();

    const outcomes = await inSequence(POOL_SIZE + 3, () =>
      orm.em.fork().execute('SELECT 1 AS one'),
    );

    for (const { failure, tookMs } of outcomes.slice(0, POOL_SIZE)) {
      expect(classifyTransientFailure(failure)).toEqual({
        reason: 'CONNECTION',
        code: 'QUERY_TIMEOUT',
      });
      expect(tookMs).toBeGreaterThanOrEqual(QUERY_TIMEOUT_MS - 50);
      expect(tookMs).toBeLessThan(ONE_DEADLINE_BOUND_MS);
    }
    for (const outcome of outcomes.slice(POOL_SIZE)) {
      expect(outcome.failure).toBeUndefined();
      expect(outcome.result).toEqual([{ one: 1 }]);
    }
    expect(pool.totalCount).toBe(1);
  });
});
