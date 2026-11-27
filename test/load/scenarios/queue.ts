import { SendMessageBatchCommand } from '@aws-sdk/client-sqs';
import { Money } from '../../../src/shared/money.ts';
import { WAGER_TRANSACTIONS_CONSUMER } from '../../../src/wagering/messaging/wager-transaction-message.handler.ts';
import type { TestDatabase } from '../../integration/support/database.ts';
import { pollUntil } from '../../integration/support/poll.ts';
import type { QueueCounts, TestQueues } from '../../integration/support/queues.ts';
import { wagerMessageBody } from '../../integration/support/wager-messages.ts';
import { type MetricsScrape, sampleOutboxGauges, scrapeAll } from '../support/metrics.ts';
import {
  assertInstancesRunning,
  CURRENCY,
  commitsPerSecond,
  externalTransactionIdOf,
  finishRepetition,
  GAUGE_INTERVAL_MS,
  idempotencyKeyOf,
  type LoadWallet,
  metricsNotRead,
  openWallets,
  QUIET_TIMEOUT_MS,
  readDatabaseStats,
  type WindowMetrics,
  type WindowMetricsReading,
  windowMetricsOf,
} from '../support/repetition.ts';
import type { CheckResult } from '../support/report.ts';
import { summarize } from '../support/stats.ts';
import {
  balancesMatchClient,
  mapLimit,
  noTransactionNotSent,
  type StoredTransaction,
  someIds,
  storedBalances,
  storedTransactionsOf,
} from '../support/verify.ts';
import type { Scenario, ScenarioContext } from './scenario.ts';

// Input through the wager queue: every message of a repetition is sent at once, one in ten twice,
// and the repetition is measured from the first send to the last message applied. There is no
// warm-up and no window: the queue is filled once and emptied.

const WALLETS = 50;
const INITIAL_BALANCE = '100000.00';
const BET_AMOUNT = '1.00';
const ROUND_ID = 'round-queue';
const GAME_ID = 'game-load';
/** One message in this many is sent a second time. */
const DUPLICATE_EVERY = 10;
/** Entries of one SendMessageBatch: the broker's limit. */
export const BATCH_SIZE = 10;
const BATCHES_IN_FLIGHT = 8;
const APPLIED_INTERVAL_MS = 100;

/** One message of a repetition. */
export interface PlannedMessage {
  readonly messageId: string;
  readonly walletId: string;
  /** The idempotency key it carries. */
  readonly key: string;
  readonly body: string;
  /** Sent a second time right after the first, with the same body. */
  readonly duplicated: boolean;
}

/** Whether the index-th message is sent twice: the last of every DUPLICATE_EVERY. */
export function isDuplicated(index: number): boolean {
  return index % DUPLICATE_EVERY === DUPLICATE_EVERY - 1;
}

/** The provider transaction id of the index-th message; there is no client, so the worker is 0. */
function externalIdOf(instances: number, repetition: number, index: number): string {
  return externalTransactionIdOf({
    scenario: 'queue',
    instances,
    concurrency: 0,
    repetition,
    worker: 0,
    iteration: index,
  });
}

/** msg-<provider transaction id> of the index-th message. */
export function messageIdOf(instances: number, repetition: number, index: number): string {
  return `msg-${externalIdOf(instances, repetition, index)}`;
}

/** What every message id of a repetition starts with, and no other repetition's does. */
export function messageIdPrefix(instances: number, repetition: number): string {
  const first = messageIdOf(instances, repetition, 0);
  return first.slice(0, first.lastIndexOf('-') + 1);
}

