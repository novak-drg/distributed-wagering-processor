import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { MikroORM } from '@mikro-orm/postgresql';
import { buildMikroOrmOptions } from '../../../src/database/mikro-orm.config.ts';
import type { QueueDependency } from '../../../src/messaging/sqs/sqs-queue-consumer.ts';
import { databaseDependency } from '../../../src/workers/database-dependency.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { integrationConfig } from '../support/env.ts';
import { pollUntil } from '../support/poll.ts';
import { PgProxy } from '../support/proxies.ts';
import { createTestQueues, type TestQueues } from '../support/queues.ts';
import { type WagerMessage, wagerMessage } from '../support/wager-messages.ts';
import {
  inboxRow,
  newWallet,
  transactionsOf,
  type WalletRef,
} from '../wagering-application/support.ts';
import {
  createConsumerHarness,
  expectInvariant,
  TEST_CONSUMER_OPTIONS,
  waitUntilEmpty,
} from './support.ts';

// Section 10 ("transient errors: retry with backoff; a limit of attempts before the DLQ"):
// PostgreSQL goes down for longer than the attempts of a message last. The consumer reaches it
// through a proxy that closes every connection while it is down. A message that fails because the
// database is out of reach backs off as any retry does, and then no loop receives until a probe of
// the database answers: nothing waiting in the queue is received, or counted, meanwhile. Once the
// database is back every message is applied, and nothing reaches the dead-letter queue.

setDefaultTimeout(60_000);

/** Attempts per message: three receives, 1 s and 2 s apart, span about 3 s. */
const MAX_RECEIVE_COUNT = 3;
/**
 * Failed probes the outage lasts: one a second (the probe pauses are capped at 1 s here), so the
 * outage outlasts the three attempts a message would otherwise spend in it.
 */
const OUTAGE_PROBES = 6;
const OUTAGE_TIMEOUT_MS = 20_000;
/** One wallet per group: more groups than loops, so one message waits unreceived. */
const WALLETS = 4;

let db: TestDatabase;
let proxy: PgProxy;
let orm: MikroORM;
let queues: TestQueues;

beforeAll(async () => {
  db = await createTestDatabase();
  queues = await createTestQueues({ maxReceiveCount: MAX_RECEIVE_COUNT });
  proxy = new PgProxy();
  await proxy.start();
  orm = await MikroORM.init({
    ...buildMikroOrmOptions(
      integrationConfig({ DATABASE_NAME: db.name, DATABASE_PORT: String(proxy.port) }),
    ),
    contextName: 'outage',
  });
});

afterAll(async () => {
  proxy?.comeBack();
  await orm?.close(true);
  await proxy?.stop();
  await queues?.delete();
  await db?.drop();
});

describe('PostgreSQL down for longer than the attempts of a message', () => {
  it('receives nothing until the database answers, then applies every message once', async () => {
    // The consumer's use case and probe run on the proxied pool; the test reads through its own.
    const harness = createConsumerHarness({ ...db, orm }, queues);
    let failedProbes = 0;
    const database = databaseDependency(harness.runner);
    const dependency: QueueDependency = {
      isDown: database.isDown,
      probe: async () => {
        try {
          return await database.probe();
        } catch (error) {
          failedProbes += 1;
          throw error;
        }
      },
    };
    const consumer = harness.consumer({ dependency });
    const wallets: WalletRef[] = [];
    const sent: WagerMessage[] = [];
    for (let index = 0; index < WALLETS; index += 1) {
      const wallet = await newWallet(db);
      wallets.push(wallet);
      sent.push(wagerMessage(wallet));
    }
    const handledOf = (message: WagerMessage) =>
      harness.logger
        .withMessage('queue message handled')
        .filter((line) => line.fields.messageId === message.messageId)
        .map((line) => `${String(line.fields.receiveCount)} ${String(line.fields.reason)}`);
    const deadLettered = async (): Promise<number> => {
      const { visible, notVisible } = await queues.counts('dlq');
      return visible + notVisible;
    };

    proxy.goDown();
    for (const [index, message] of sent.entries()) {
      await queues.send(JSON.stringify(message), { groupId: wallets[index]?.id ?? '' });
    }
    consumer.start();
    try {
      // The outage lasts while the probes fail, unless something reaches the dead-letter queue.
      await pollUntil(
        `${OUTAGE_PROBES} failed probes of the database, or a dead letter`,
        async () =>
          failedProbes >= OUTAGE_PROBES || (await deadLettered()) > 0 ? true : undefined,
        { timeoutMs: OUTAGE_TIMEOUT_MS, intervalMs: 50 },
      );
      expect(await deadLettered()).toBe(0);
      // Each loop handled at most the one message it held when the database went away, on its
      // first receive; nothing was received again while the database stayed down.
      const duringOutage = sent.map(handledOf);
      expect(duringOutage.flat().length).toBeGreaterThan(0);
      expect(duringOutage.flat().length).toBeLessThanOrEqual(TEST_CONSUMER_OPTIONS.receivers);
      for (const handled of duringOutage) {
        expect(handled).toEqual(handled.length === 0 ? [] : ['1 CONNECTION']);
      }
      expect(await queues.counts('queue')).toEqual({ visible: WALLETS, notVisible: 0 });
      expect(
        harness.logger.withMessage('queue receiving paused').map((line) => line.fields),
      ).toEqual([{ worker: 'queue-consumer', queue: queues.names.queue, reason: 'CONNECTION' }]);
    } finally {
      proxy.comeBack();
    }

    await waitUntilEmpty(queues, 'queue');
    await pollUntil('every message applied', async () => {
      for (const wallet of wallets) {
        const transactions = await transactionsOf(db, wallet.id);
        if (transactions[0]?.status !== 'PROCESSED') {
          return undefined;
        }
      }
      return true;
    });
    await consumer.stop();

    const [resumed, ...others] = harness.logger.withMessage('queue receiving resumed');
    expect(others).toEqual([]);
    expect(resumed?.fields.failedProbes).toBeGreaterThanOrEqual(OUTAGE_PROBES);
    // A message tried in the outage is applied on its second receive; the others on their first.
    for (const message of sent) {
      const handled = handledOf(message);
      expect(handled).toEqual(
        handled.length === 2 ? ['1 CONNECTION', '2 PROCESSED'] : ['1 PROCESSED'],
      );
      expect((await inboxRow(db, message.messageId))?.processedAt).not.toBeNull();
    }
    expect(await deadLettered()).toBe(0);
    for (const wallet of wallets) {
      expect(await transactionsOf(db, wallet.id)).toHaveLength(1);
      await expectInvariant(db, harness, wallet.id);
    }
  });
});
