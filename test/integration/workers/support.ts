import type { AppConfig } from '../../../src/config/env.schema.ts';
import type { WorkersOptions } from '../../../src/workers/workers.options.ts';
import { ApiClient, type ApiContext } from '../api/support.ts';
import { LogCapture, type LogRecord, startApp, workersOptions } from '../support/app-factory.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { integrationConfig } from '../support/env.ts';
import { markGeneratedAmounts, markGeneratedTexts } from '../support/fixtures.ts';
import { pollUntil } from '../support/poll.ts';
import { createTestQueues, type TestQueues, type TestQueuesOptions } from '../support/queues.ts';
import {
  type WagerMessage,
  type WagerMessageOverrides,
  wagerMessage,
} from '../support/wager-messages.ts';

// The whole application, workers included, over a database and three queues of the test file.
// Several applications may run over the same world, one after another, as restarts of a service.

/** Every worker on, with short polls and pauses so a test does not wait for the defaults. */
export const ALL_WORKERS: WorkersOptions = workersOptions({
  consumer: { enabled: true, waitTimeSeconds: 1 },
  outboxPublisher: { enabled: true, idleDelayMs: 50 },
  pendingReferences: { enabled: true, idleDelayMs: 100 },
  maxFailureDelayMs: 1_000,
});

export interface World {
  readonly db: TestDatabase;
  readonly queues: TestQueues;
  /** integrationConfig pointing at the world's database and queues. */
  readonly config: AppConfig;
  /** Player ids and keys used by the file: no log line of any application may contain them. */
  readonly secretTexts: Set<string>;
  /** Amounts and balances used by the file. */
  readonly secretAmounts: Set<string>;
  /** Drops the database and deletes the queues; every application must be closed first. */
  close(): Promise<void>;
}

export async function createWorld(queueOptions: TestQueuesOptions = {}): Promise<World> {
  const db = await createTestDatabase();
  let queues: TestQueues;
  try {
    queues = await createTestQueues(queueOptions);
  } catch (error) {
    await db.drop();
    throw error;
  }
  return {
    db,
    queues,
    config: integrationConfig({ DATABASE_NAME: db.name, ...queues.env }),
    secretTexts: new Set(),
    secretAmounts: new Set(),
    close: async () => {
      try {
        await db.drop();
      } finally {
        await queues.delete();
      }
    },
  };
}

/**
 * One application over the world, with every line it logs captured, as the ApiContext the API
 * helpers take. Its close() closes only the application.
 */
export async function startWorkersApp(
  world: World,
  workers: WorkersOptions = ALL_WORKERS,
): Promise<ApiContext> {
  const logs = new LogCapture();
  const app = await startApp(world.config, { logs, workers });
  return {
    db: world.db,
    app,
    api: new ApiClient(app.baseUrl),
    logs,
    secretTexts: world.secretTexts,
    secretAmounts: world.secretAmounts,
    close: () => app.close(),
  };
}

export interface SentMessage {
  readonly message: WagerMessage;
  readonly brokerMessageId: string;
}

/**
 * Sends a wager message for `wallet` to the world's wager queue, grouped by the wallet as a
 * provider would, and records its key and amount as texts no log line may contain.
 */
export async function sendWager(
  world: World,
  wallet: { readonly id: string; readonly playerId: string },
  overrides: WagerMessageOverrides = {},
  options: { readonly correlationId?: string; readonly deduplicationId?: string } = {},
): Promise<SentMessage> {
  const message = wagerMessage(wallet, overrides);
  world.secretTexts.add(message.data.idempotencyKey);
  world.secretTexts.add(wallet.playerId);
  world.secretAmounts.add(message.data.money.amount);
  markGeneratedTexts(message.data.idempotencyKey, wallet.playerId);
  markGeneratedAmounts(message.data.money.amount);
  const brokerMessageId = await world.queues.send(JSON.stringify(message), {
    groupId: wallet.id,
    ...options,
  });
  return { message, brokerMessageId };
}

/** Polls the lookup endpoint until the transaction of `message` exists with `status`. */
export function waitForStatus(
  ctx: ApiContext,
  message: WagerMessage,
  status: string,
  timeoutMs = 20_000,
): Promise<Record<string, unknown>> {
  const { providerId, externalTransactionId } = message.data;
  return pollUntil(
    `transaction ${externalTransactionId} ${status}`,
    async () => {
      const response = await ctx.api.get(
        `/providers/${providerId}/wagering/transactions/${externalTransactionId}`,
      );
      return response.status === 200 && response.body.status === status ? response.body : undefined;
    },
    { timeoutMs, intervalMs: 50 },
  );
}

/** Polls until every outbox row has published_at. */
export function waitUntilOutboxPublished(db: TestDatabase, timeoutMs = 20_000): Promise<number> {
  return pollUntil(
    'every outbox row published',
    async () => {
      const [row] = await db.sql<{ total: number; pending: number }>(
        `SELECT count(*)::integer AS total,
                count(*) FILTER (WHERE published_at IS NULL)::integer AS pending
           FROM outbox_messages`,
      );
      return row !== undefined && row.total > 0 && row.pending === 0 ? row.total : undefined;
    },
    { timeoutMs, intervalMs: 50 },
  );
}

/** The ids of the outbox rows of one wallet, in the order the publisher claims them. */
export async function outboxIdsOfWallet(db: TestDatabase, walletId: string): Promise<string[]> {
  const rows = await db.sql<{ id: string }>(
    `SELECT id FROM outbox_messages
      WHERE payload -> 'data' ->> 'walletId' = ?
      ORDER BY occurred_at, id`,
    [walletId],
  );
  return rows.map((row) => row.id);
}

/** Provider transactions by external id: how many rows each one has, and their statuses. */
export async function rowsByExternalId(
  db: TestDatabase,
  externalIds: readonly string[],
): Promise<Record<string, string[]>> {
  const rows = await db.sql<{ external_transaction_id: string; status: string }>(
    `SELECT external_transaction_id, status FROM wager_transactions
      WHERE external_transaction_id IN (${externalIds.map(() => '?').join(', ')})
      ORDER BY created_at, id`,
    [...externalIds],
  );
  const byId: Record<string, string[]> = Object.fromEntries(externalIds.map((id) => [id, []]));
  for (const row of rows) {
    byId[row.external_transaction_id]?.push(row.status);
  }
  return byId;
}

/** The captured lines with `msg`, whose fields include `fields`. */
export function linesWith(
  ctx: ApiContext,
  message: string,
  fields: Readonly<Record<string, unknown>> = {},
): LogRecord[] {
  return ctx.logs
    .withMessage(message)
    .filter((record) => Object.entries(fields).every(([key, value]) => record[key] === value));
}