/** `count` BETs of 1.00 spread over the wallets in turn, each with its own key and message id. */
export function planMessages(
  providerId: string,
  wallets: readonly LoadWallet[],
  count: number,
  instances: number,
  repetition: number,
): PlannedMessage[] {
  return Array.from({ length: count }, (_, index) => {
    const wallet = wallets[index % wallets.length];
    if (wallet === undefined) {
      throw new Error('no wallet to send a message to');
    }
    const externalTransactionId = externalIdOf(instances, repetition, index);
    const messageId = `msg-${externalTransactionId}`;
    const key = idempotencyKeyOf(providerId, externalTransactionId);
    const body = wagerMessageBody(wallet, {
      messageId,
      data: {
        providerId,
        externalTransactionId,
        idempotencyKey: key,
        roundId: ROUND_ID,
        gameId: GAME_ID,
        kind: 'BET',
        money: { amount: BET_AMOUNT, currency: CURRENCY },
      },
    });
    return { messageId, walletId: wallet.id, key, body, duplicated: isDuplicated(index) };
  });
}

/** One entry of a SendMessageBatch. */
export interface SendEntry {
  readonly messageId: string;
  readonly groupId: string;
  readonly deduplicationId: string;
  readonly body: string;
}

/**
 * The sends in order, each duplicate right after its original with another deduplication id, so
 * the broker delivers both. Packed into batches of at most BATCH_SIZE without splitting a message
 * from its duplicate: the two go in one call, in that order.
 */
export function batchesOf(messages: readonly PlannedMessage[]): SendEntry[][] {
  const batches: SendEntry[][] = [];
  let batch: SendEntry[] = [];
  for (const { messageId, walletId, body, duplicated } of messages) {
    const sends: SendEntry[] = [{ messageId, groupId: walletId, deduplicationId: messageId, body }];
    if (duplicated) {
      sends.push({ messageId, groupId: walletId, deduplicationId: `${messageId}-again`, body });
    }
    if (batch.length + sends.length > BATCH_SIZE) {
      batches.push(batch);
      batch = [];
    }
    batch.push(...sends);
  }
  if (batch.length > 0) {
    batches.push(batch);
  }
  return batches;
}

/** Sends the batches, BATCHES_IN_FLIGHT at a time; resolves with the Date.now() of each send. */
async function sendBatches(queues: TestQueues, batches: readonly SendEntry[][]): Promise<number[]> {
  return mapLimit(batches, BATCHES_IN_FLIGHT, async (batch) => {
    const sentAt = Date.now();
    const { Failed } = await queues.client.send(
      new SendMessageBatchCommand({
        QueueUrl: queues.urls.queue,
        Entries: batch.map((entry, index) => ({
          Id: String(index),
          MessageBody: entry.body,
          MessageGroupId: entry.groupId,
          MessageDeduplicationId: entry.deduplicationId,
        })),
      }),
    );
    if (Failed !== undefined && Failed.length > 0) {
      throw new Error(
        `the broker refused ${Failed.length} of the ${batch.length} sends of a batch`,
      );
    }
    return sentAt;
  });
}

/** An inbox row of the wager consumer; processedEpochMs is null until the message is applied. */
export interface InboxRow {
  readonly messageId: string;
  readonly processedEpochMs: number | null;
}

async function inboxRowsOf(db: TestDatabase, prefix: string): Promise<InboxRow[]> {
  return db.sql<InboxRow>(
    `SELECT message_id AS "messageId",
            (EXTRACT(EPOCH FROM processed_at) * 1000)::float8 AS "processedEpochMs"
       FROM inbox_messages
      WHERE consumer_name = ? AND starts_with(message_id, ?)`,
    [WAGER_TRANSACTIONS_CONSUMER, prefix],
  );
}

async function processedCount(db: TestDatabase, prefix: string): Promise<number> {
  const [row] = await db.sql<{ processed: number }>(
    `SELECT count(*)::integer AS processed
       FROM inbox_messages
      WHERE consumer_name = ? AND starts_with(message_id, ?) AND processed_at IS NOT NULL`,
    [WAGER_TRANSACTIONS_CONSUMER, prefix],
  );
  return row?.processed ?? 0;
}

/**
 * Polls until `expected` messages of the prefix are processed in the inbox, or the wager queue is
 * empty (nothing more will be applied). Resolves false only when neither happened in time.
 */
