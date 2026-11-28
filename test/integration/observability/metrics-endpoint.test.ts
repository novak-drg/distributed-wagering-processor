import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { SendMessageCommand } from '@aws-sdk/client-sqs';
import { UnauthenticatedError } from '../../../src/http/auth/auth-errors.ts';
import type { Authenticator } from '../../../src/http/auth/authenticator.ts';
import type { Principal } from '../../../src/http/auth/principal.ts';
import { GAUGES } from '../../../src/observability/metrics/gauges.ts';
import { COUNTERS, HISTOGRAMS } from '../../../src/platform/metric-catalog.ts';
import {
  ApiClient,
  type ApiContext,
  type ApiResponse,
  bet,
  expectNoSensitiveLogs,
  holdWalletLocks,
  money,
  openWalletViaApi,
  submit,
} from '../api/support.ts';
import { LogCapture, type RunningApp, startApp, workersOptions } from '../support/app-factory.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { integrationConfig } from '../support/env.ts';
import { newId } from '../support/fixtures.ts';
import { markSensitiveAmount, markSensitiveText } from '../support/log-hygiene.ts';
import { pollUntil } from '../support/poll.ts';
import { type ParsedFamily, parsePrometheusText, sampleValue } from '../support/prometheus-text.ts';
import { createTestQueues, type TestQueues } from '../support/queues.ts';
import { expectEveryWalletIntact } from '../wagering-application/support.ts';
import {
  createWorld,
  sendWager,
  startWorkersApp,
  type World,
  waitForStatus,
} from '../workers/support.ts';

// GET /metrics of the real application, workers off, over a database and queues of this file:
// the format and headers, the counters and histogram counts each request moves, a lock conflict
// seen as a wait, and the gauges against what SQL and the queues hold.

setDefaultTimeout(60_000);

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-/i;

interface Scrape {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly families: ParsedFamily[];
}

async function scrape(baseUrl: string, headers: Record<string, string> = {}): Promise<Scrape> {
  const response = await fetch(`${baseUrl}/metrics`, { headers });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    text,
    families: parsePrometheusText(text),
  };
}

/** `name{a="1",b="2"}`, labels sorted by name. */
function seriesName(name: string, labels: Readonly<Record<string, string>>): string {
  const pairs = Object.entries(labels)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([label, value]) => `${label}="${value}"`);
  return pairs.length === 0 ? name : `${name}{${pairs.join(',')}}`;
}

/** Every counter series and every histogram _count series of a scrape, by series name. */
function counts(families: readonly ParsedFamily[]): Map<string, number> {
  const values = new Map<string, number>();
  for (const family of families) {
    for (const sample of family.samples) {
      if (family.type === 'counter' || sample.name === `${family.name}_count`) {
        values.set(seriesName(sample.name, sample.labels), sample.value);
      }
    }
  }
  return values;
}

/** The series whose value differs between two scrapes, with the difference; absent counts as 0. */
function changes(before: Scrape, after: Scrape): Record<string, number> {
  const from = counts(before.families);
  const to = counts(after.families);
  const differences: Record<string, number> = {};
  for (const name of new Set([...from.keys(), ...to.keys()])) {
    const difference = (to.get(name) ?? 0) - (from.get(name) ?? 0);
    if (difference !== 0) {
      differences[name] = difference;
    }
  }
  return differences;
}

/**
 * Whether a lock was waited for depends on how fast the machine answers, so the requests that
 * meet no one holding the wallet leave wallet_lock_waits_total out of what they compare.
 */
function withoutLockWaits(difference: Record<string, number>): Record<string, number> {
  const { wallet_lock_waits_total: _lockWaits, ...rest } = difference;
  return rest;
}

/** Refuses every request, as an identity provider would without valid credentials. */
class RefusingAuthenticator implements Authenticator {
  async authenticate(): Promise<Principal> {
    throw new UnauthenticatedError();
  }
}

let db: TestDatabase;
let queues: TestQueues;
let ctx: ApiContext;

beforeAll(async () => {
  db = await createTestDatabase();
  try {
    queues = await createTestQueues();
  } catch (error) {
    await db.drop();
    throw error;
  }
  const logs = new LogCapture();
  let app: RunningApp;
  try {
    app = await startApp(integrationConfig({ DATABASE_NAME: db.name, ...queues.env }), { logs });
  } catch (error) {
    try {
      await db.drop();
    } finally {
      await queues.delete();
    }
    throw error;
  }
  ctx = {
    db,
    app,
    api: new ApiClient(app.baseUrl),
    logs,
    secretTexts: new Set(),
    secretAmounts: new Set(),
    close: () => app.close(),
  };
});

