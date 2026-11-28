import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SendMessageCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { MikroORM } from '@mikro-orm/postgresql';
import { deadLetterMessage } from '../../../src/messaging/sqs/dead-letter.ts';
import { createSqsClient } from '../../../src/messaging/sqs/sqs.client.ts';
import { failureOf, type RedriveSummary, redrive } from '../../../src/tools/dead-letter-redrive.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { integrationConfig, integrationEnv } from '../support/env.ts';
import { markSensitiveAmount, recordLogLine } from '../support/log-hygiene.ts';
import { pollUntil } from '../support/poll.ts';
import { createTestQueues, type TestQueues } from '../support/queues.ts';
import { wagerMessage } from '../support/wager-messages.ts';
import {
  createObserver,
  eventsOf,
  inboxRow,
  ledgerOf,
  newWallet,
  transactionsOf,
  type WalletRef,
  walletState,
} from '../wagering-application/support.ts';
import {
  type ConsumerHarness,
  createConsumerHarness,
  expectInvariant,
  type HeldLock,
  holdWalletLock,
  type LogLine,
  receiveAll,
  waitUntilEmpty,
} from './support.ts';

// Balances and amounts these tests expect: no log line, and no line of the tool, may hold them.
markSensitiveAmount('25.00', '75.00');

// Section 10 ("a limit of attempts before the DLQ", "redelivery without duplicating effects") and
// section 14 ("retry, DLQ, crash recovery"): bun run dlq:redrive moves dead letters back to the
// wager queue, against the real queues, with the real consumer applying what comes back. The
// inbox and the unique indexes, not the broker, keep a message moved twice from applying twice.

setDefaultTimeout(60_000);

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

let db: TestDatabase;
let observer: MikroORM;

beforeAll(async () => {
  db = await createTestDatabase();
  observer = await createObserver(db);
});

afterAll(async () => {
  await observer?.close(true);
  await db?.drop();
});

