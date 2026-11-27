import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { MikroORM } from '@mikro-orm/postgresql';
import { buildMikroOrmOptions } from '../../../src/database/mikro-orm.config.ts';
import { MikroOrmTransactionRunner } from '../../../src/database/mikro-orm-transaction-runner.ts';
import { TransientFailureError } from '../../../src/shared/errors.ts';
import { createConsumerHarness, expectInvariant } from '../consumer/support.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { integrationConfig } from '../support/env.ts';
import { pollUntil } from '../support/poll.ts';
import { PgProxy } from '../support/proxies.ts';
import { createTestQueues, type TestQueues } from '../support/queues.ts';
import { wagerMessage } from '../support/wager-messages.ts';
import { newWallet, transactionsOf } from '../wagering-application/support.ts';

// A PostgreSQL that goes silent without closing the connection: the application reaches it
// through a TCP proxy that freezes all traffic. The client-side query deadline of the pool ends
// the wait, the run fails as a transient CONNECTION failure, and the consumer retries the message
// instead of hanging on it. The deadline is 1 s here (the application uses 20 s).

setDefaultTimeout(60_000);

const QUERY_TIMEOUT_MS = 1_000;
/**
 * The statement up to the deadline (the client then closes the connection, so its ROLLBACK fails
 * at once), and room for a slow machine.
 */
const RUN_BOUND_MS = QUERY_TIMEOUT_MS + 1_500;
/** Below the query deadline, so the server would report a slow statement first. */
const RUNNER_OPTIONS = {
  lockTimeoutMs: 200,
  statementTimeoutMs: 500,
  idleInTransactionTimeoutMs: 30_000,
};

let db: TestDatabase;
let proxy: PgProxy;
let orm: MikroORM;

beforeAll(async () => {
  db = await createTestDatabase();
  proxy = new PgProxy();
  await proxy.start();
  const config = integrationConfig({ DATABASE_NAME: db.name, DATABASE_PORT: String(proxy.port) });
  orm = await MikroORM.init({
    ...buildMikroOrmOptions(config, { queryTimeoutMs: QUERY_TIMEOUT_MS }),
    // One connection, kept warm: the run below uses the connection the proxy freezes.
    pool: { min: 1, max: 1 },
    contextName: 'frozen',
  });
});

afterAll(async () => {
  proxy?.thaw();
  await orm?.close(true);
  await proxy?.stop();
  await db?.drop();
});

describe('a database that stops answering', () => {
  it('fails the run as a transient CONNECTION failure within the query deadline, and recovers', async () => {
    const runner = new MikroOrmTransactionRunner(orm, RUNNER_OPTIONS);
    expect(
      await runner.run(() => runner.transactionalEntityManager().execute('SELECT 1 AS one')),
    ).toEqual([{ one: 1 }]);

    const startedAt = performance.now();
    const failure = await runner
      .run(async () => {
        proxy.freeze();
        await runner.transactionalEntityManager().execute('SELECT 2');
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    const tookMs = performance.now() - startedAt;
    proxy.thaw();

    expect(failure).toBeInstanceOf(TransientFailureError);
    expect(failure).toMatchObject({ reason: 'CONNECTION', code: 'QUERY_TIMEOUT' });
    expect(tookMs).toBeGreaterThanOrEqual(QUERY_TIMEOUT_MS - 50);
    expect(tookMs).toBeLessThan(RUN_BOUND_MS);
    expect(
      await runner.run(() => runner.transactionalEntityManager().execute('SELECT 3 AS three')),
    ).toEqual([{ three: 3 }]);
  });

  it('makes the consumer retry the message instead of hanging, and apply it once the database answers', async () => {
    let queues: TestQueues | undefined;
    try {
      queues = await createTestQueues();
      // The consumer's use case runs on the proxied pool; the test reads through its own.
      const harness = createConsumerHarness({ ...db, orm }, queues, RUNNER_OPTIONS);
      const consumer = harness.consumer();
      const wallet = await newWallet(db);
      const message = wagerMessage(wallet);
      await orm.em.fork().execute('SELECT 1');
      proxy.freeze();
      await queues.send(JSON.stringify(message), { groupId: wallet.id });

      consumer.start();
      try {
        // Written once the backoff of the retry is applied.
        const retried = await pollUntil(
          'a retry of the message',
          async () => harness.logger.withMessage('queue message handled')[0],
          { timeoutMs: 15_000 },
        );
        expect(retried.level).toBe('warn');
        expect(retried.fields).toMatchObject({
          messageId: message.messageId,
          receiveCount: 1,
          disposition: 'RETRY',
          reason: 'CONNECTION',
        });
        expect(harness.counter('queue_message_retries_total', { reason: 'CONNECTION' })).toBe(1);
        expect(harness.counter('transient_failures_total', { reason: 'CONNECTION' })).toBe(1);

        proxy.thaw();
        await pollUntil(
          'the message applied',
          async () =>
            harness.logger
              .withMessage('queue message handled')
              .find((line) => line.fields.reason === 'PROCESSED'),
          { timeoutMs: 15_000 },
        );
        expect((await transactionsOf(db, wallet.id)).map((tx) => tx.status)).toEqual(['PROCESSED']);
        await expectInvariant(db, harness, wallet.id);
      } finally {
        proxy.thaw();
        await consumer.stop();
      }
    } finally {
      await queues?.delete();
    }
  });
});