async function waitForApplied(
  db: TestDatabase,
  queues: TestQueues,
  prefix: string,
  expected: number,
): Promise<boolean> {
  const deadline = Date.now() + QUIET_TIMEOUT_MS;
  try {
    await pollUntil(
      'every message of the repetition applied, or the wager queue empty',
      async () => {
        if ((await processedCount(db, prefix)) >= expected) {
          return true;
        }
        const { visible, notVisible } = await queues.counts('queue');
        return visible === 0 && notVisible === 0 ? true : undefined;
      },
      { timeoutMs: QUIET_TIMEOUT_MS, intervalMs: APPLIED_INTERVAL_MS },
    );
    return true;
  } catch (error) {
    if (Date.now() < deadline) {
      throw error;
    }
    return false;
  }
}

/** Milliseconds from each applied message's batch send to its inbox processed_at. */
export function timeToApplyMs(
  rows: readonly InboxRow[],
  sentAt: ReadonlyMap<string, number>,
): Float64Array {
  const values: number[] = [];
  for (const { messageId, processedEpochMs } of rows) {
    const sent = sentAt.get(messageId);
    if (processedEpochMs !== null && sent !== undefined) {
      values.push(processedEpochMs - sent);
    }
  }
  return Float64Array.from(values);
}

/** The messages whose transaction is stored under their key as PROCESSED. */
function processedMessages(
  messages: readonly PlannedMessage[],
  stored: readonly StoredTransaction[],
): PlannedMessage[] {
  const statusByKey = new Map(
    stored.map((transaction) => [transaction.idempotencyKey, transaction.status]),
  );
  return messages.filter((message) => statusByKey.get(message.key) === 'PROCESSED');
}

/**
 * The balance each wallet must end with: its initial balance minus 1.00 for every message sent to
 * it whose transaction is PROCESSED. A debit applied twice breaks it even when the ledger agrees
 * with itself.
 */
export function expectedBalances(
  wallets: readonly LoadWallet[],
  messages: readonly PlannedMessage[],
  stored: readonly StoredTransaction[],
): Map<string, string> {
  const balances = new Map(
    wallets.map((wallet) => [
      wallet.id,
      Money.from({ amount: wallet.initialBalance, currency: CURRENCY }),
    ]),
  );
  const bet = Money.from({ amount: BET_AMOUNT, currency: CURRENCY });
  for (const { walletId } of processedMessages(messages, stored)) {
    const balance = balances.get(walletId);
    if (balance !== undefined) {
      balances.set(walletId, balance.subtract(bet));
    }
  }
  return new Map([...balances].map(([walletId, balance]) => [walletId, balance.toJSON().amount]));
}

/** Every message has its inbox row processed and its transaction stored, once, as PROCESSED. */
export function messagesAppliedOnce(
  messages: readonly PlannedMessage[],
  rows: readonly InboxRow[],
  stored: readonly StoredTransaction[],
): CheckResult {
  const processedIds = new Set(
    rows.filter((row) => row.processedEpochMs !== null).map((row) => row.messageId),
  );
  const storedKeys = new Map<string, number>();
  for (const transaction of stored) {
    storedKeys.set(
      transaction.idempotencyKey,
      (storedKeys.get(transaction.idempotencyKey) ?? 0) + 1,
    );
  }
  const processed = new Set(
    processedMessages(messages, stored).map((message) => message.messageId),
  );
  const notInInbox = messages.filter((message) => !processedIds.has(message.messageId));
  const notOnce = messages.filter((message) => storedKeys.get(message.key) !== 1);
  const notProcessed = messages.filter((message) => !processed.has(message.messageId));
  const failing = [...new Set([...notInInbox, ...notOnce, ...notProcessed])];
  return {
    name: 'every message applied once',
    passed: messages.length > 0 && failing.length === 0,
    detail: `${messages.length} messages: ${notInInbox.length} not processed in the inbox, ${notOnce.length} without exactly one transaction, ${notProcessed.length} not PROCESSED${someIds(failing.map((message) => message.messageId))}`,
  };
}