afterAll(async () => {
  try {
    if (ctx !== undefined) {
      markSensitiveText(...ctx.secretTexts);
      markSensitiveAmount(...ctx.secretAmounts);
      await ctx.close();
    }
  } finally {
    try {
      await db?.drop();
    } finally {
      await queues?.delete();
    }
  }
});

describe('GET /metrics', () => {
  it('answers the text format, not cached, with every family and both sources up', async () => {
    const { status, headers, families } = await scrape(ctx.app.baseUrl);

    expect(status).toBe(200);
    expect(headers.get('content-type')).toBe('text/plain; version=0.0.4; charset=utf-8');
    expect(headers.get('cache-control')).toBe('no-store');
    const types = Object.fromEntries(families.map((family) => [family.name, family.type]));
    expect(types).toEqual({
      ...Object.fromEntries(Object.keys(COUNTERS).map((name) => [name, 'counter'])),
      ...Object.fromEntries(Object.keys(HISTOGRAMS).map((name) => [name, 'histogram'])),
      ...Object.fromEntries(Object.keys(GAUGES).map((name) => [name, 'gauge'])),
      metrics_source_up: 'gauge',
    });
    expect(sampleValue(families, 'metrics_source_up', { source: 'postgres' })).toBe(1);
    expect(sampleValue(families, 'metrics_source_up', { source: 'sqs' })).toBe(1);
  });

  it('counts each request by its outcome, the use case runs and the wallet locks', async () => {
    /** The response of `send`, and the series it moved between a scrape before and one after. */
    const step = async (
      send: () => Promise<ApiResponse>,
    ): Promise<[ApiResponse, Record<string, number>]> => {
      const before = await scrape(ctx.app.baseUrl);
      const response = await send();
      return [response, withoutLockWaits(changes(before, await scrape(ctx.app.baseUrl)))];
    };
    const oneRun = {
      wager_transaction_processing_seconds_count: 1,
      wallet_lock_wait_seconds_count: 1,
    };
    // A key already stored answers before the wallet lock.
    const oneRunWithoutLock = { wager_transaction_processing_seconds_count: 1 };
    const start = await scrape(ctx.app.baseUrl);

    // Opening a wallet takes no lock and does not run the apply use case.
    const before = await scrape(ctx.app.baseUrl);
    const wallet = await openWalletViaApi(ctx, '100.00');
    expect(changes(before, await scrape(ctx.app.baseUrl))).toEqual({});

    const applied = bet(ctx, wallet, '10.00');
    const [first, firstChanges] = await step(() => submit(ctx, applied));
    expect([first.status, first.body.status]).toEqual([200, 'PROCESSED']);
    expect(firstChanges).toEqual({
      [seriesName('wager_transactions_total', { status: 'PROCESSED', replay: 'false' })]: 1,
      ...oneRun,
    });

    const [replay, replayChanges] = await step(() => submit(ctx, applied));
    expect([replay.status, replay.body.idempotentReplay]).toEqual([200, true]);
    expect(replayChanges).toEqual({
      [seriesName('wager_transactions_total', { status: 'PROCESSED', replay: 'true' })]: 1,
      ...oneRunWithoutLock,
    });

    ctx.secretAmounts.add('11.00');
    const conflicting = { ...applied, body: { ...applied.body, money: money('11.00') } };
    const [conflict, conflictChanges] = await step(() => submit(ctx, conflicting));
    expect(conflict.status).toBe(409);
    expect(conflictChanges).toEqual({
      [seriesName('idempotency_conflicts_total', { conflict: 'IDEMPOTENCY_KEY' })]: 1,
      ...oneRunWithoutLock,
    });

    const [rejected, rejectedChanges] = await step(() => submit(ctx, bet(ctx, wallet, '1000.00')));
    expect([rejected.status, rejected.body.status]).toEqual([422, 'REJECTED']);
    expect(rejectedChanges).toEqual({
      [seriesName('wager_transactions_total', { status: 'REJECTED', replay: 'false' })]: 1,
      ...oneRun,
    });

    const refund = bet(ctx, wallet, '5.00', {
      kind: 'REFUND',
      referenceExternalTransactionId: `ext-${newId()}`,
    });
    const [pending, pendingChanges] = await step(() => submit(ctx, refund));
    expect([pending.status, pending.body.status]).toEqual([202, 'PENDING_REFERENCE']);
    expect(pendingChanges).toEqual({
      [seriesName('wager_transactions_total', { status: 'PENDING_REFERENCE', replay: 'false' })]: 1,
      ...oneRun,
    });

    // A reconciliation is not the apply use case, and reads without the wallet lock.
    const [reconciliation, reconciliationChanges] = await step(() =>
      ctx.api.post(`/wallets/${wallet.id}/reconciliation`),
    );
    expect([reconciliation.status, reconciliation.body.consistent]).toEqual([200, true]);
    expect(reconciliationChanges).toEqual({
      [seriesName('wallet_reconciliations_total', { consistent: 'true' })]: 1,
    });

    const all = changes(start, await scrape(ctx.app.baseUrl));
    expect(all.wager_transaction_processing_seconds_count).toBe(5);
    expect(all.wallet_lock_wait_seconds_count).toBe(3);
  });

  it('records a lock conflict as a wait above 50 ms and counts it in wallet_lock_waits_total', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    const before = await scrape(ctx.app.baseUrl);
    const holder = await holdWalletLocks(ctx.db.orm, [wallet.id]);
    const response = submit(ctx, bet(ctx, wallet, '10.00'));
    try {
      // PostgreSQL's own view: the request's session waits for the row lock the test holds.
      await pollUntil(
        'the request waiting for the wallet lock for more than 50 ms',
        async () => {
          const [row] = await ctx.db.sql<{ waiting: number }>(
            `SELECT count(*)::integer AS waiting FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'
                AND ?::integer = ANY(pg_blocking_pids(pid))
                AND clock_timestamp() - query_start > interval '50 milliseconds'`,
            [holder.pid],
          );
          return row !== undefined && row.waiting > 0 ? row.waiting : undefined;
        },
        { timeoutMs: 10_000, intervalMs: 10 },
      );
    } finally {
      await holder.release();
    }
    expect((await response).status).toBe(200);
    const after = await scrape(ctx.app.baseUrl);

    expect(changes(before, after)).toEqual({
      [seriesName('wager_transactions_total', { status: 'PROCESSED', replay: 'false' })]: 1,
      wager_transaction_processing_seconds_count: 1,
      wallet_lock_wait_seconds_count: 1,
      wallet_lock_waits_total: 1,
    });
    const fast = (scraped: Scrape) =>
      sampleValue(scraped.families, 'wallet_lock_wait_seconds_bucket', { le: '0.05' });
    // The wait landed above the 0.05 bucket.
    expect(fast(after)).toBe(fast(before) as number);
    expect(fast(after) as number).toBeLessThan(
      sampleValue(after.families, 'wallet_lock_wait_seconds_count') as number,
    );
  });

  it('reads the outbox backlog and the pending references as SQL counts them', async () => {
    const { families } = await scrape(ctx.app.baseUrl);
    const measuredAt = Date.now();
    const [row] = await ctx.db.sql<{
      pending: number;
      oldestMs: number | null;
      pendingReferences: number;
    }>(
      `SELECT (SELECT count(*) FROM outbox_messages WHERE published_at IS NULL)::integer AS pending,
              (SELECT (extract(epoch FROM min(occurred_at)) * 1000)::float8
                 FROM outbox_messages WHERE published_at IS NULL) AS "oldestMs",
              (SELECT count(*) FROM wager_transactions
                WHERE status = 'PENDING_REFERENCE')::integer AS "pendingReferences"`,
    );
    if (row === undefined || row.oldestMs === null) {
      throw new Error('the earlier tests left no pending outbox event');
    }

    // The workers are off, so every event the requests wrote is still pending.
    expect(row.pending).toBeGreaterThan(0);
    expect(sampleValue(families, 'outbox_pending_messages')).toBe(row.pending);
    const age = sampleValue(families, 'outbox_oldest_pending_age_seconds') as number;
    expect(age).toBeGreaterThan(0);
    expect(Math.abs(age - (measuredAt - row.oldestMs) / 1000)).toBeLessThan(5);
    expect(row.pendingReferences).toBe(1);
    expect(sampleValue(families, 'wager_transactions_pending_reference')).toBe(1);
  });

  it('reads a message sent straight to the dead-letter queue', async () => {
    await queues.client.send(
      new SendMessageCommand({
        QueueUrl: queues.urls.dlq,
        MessageBody: '{"probe":"dead-lettered"}',
        MessageGroupId: 'metrics-probe',
        MessageDeduplicationId: randomUUID(),
      }),
    );

    const families = await pollUntil(
      'one visible message in the dead-letter queue',
      async () => {
        const scraped = await scrape(ctx.app.baseUrl);
        const visible = sampleValue(scraped.families, 'sqs_queue_messages', {
          queue: queues.names.dlq,
          state: 'visible',
        });
        return visible === 1 ? scraped.families : undefined;
      },
      { timeoutMs: 10_000, intervalMs: 100 },
    );

    for (const [role, state] of [
      ['dlq', 'in_flight'],
      ['queue', 'visible'],
      ['queue', 'in_flight'],
      ['events', 'visible'],
      ['events', 'in_flight'],
    ] as const) {
      expect(
        sampleValue(families, 'sqs_queue_messages', { queue: queues.names[role], state }),
      ).toBe(0);
    }
  });

  it('logs its request at debug', async () => {
    const { status } = await scrape(ctx.app.baseUrl, { 'x-correlation-id': 'metrics-debug' });

    expect(status).toBe(200);
    const lines = ctx.logs.records.filter((record) => record.correlationId === 'metrics-debug');
    expect(lines.filter((record) => record.msg === 'request completed')).toEqual([
      expect.objectContaining({ level: 'debug', path: '/metrics', statusCode: 200 }),
    ]);
  });

  it('holds no id and no player or key text', async () => {
    const { text } = await scrape(ctx.app.baseUrl);

    expect(ctx.secretTexts.size).toBeGreaterThan(0);
    expect(text).not.toMatch(UUID);
    for (const secret of ctx.secretTexts) {
      expect(text.includes(secret)).toBe(false);
    }
  });

  it('never logged a player id, amount, balance or key', () => {
    expect(expectNoSensitiveLogs(ctx)).toBeGreaterThan(0);
  });
});