/** Runs `bun run dlq:redrive -- <args>` over the test queues; every line it prints is swept. */
async function runRedrive(
  queues: TestQueues,
  ...args: string[]
): Promise<{ code: number; summary: unknown; stderr: string }> {
  const child = Bun.spawn([process.execPath, 'run', '--silent', 'dlq:redrive', '--', ...args], {
    cwd: ROOT,
    env: { ...process.env, ...integrationEnv(queues.env) },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  for (const line of `${stdout}\n${stderr}`.split('\n')) {
    recordLogLine('dlq-redrive', line);
  }
  const lines = stdout.trim().split('\n');
  expect(lines).toHaveLength(1);
  return { code, summary: JSON.parse(lines[0] ?? ''), stderr };
}

/** Sends to the DLQ the copy the consumer sends of a delivery of `body` with `reason`. */
async function sendDeadLetter(
  queues: TestQueues,
  body: string,
  wallet: WalletRef,
  reason: string,
): Promise<void> {
  await queues.client.send(
    new SendMessageCommand(
      deadLetterMessage(
        queues.urls.dlq,
        {
          brokerMessageId: randomUUID(),
          body,
          groupId: wallet.id,
          receiveCount: Number(queues.env.SQS_MAX_RECEIVE_COUNT),
          correlationId: `correlation-${randomUUID()}`,
          queueName: queues.names.queue,
        },
        reason,
        undefined,
        new Date(),
      ),
    ),
  );
}

/** A client of the test queues whose every `commandName` call fails, as on a dropped connection. */
function clientFailing(queues: TestQueues, commandName: string): SQSClient {
  const client = createSqsClient(integrationConfig(queues.env));
  client.middlewareStack.add(
    (next, context) => async (args) => {
      if (context.commandName === commandName) {
        throw Object.assign(new Error('socket hang up'), { name: 'NetworkingError' });
      }
      return next(args);
    },
    { step: 'initialize', name: 'failCommand' },
  );
  return client;
}

/** The `queue message handled` lines of one message, in order. */
function handledOf(harness: ConsumerHarness, messageId: string): LogLine[] {
  return harness.logger
    .withMessage('queue message handled')
    .filter((line) => line.fields.messageId === messageId);
}

function waitForHandled(
  harness: ConsumerHarness,
  messageId: string,
  reason: string,
): Promise<LogLine> {
  return pollUntil(
    `${reason} handled`,
    async () => handledOf(harness, messageId).find((line) => line.fields.reason === reason),
    { timeoutMs: 30_000, intervalMs: 50 },
  );
}

/** Waits until the DLQ holds `visible` messages, none of them in flight. */
function waitForDeadLetters(queues: TestQueues, visible: number): Promise<true> {
  return pollUntil(
    `${visible} messages visible in the DLQ`,
    async () => {
      const counts = await queues.counts('dlq');
      return counts.visible === visible && counts.notVisible === 0 ? true : undefined;
    },
    { timeoutMs: 20_000, intervalMs: 100 },
  );
}

/** One BET of 25.00 on the wallet of 100.00, recorded once: one transaction, one debit. */
async function expectAppliedOnce(
  harness: ConsumerHarness,
  wallet: WalletRef,
  messageId: string,
): Promise<string> {
  const transactions = await transactionsOf(db, wallet.id);
  expect(transactions.map((tx) => tx.status)).toEqual(['PROCESSED']);
  const id = transactions[0]?.id ?? '';
  const entries = (await ledgerOf(db, wallet.id)).filter((entry) => entry.transactionId === id);
  expect(entries.map((entry) => [entry.direction, entry.amount])).toEqual([['DEBIT', '25.00']]);
  expect((await walletState(db, wallet.id)).balance).toBe('75.00');
  expect((await inboxRow(db, messageId))?.processedAt).not.toBeNull();
  await expectInvariant(db, harness, wallet.id);
  return id;
}

const ONE_EXHAUSTED = { moved: 1, reasons: { RETRIES_EXHAUSTED: 1 } };

describe('bun run dlq:redrive', () => {
  it('moves back a message that ran out of retries, which the consumer then applies once', async () => {
    const queues = await createTestQueues({ maxReceiveCount: 3 });
    // Every attempt gives up waiting for the wallet lock after 200 ms while the test holds it.
    const harness = createConsumerHarness(db, queues, {
      lockTimeoutMs: 200,
      statementTimeoutMs: 10_000,
    });
    const consumer = harness.consumer();
    let lock: HeldLock | undefined;
    try {
      const wallet = await newWallet(db);
      const message = wagerMessage(wallet);
      const correlationId = 'correlation-redrive-exhausted';
      lock = await holdWalletLock(observer, wallet.id);
      await queues.send(JSON.stringify(message), { groupId: wallet.id, correlationId });
      consumer.start();
      await waitForHandled(harness, message.messageId, 'RETRIES_EXHAUSTED');
      await waitUntilEmpty(queues, 'queue');
      await waitForDeadLetters(queues, 1);
      await lock.release();
      lock = undefined;

      const run = await runRedrive(queues);

      expect(run).toEqual({ code: 0, summary: ONE_EXHAUSTED, stderr: '' });
      const applied = await waitForHandled(harness, message.messageId, 'PROCESSED');
      // A new message on the queue: its first receive, under the correlation id it came with.
      expect(applied.fields.receiveCount).toBe(1);
      expect(applied.correlationId).toBe(correlationId);
      expect(handledOf(harness, message.messageId).map((line) => line.fields.reason)).toEqual([
        'LOCK_TIMEOUT',
        'LOCK_TIMEOUT',
        'RETRIES_EXHAUSTED',
        'PROCESSED',
      ]);
      await waitUntilEmpty(queues, 'queue');
      expect(await queues.counts('dlq')).toEqual({ visible: 0, notVisible: 0 });
      const events = await eventsOf(
        db,
        await expectAppliedOnce(harness, wallet, message.messageId),
      );
      expect(events.map((event) => event.eventType)).toEqual([
        'WagerTransactionProcessed',
        'WalletBalanceChanged',
      ]);
      for (const event of events) {
        expect(event.payload.correlationId).toBe(correlationId);
        expect(event.payload.causationId).toBe(message.messageId);
      }
    } finally {
      await consumer.stop();
      await lock?.release();
      await queues.delete();
    }
  });

  it('moves back a message whose effect is already recorded, which the inbox acks as a duplicate', async () => {
    const queues = await createTestQueues();
    const harness = createConsumerHarness(db, queues);
    const consumer = harness.consumer();
    try {
      const wallet = await newWallet(db);
      const message = wagerMessage(wallet);
      const body = JSON.stringify(message);
      await queues.send(body, { groupId: wallet.id });
      consumer.start();
      await waitForHandled(harness, message.messageId, 'PROCESSED');
      await waitUntilEmpty(queues, 'queue');
      const [applied] = await transactionsOf(db, wallet.id);
      const eventsBefore = await eventsOf(db, applied?.id ?? '');
      // The copy left when an attempt committed but its answer was lost and every later attempt
      // failed: the effect is recorded and the message is in the DLQ.
      await sendDeadLetter(queues, body, wallet, 'RETRIES_EXHAUSTED');

      const run = await runRedrive(queues);

      expect(run).toEqual({ code: 0, summary: ONE_EXHAUSTED, stderr: '' });
      await waitForHandled(harness, message.messageId, 'DUPLICATE_DELIVERY');
      await waitUntilEmpty(queues, 'queue');
      expect(harness.counter('duplicate_deliveries_total')).toBe(1);
      expect(await expectAppliedOnce(harness, wallet, message.messageId)).toBe(applied?.id ?? '');
      expect(await eventsOf(db, applied?.id ?? '')).toEqual(eventsBefore);
      expect(await queues.counts('dlq')).toEqual({ visible: 0, notVisible: 0 });
    } finally {
      await consumer.stop();
      await queues.delete();
    }
  });

  it('moves a message that waits behind invalid ones of its group; those come back to the DLQ', async () => {
    const queues = await createTestQueues();
    const harness = createConsumerHarness(db, queues);
    const consumer = harness.consumer();
    try {
      const wallet = await newWallet(db);
      for (let index = 0; index < 10; index += 1) {
        const invalid = wagerMessage(wallet, { type: 'WagerTransactionVoided' });
        await sendDeadLetter(queues, JSON.stringify(invalid), wallet, 'INVALID_MESSAGE');
      }
      const message = wagerMessage(wallet);
      await sendDeadLetter(queues, JSON.stringify(message), wallet, 'RETRIES_EXHAUSTED');
      consumer.start();

      const run = await runRedrive(queues, '--limit', '20');

      expect(run.code).toBe(0);
      expect(run.summary).toEqual({
        moved: 11,
        reasons: { INVALID_MESSAGE: 10, RETRIES_EXHAUSTED: 1 },
      });
      await waitForHandled(harness, message.messageId, 'PROCESSED');
      await pollUntil('the invalid messages dead-lettered again', async () =>
        harness.counter('queue_messages_dead_lettered_total', { reason: 'INVALID_MESSAGE' }) === 10
          ? true
          : undefined,
      );
      await waitUntilEmpty(queues, 'queue');
      await waitForDeadLetters(queues, 10);
      await expectAppliedOnce(harness, wallet, message.messageId);
    } finally {
      await consumer.stop();
      await queues.delete();
    }
  });

  it('ends after one move of a permanent failure that the running consumer sends back', async () => {
    const queues = await createTestQueues();
    const harness = createConsumerHarness(db, queues);
    const consumer = harness.consumer();
    const deadLettered = () =>
      harness.counter('queue_messages_dead_lettered_total', { reason: 'INVALID_MESSAGE' });
    try {
      const wallet = await newWallet(db);
      const invalid = wagerMessage(wallet, { type: 'WagerTransactionVoided' });
      await queues.send(JSON.stringify(invalid), { groupId: wallet.id });
      consumer.start();
      await pollUntil('the invalid message dead-lettered', async () =>
        deadLettered() === 1 ? true : undefined,
      );
      await waitForDeadLetters(queues, 1);

      const run = await runRedrive(queues);

      // The DLQ held one message when the run started: one move, however fast it comes back.
      expect(run).toEqual({
        code: 0,
        summary: { moved: 1, reasons: { INVALID_MESSAGE: 1 } },
        stderr: '',
      });
      await pollUntil('the invalid message dead-lettered again', async () =>
        deadLettered() === 2 ? true : undefined,
      );
      await waitUntilEmpty(queues, 'queue');
      await waitForDeadLetters(queues, 1);
      expect(await transactionsOf(db, wallet.id)).toEqual([]);
    } finally {
      await consumer.stop();
      await queues.delete();
    }
  });

  it('deletes only after the send, and a run that stopped between the two leaves one effect', async () => {
    // A short visibility: what a failed run received comes back within seconds.
    const queues = await createTestQueues({ visibilityTimeoutSeconds: 2 });
    const harness = createConsumerHarness(db, queues);
    const consumer = harness.consumer();
    const failedSend = clientFailing(queues, 'SendMessageCommand');
    const failedDelete = clientFailing(queues, 'DeleteMessageCommand');
    /** A run in this process over `client`: its summary and the error line it would print. */
    const runOver = async (client: SQSClient) => {
      const summary: RedriveSummary = { moved: 0, reasons: {} };
      const target = { client, queueUrl: queues.urls.queue, deadLetterQueueUrl: queues.urls.dlq };
      const error = await redrive(target, 10, summary).then(
        () => undefined,
        (failure: unknown) => failure,
      );
      const line = failureOf(error).line;
      recordLogLine('dlq-redrive', line);
      return { summary, error: JSON.parse(line) };
    };
    const failure = { level: 'error', msg: 'dlq redrive failed', errorName: 'NetworkingError' };
    try {
      const wallet = await newWallet(db);
      const message = wagerMessage(wallet);
      await sendDeadLetter(queues, JSON.stringify(message), wallet, 'RETRIES_EXHAUSTED');
      consumer.start();

      // The send fails: nothing reaches the queue and the message stays in the DLQ.
      expect(await runOver(failedSend)).toEqual({
        summary: { moved: 0, reasons: {} },
        error: failure,
      });
      await waitForDeadLetters(queues, 1);
      expect(await queues.counts('queue')).toEqual({ visible: 0, notVisible: 0 });

      // The send goes and the delete fails: the message is in both queues, and the run says so.
      expect(await runOver(failedDelete)).toEqual({
        summary: { moved: 0, reasons: {}, sentNotDeleted: 1 },
        error: {
          level: 'error',
          msg: 'dlq redrive failed',
          errorName: 'DeadLetterNotDeleted',
          reason:
            'sent back to the wager queue but not deleted from the DLQ; running again is safe: the message has one effect',
          causeName: 'NetworkingError',
        },
      });
      await waitForHandled(harness, message.messageId, 'PROCESSED');
      await waitForDeadLetters(queues, 1);

      const run = await runRedrive(queues);

      expect(run).toEqual({ code: 0, summary: ONE_EXHAUSTED, stderr: '' });
      await waitForHandled(harness, message.messageId, 'DUPLICATE_DELIVERY');
      await waitUntilEmpty(queues, 'queue');
      expect(handledOf(harness, message.messageId).map((line) => line.fields.reason)).toEqual([
        'PROCESSED',
        'DUPLICATE_DELIVERY',
      ]);
      expect(harness.counter('duplicate_deliveries_total')).toBe(1);
      await expectAppliedOnce(harness, wallet, message.messageId);
      expect(await queues.counts('dlq')).toEqual({ visible: 0, notVisible: 0 });
    } finally {
      failedSend.destroy();
      failedDelete.destroy();
      await consumer.stop();
      await queues.delete();
    }
  });

  it('prints only the error line, with exit code 2, for an argument it refuses before starting', async () => {
    const queues = await createTestQueues();
    try {
      const wallet = await newWallet(db);
      await sendDeadLetter(
        queues,
        JSON.stringify(wagerMessage(wallet)),
        wallet,
        'RETRIES_EXHAUSTED',
      );
      const child = Bun.spawn(
        [process.execPath, 'run', '--silent', 'dlq:redrive', '--', '--limit', 'abc'],
        {
          cwd: ROOT,
          env: { ...process.env, ...integrationEnv(queues.env) },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      for (const line of `${stdout}\n${stderr}`.split('\n')) {
        recordLogLine('dlq-redrive', line);
      }

      expect({ code, stdout }).toEqual({ code: 2, stdout: '' });
      expect(
        stderr
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line)),
      ).toEqual([
        {
          level: 'error',
          msg: 'dlq redrive failed',
          errorName: 'UsageError',
          reason: 'the only option is --limit <n>, with n a positive integer',
        },
      ]);
      // Nothing was received: the dead letter is still there, visible.
      expect(await queues.counts('dlq')).toEqual({ visible: 1, notVisible: 0 });
    } finally {
      await queues.delete();
    }
  });

  it('moves no more than --limit, in the order of the DLQ, and holds none of the rest back', async () => {
    const queues = await createTestQueues();
    try {
      const wallet = await newWallet(db);
      const bodies = [wagerMessage(wallet), wagerMessage(wallet), wagerMessage(wallet)].map(
        (message) => JSON.stringify(message),
      );
      for (const body of bodies) {
        await sendDeadLetter(queues, body, wallet, 'RETRIES_EXHAUSTED');
      }

      const run = await runRedrive(queues, '--limit', '2');

      expect(run).toEqual({
        code: 0,
        summary: { moved: 2, reasons: { RETRIES_EXHAUSTED: 2 } },
        stderr: '',
      });
      expect(await queues.counts('dlq')).toEqual({ visible: 1, notVisible: 0 });
      const moved = await receiveAll(queues, 'queue', 2);
      expect(moved.map((message) => message.Body)).toEqual(bodies.slice(0, 2));
      const [left] = await receiveAll(queues, 'dlq', 1);
      expect(left?.Body).toBe(bodies[2]);
    } finally {
      await queues.delete();
    }
  });
});