/**
 * The dead-letter queue holds no more messages than before the repetition, and
 * queue_messages_dead_lettered_total did not grow (when it was read).
 */
export function nothingDeadLettered(
  before: QueueCounts,
  after: QueueCounts,
  counted: number,
): CheckResult {
  const total = (counts: QueueCounts): number => counts.visible + counts.notVisible;
  const added = total(after) - total(before);
  return {
    name: 'no message dead-lettered',
    passed: added === 0 && (Number.isNaN(counted) || counted === 0),
    detail: `${added} more in the dead-letter queue than before the repetition, ${total(after)} in it; queue_messages_dead_lettered_total ${Number.isNaN(counted) ? 'not read' : `grew by ${counted}`}`,
  };
}

/** duplicate_deliveries_total, summed across instances, grew by the duplicates sent. */
export function duplicatesCounted(sent: number, counted: number): CheckResult {
  return {
    name: 'duplicate deliveries counted',
    passed: counted === sent,
    detail: Number.isNaN(counted)
      ? `${sent} duplicates sent; duplicate_deliveries_total not read`
      : `${sent} duplicates sent, ${counted} counted by duplicate_deliveries_total`,
  };
}

const scrapeFailed = (error: unknown): WindowMetrics =>
  metricsNotRead(`a scrape failed: ${error instanceof Error ? error.message : String(error)}`);

/**
 * The /metrics of a repetition: every instance scraped before the first send, then again when
 * finishRepetition takes the result once the system is quiet, so late duplicate deliveries count;
 * the outbox gauges are read in between. The opening scrape is awaited: a scrape renders its
 * counters only after reading its gauge sources, and a duplicate the instances counted before
 * then would be missing from the difference.
 */
async function openMetrics(
  context: ScenarioContext,
): Promise<WindowMetricsReading & { stop(): Promise<void> }> {
  const { instances } = context;
  const first = instances[0];
  if (first === undefined) {
    throw new Error('no instance to read metrics from');
  }
  let before: MetricsScrape;
  try {
    before = await scrapeAll(instances);
  } catch (error) {
    const failed = scrapeFailed(error);
    return { result: async () => failed, stop: async () => {} };
  }
  const gauges = sampleOutboxGauges(first, { startDelayMs: 0, intervalMs: GAUGE_INTERVAL_MS });
  return {
    async result() {
      try {
        const after = await scrapeAll(instances);
        return windowMetricsOf(before, after, await gauges.stop());
      } catch (error) {
        await gauges.stop();
        return scrapeFailed(error);
      }
    },
    /** Ends the gauge readings when the repetition stops before taking the result. */
    async stop() {
      await gauges.stop();
    },
  };
}

type CpuUsage = ReturnType<typeof process.cpuUsage>;

const cpuPercent = (from: CpuUsage, to: CpuUsage, wallMs: number): number => {
  const micros = to.user - from.user + (to.system - from.system);
  return wallMs > 0 ? (micros / (wallMs * 1000)) * 100 : 0;
};