describe('GET /metrics with an authenticator that refuses everything', () => {
  let refusing: RunningApp;

  beforeAll(async () => {
    refusing = await startApp(integrationConfig({ DATABASE_NAME: db.name, ...queues.env }), {
      authenticator: new RefusingAuthenticator(),
    });
  });

  afterAll(async () => {
    await refusing?.close();
  });

  it('stays open, like the health endpoints', async () => {
    const { status, families } = await scrape(refusing.baseUrl);
    const guarded = await fetch(`${refusing.baseUrl}/wallets/${newId()}`);

    expect(status).toBe(200);
    expect(sampleValue(families, 'metrics_source_up', { source: 'postgres' })).toBe(1);
    expect(sampleValue(families, 'metrics_source_up', { source: 'sqs' })).toBe(1);
    expect(guarded.status).toBe(401);
  });
});

describe('GET /metrics of an application whose consumer worker is on', () => {
  let world: World;
  let consuming: ApiContext | undefined;

  beforeAll(async () => {
    world = await createWorld();
    try {
      consuming = await startWorkersApp(
        world,
        workersOptions({ consumer: { enabled: true, waitTimeSeconds: 1 } }),
      );
    } catch (error) {
      await world.close();
      throw error;
    }
  });

  afterAll(async () => {
    try {
      markSensitiveText(...world.secretTexts);
      markSensitiveAmount(...world.secretAmounts);
      await consuming?.close();
    } finally {
      await world?.close();
    }
  });

  it('times a message handled from the queue, by disposition, with no id as a label', async () => {
    const app = consuming as ApiContext;
    const handled = (scraped: Scrape, labels: Record<string, string> = { disposition: 'ACK' }) =>
      sampleValue(scraped.families, 'queue_message_handling_seconds_count', labels) ?? 0;
    const before = await scrape(app.app.baseUrl);
    expect(handled(before)).toBe(0);
    expect(
      sampleValue(before.families, 'queue_message_handling_seconds_sum', { disposition: 'ACK' }) ??
        0,
    ).toBe(0);

    const wallet = await openWalletViaApi(app, '100.00');
    const { message } = await sendWager(world, wallet);
    await waitForStatus(app, message, 'PROCESSED');
    // The duration is observed after the ack, so the count may trail the status a little.
    const after = await pollUntil(
      'the handling of the queue message observed',
      async () => {
        const scraped = await scrape(app.app.baseUrl);
        return handled(scraped) === 1 ? scraped : undefined;
      },
      { timeoutMs: 10_000, intervalMs: 50 },
    );

    expect(handled(after, { disposition: 'RETRY' })).toBe(0);
    expect(handled(after, { disposition: 'DEAD_LETTER' })).toBe(0);
    const sum = sampleValue(after.families, 'queue_message_handling_seconds_sum', {
      disposition: 'ACK',
    }) as number;
    expect(sum).toBeGreaterThan(0);
    expect(sum).toBeLessThan(10);
    expect(
      sampleValue(after.families, 'queue_message_handling_seconds_bucket', {
        disposition: 'ACK',
        le: '+Inf',
      }),
    ).toBe(1);

    // Only the disposition (and the bucket bound) label the series: no id, player, key or amount.
    const family = after.families.find(
      (candidate) => candidate.name === 'queue_message_handling_seconds',
    );
    expect(family?.type).toBe('histogram');
    const labelNames = new Set(family?.samples.flatMap((sample) => Object.keys(sample.labels)));
    expect([...labelNames].sort()).toEqual(['disposition', 'le']);
    for (const sample of family?.samples ?? []) {
      expect(['ACK', 'RETRY', 'DEAD_LETTER']).toContain(sample.labels.disposition as string);
    }
    expect(after.text).not.toMatch(UUID);
    for (const secret of world.secretTexts) {
      expect(after.text.includes(secret)).toBe(false);
    }
    await expectEveryWalletIntact(world.db);
  });
});