export const queue: Scenario = {
  name: 'queue',

  planConcurrency() {
    return undefined;
  },

  async runRepetition(context, _concurrency, repetition) {
    const { db, queues } = context;
    assertInstancesRunning(context);
    const instances = context.instances.length;
    const wallets = await openWallets(context, WALLETS, INITIAL_BALANCE);
    const walletIds = wallets.map((wallet) => wallet.id);
    const messages = planMessages(
      context.providerId,
      wallets,
      context.options.messages,
      instances,
      repetition,
    );
    const duplicatesSent = messages.filter((message) => message.duplicated).length;
    const batches = batchesOf(messages);
    const prefix = messageIdPrefix(instances, repetition);

    const deadLetteredBefore = await queues.counts('dlq');
    const statsBefore = await readDatabaseStats(db);
    const metrics = await openMetrics(context);
    try {
      const cpuBefore = process.cpuUsage();
      const firstSendEpochMs = Date.now();
      const sentAt = await sendBatches(queues, batches);
      const sendEndEpochMs = Date.now();

      const inTime = await waitForApplied(db, queues, prefix, messages.length);
      const statsAfter = await readDatabaseStats(db);
      const cpuAfter = process.cpuUsage();
      const waitEndEpochMs = Date.now();

      const sentAtByMessage = new Map<string, number>();
      batches.forEach((batch, index) => {
        for (const entry of batch) {
          sentAtByMessage.set(entry.messageId, sentAt[index] ?? firstSendEpochMs);
        }
      });
      const rows = await inboxRowsOf(db, prefix);
      const processedTimes = rows.flatMap((row) =>
        row.processedEpochMs === null ? [] : [row.processedEpochMs],
      );
      const lastAppliedEpochMs =
        processedTimes.length === 0
          ? waitEndEpochMs
          : processedTimes.reduce((latest, at) => Math.max(latest, at));
      const windowMs = lastAppliedEpochMs - firstSendEpochMs;
      const processed = processedMessages(messages, await storedTransactionsOf(db, walletIds));

      const verify = async (read: WindowMetrics): Promise<CheckResult[]> => {
        const [finalRows, stored, balances, deadLetteredAfter] = await Promise.all([
          inboxRowsOf(db, prefix),
          storedTransactionsOf(db, walletIds),
          storedBalances(db, walletIds),
          queues.counts('dlq'),
        ]);
        return [
          messagesAppliedOnce(messages, finalRows, stored),
          noTransactionNotSent(new Set(messages.map((message) => message.key)), stored),
          balancesMatchClient(expectedBalances(wallets, messages, stored), balances),
          nothingDeadLettered(deadLetteredBefore, deadLetteredAfter, read.queue.deadLettered),
          duplicatesCounted(duplicatesSent, read.queue.duplicateDeliveries),
        ];
      };

      return await finishRepetition({
        context,
        statsBefore,
        interval: {
          startEpochMs: firstSendEpochMs,
          // processed_at has millisecond precision and the events of a transaction occur at that
          // same instant: one more millisecond takes in those of the last message applied.
          endEpochMs: lastAppliedEpochMs + 1,
        },
        measurement: {
          repetition,
          windowMs,
          throughputPerSecond: windowMs > 0 ? processedTimes.length / (windowMs / 1000) : 0,
          // No HTTP request is measured: the time to apply of each message is in queue.timeToApply.
          latency: summarize(new Float64Array(0)),
          byStatus: {},
          byCode: {},
          errorRate:
            messages.length === 0 ? 0 : (messages.length - processed.length) / messages.length,
          inFlightAtEnd: 0,
          generatorCpuPercent: cpuPercent(cpuBefore, cpuAfter, waitEndEpochMs - firstSendEpochMs),
          sqlCommitsPerSecond: commitsPerSecond(statsBefore, statsAfter),
          // The counters of /metrics (duplicate deliveries, dead letters, retries, handling time)
          // are set by finishRepetition from the reading.
          queue: {
            sent: messages.length,
            duplicatesSent,
            sendMs: sendEndEpochMs - firstSendEpochMs,
            // From the last send to the last message applied.
            drainMs: Math.max(0, lastAppliedEpochMs - sendEndEpochMs),
            timeToApply: summarize(timeToApplyMs(rows, sentAtByMessage)),
          },
        },
        loadChecks: [
          {
            name: 'messages sent and applied',
            passed: processedTimes.length === messages.length && messages.length > 0,
            detail: `${messages.length} messages and ${duplicatesSent} duplicates sent in ${batches.length} batches, ${processedTimes.length} applied${inTime ? '' : `; not all applied after ${QUIET_TIMEOUT_MS} ms`}`,
          },
        ],
        walletIds,
        metrics,
        verify,
      });
    } finally {
      await metrics.stop();
    }
  },
};
