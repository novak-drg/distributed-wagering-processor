import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { POOL_MAX_CONNECTIONS } from '../../../src/database/mikro-orm.config.ts';
import { GAUGES } from '../../../src/observability/metrics/gauges.ts';
import { METRICS_APPLICATION_NAME } from '../../../src/observability/metrics/metrics-database-pool.ts';
import { COUNTERS, HISTOGRAMS } from '../../../src/platform/metric-catalog.ts';
import {
  ApiClient,
  type ApiContext,
  type ApiResponse,
  bet,
  expectEveryWalletConsistent,
  holdWalletLocks,
  openWalletViaApi,
  submit,
  waitForLockWaiters,
} from '../api/support.ts';
import { findClosedPort, LogCapture, type RunningApp, startApp } from '../support/app-factory.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { integrationConfig } from '../support/env.ts';
import { pollUntil } from '../support/poll.ts';
import { type ParsedFamily, parsePrometheusText, sampleValue } from '../support/prometheus-text.ts';
import { PgProxy } from '../support/proxies.ts';
import { createTestQueues, type TestQueues } from '../support/queues.ts';

// GET /metrics with a dependency down, refusing connections, holding them without an answer, or
// answering later than the time limit: always 200 within about the limit, the source at 0 and its
// gauges left out, everything else still there.

const READ_TIMEOUT_MS = 300;
const DATABASE_GAUGES = [
  'outbox_pending_messages',
  'outbox_oldest_pending_age_seconds',
  'wager_transactions_pending_reference',
] as const;

interface Scrape {
  readonly status: number;
  readonly elapsedMs: number;
  readonly families: ParsedFamily[];
}

async function scrape(app: RunningApp): Promise<Scrape> {
  const startedAt = performance.now();
  const response = await fetch(`${app.baseUrl}/metrics`);
  const text = await response.text();
  return {
    status: response.status,
    elapsedMs: performance.now() - startedAt,
    families: parsePrometheusText(text),
  };
}

const samplesOf = (families: readonly ParsedFamily[], name: string) =>
  families.find((family) => family.name === name)?.samples;

/** 200 in time; every counter and histogram family there, with its samples. */
function expectAnswered(scraped: Scrape): void {
  expect(scraped.status).toBe(200);
  // Without the read limit, a hung source holds the scrape for its own deadline: 5 s or more.
  expect(scraped.elapsedMs).toBeLessThan(2_500);
  const names = scraped.families.map((family) => family.name);
  expect(names).toEqual([
    ...Object.keys(COUNTERS),
    ...Object.keys(HISTOGRAMS),
    ...Object.keys(GAUGES),
    'metrics_source_up',
  ]);
  expect(sampleValue(scraped.families, 'wallet_reconciliation_divergences_total')).toBe(0);
  expect(sampleValue(scraped.families, 'wager_transaction_processing_seconds_count')).toBe(0);
}

function expectDatabaseLeftOut(scraped: Scrape): void {
  expect(sampleValue(scraped.families, 'metrics_source_up', { source: 'postgres' })).toBe(0);
  expect(sampleValue(scraped.families, 'metrics_source_up', { source: 'sqs' })).toBe(1);
  for (const name of DATABASE_GAUGES) {
    expect(samplesOf(scraped.families, name)).toEqual([]);
  }
  expect(samplesOf(scraped.families, 'sqs_queue_messages')).toHaveLength(6);
}

function expectQueuesLeftOut(scraped: Scrape): void {
  expect(sampleValue(scraped.families, 'metrics_source_up', { source: 'postgres' })).toBe(1);
  expect(sampleValue(scraped.families, 'metrics_source_up', { source: 'sqs' })).toBe(0);
  expect(samplesOf(scraped.families, 'sqs_queue_messages')).toEqual([]);
  for (const name of DATABASE_GAUGES) {
    expect(samplesOf(scraped.families, name)).toHaveLength(1);
  }
}

/** The `metrics source read failed` lines: warn, the source named, the error by name, no message. */
function expectReadFailures(logs: LogCapture, source: string, atLeast: number) {
  const lines = logs.withMessage('metrics source read failed');
  expect(lines.length).toBeGreaterThanOrEqual(atLeast);
  for (const line of lines) {
    expect(line).toMatchObject({ level: 'warn', source, errorName: expect.any(String) });
    expect(Object.keys(line)).not.toContain('message');
    expect(Object.keys(line)).not.toContain('detail');
    expect(Object.keys(line)).not.toContain('cause');
  }
  return lines;
}

interface Backlog {
  readonly pending: number;
  readonly oldestMs: number | null;
  readonly pendingReferences: number;
}

/** The backlog as the test's own SQL counts it. */
const BACKLOG_SQL = `SELECT
  (SELECT count(*) FROM outbox_messages WHERE published_at IS NULL)::integer AS pending,
  (SELECT (extract(epoch FROM min(occurred_at)) * 1000)::float8
     FROM outbox_messages WHERE published_at IS NULL) AS "oldestMs",
  (SELECT count(*) FROM wager_transactions WHERE status = 'PENDING_REFERENCE')::integer
    AS "pendingReferences"`;

/** Sessions of the gauges' own pool in `database`. */
async function metricsSessions(database: TestDatabase): Promise<number> {
  const [row] = await database.sql<{ sessions: number }>(
    `SELECT count(*)::integer AS sessions FROM pg_stat_activity
      WHERE datname = current_database() AND application_name = ?`,
    [METRICS_APPLICATION_NAME],
  );
  return row?.sessions ?? -1;
}

const postgresUp = (scraped: Scrape) =>
  sampleValue(scraped.families, 'metrics_source_up', { source: 'postgres' });

let db: TestDatabase;
let queues: TestQueues;
const apps: RunningApp[] = [];

/** An application with READ_TIMEOUT_MS per source, over the file's queues unless `env` says otherwise. */
async function startDegraded(env: Record<string, string>, logs: LogCapture): Promise<RunningApp> {
  const app = await startApp(integrationConfig({ DATABASE_NAME: db.name, ...queues.env, ...env }), {
    logs,
    gaugeReadTimeoutMs: READ_TIMEOUT_MS,
  });
  apps.push(app);
  return app;
}

beforeAll(async () => {
  db = await createTestDatabase();
  try {
    queues = await createTestQueues();
  } catch (error) {
    await db.drop();
    throw error;
  }
});

afterAll(async () => {
  try {
    for (const app of apps) {
      await app.close();
    }
  } finally {
    try {
      await db?.drop();
    } finally {
      await queues?.delete();
    }
  }
});

describe('with the database port closed', () => {
  const logs = new LogCapture();
  let app: RunningApp;

  beforeAll(async () => {
    app = await startDegraded({ DATABASE_PORT: String(await findClosedPort()) }, logs);
  });

  it('answers 200 in time without the database gauges, and logs the failed read', async () => {
    const scraped = await scrape(app);

    expectAnswered(scraped);
    expectDatabaseLeftOut(scraped);
    expect(expectReadFailures(logs, 'postgres', 1)).toHaveLength(1);
  });
});

describe('with the SQS port closed', () => {
  const logs = new LogCapture();
  let app: RunningApp;

  beforeAll(async () => {
    const closedPort = await findClosedPort();
    app = await startDegraded({ SQS_ENDPOINT: `http://127.0.0.1:${closedPort}` }, logs);
  });

  it('answers 200 in time without the queue gauges, and logs the failed read', async () => {
    const scraped = await scrape(app);

    expectAnswered(scraped);
    expectQueuesLeftOut(scraped);
    expect(expectReadFailures(logs, 'sqs', 1)).toHaveLength(1);
  });
});

describe('with an SQS endpoint that accepts connections and never answers', () => {
  const logs = new LogCapture();
  let app: RunningApp;
  let connections = 0;
  let silent: { readonly port: number; stop(closeActiveConnections?: boolean): void } | undefined;

  beforeAll(async () => {
    const listener = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open() {
          connections += 1;
        },
        data() {},
      },
    });
    silent = listener;
    app = await startDegraded({ SQS_ENDPOINT: `http://127.0.0.1:${listener.port}` }, logs);
  });

  afterAll(() => {
    silent?.stop(true);
  });

  it('answers every scrape in time and keeps the one read in flight, without new connections', async () => {
    const startedAt = performance.now();
    const scrapes: Scrape[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      scrapes.push(await scrape(app));
    }
    // Inside the 10 s after which a queue URL lookup gives up by itself.
    expect(performance.now() - startedAt).toBeLessThan(10_000);

    for (const scraped of scrapes) {
      expectAnswered(scraped);
      expect(scraped.elapsedMs).toBeGreaterThanOrEqual(READ_TIMEOUT_MS - 5);
      expectQueuesLeftOut(scraped);
    }
    // The three GetQueueUrl calls of the first scrape, still hanging, and nothing after them.
    expect(connections).toBeGreaterThanOrEqual(1);
    expect(connections).toBeLessThanOrEqual(3);
    const lines = expectReadFailures(logs, 'sqs', 3);
    expect(lines.map((line) => line.errorName)).toEqual([
      'GaugeReadTimeoutError',
      'GaugeReadTimeoutError',
      'GaugeReadTimeoutError',
    ]);
  });
});

describe('with a database that answers the backlog query later than the time limit', () => {
  const logs = new LogCapture();
  let app: RunningApp;

  beforeAll(async () => {
    app = await startDegraded({}, logs);
  });

  /** Sessions of the test database other than the observer and `except`, not idle. */
  const busySessions = async (except: number) =>
    db.sql<{ state: string | null; waiting: string | null }>(
      `SELECT state, wait_event_type AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND backend_type = 'client backend'
          AND pid <> pg_backend_pid() AND pid <> ?::integer AND state IS DISTINCT FROM 'idle'`,
      [except],
    );

  it('cancels the statement at the limit and leaves no transaction or connection busy', async () => {
    expectAnswered(await scrape(app));
    // An exclusive lock on the outbox keeps the backlog query waiting until its statement_timeout.
    let releaseLock: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let lockedBy: (pid: number) => void = () => {};
    const locked = new Promise<number>((resolve) => {
      lockedBy = resolve;
    });
    const holding = db.orm.em.fork().transactional(async (em) => {
      await em.execute('LOCK TABLE outbox_messages IN ACCESS EXCLUSIVE MODE');
      const [row] = await em.execute<{ pid: number }[]>('SELECT pg_backend_pid() AS pid');
      lockedBy(row?.pid ?? -1);
      await released;
    });
    let degraded: Scrape;
    let afterwards: { state: string | null; waiting: string | null }[];
    try {
      const holder = await Promise.race([
        locked,
        holding.then(() => {
          throw new Error('the lock holder finished before holding');
        }),
      ]);
      const pending = scrape(app);
      // PostgreSQL's own view: the backlog query of this scrape waits for the test's lock.
      await pollUntil(
        'the backlog query waiting for the outbox lock',
        async () => {
          const [row] = await db.sql<{ waiting: number }>(
            `SELECT count(*)::integer AS waiting FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'
                AND ?::integer = ANY(pg_blocking_pids(pid))`,
            [holder],
          );
          return row !== undefined && row.waiting > 0 ? row.waiting : undefined;
        },
        { timeoutMs: 2_000, intervalMs: 5 },
      );
      degraded = await pending;
      afterwards = await pollUntil(
        'no session of the application busy after the scrape',
        async () => {
          const busy = await busySessions(holder);
          return busy.length === 0 ? busy : undefined;
        },
        { timeoutMs: 2_000, intervalMs: 20 },
      );
    } finally {
      releaseLock();
      await holding;
    }

    expectAnswered(degraded);
    expectDatabaseLeftOut(degraded);
    // The lock was still held: only the statement_timeout of the read could have ended it.
    expect(afterwards).toEqual([]);
    expect(expectReadFailures(logs, 'postgres', 1)).toEqual([
      expect.objectContaining({ errorName: 'GaugeReadTimeoutError' }),
    ]);

    const recovered = await scrape(app);
    expectAnswered(recovered);
    expect(sampleValue(recovered.families, 'metrics_source_up', { source: 'postgres' })).toBe(1);
    expect(sampleValue(recovered.families, 'outbox_pending_messages')).toBe(0);
  });
});

describe('with every connection of the request pool waiting for a wallet lock', () => {
  const logs = new LogCapture();
  let own: TestDatabase;
  let ctx: ApiContext;

  beforeAll(async () => {
    // A database of its own, so the application's are the only gauge sessions in it.
    own = await createTestDatabase();
    // The production time limit. One wallet may take every connection: the pool is meant to run out.
    const app = await startApp(integrationConfig({ DATABASE_NAME: own.name, ...queues.env }), {
      logs,
      walletSlots: POOL_MAX_CONNECTIONS,
    });
    ctx = {
      db: own,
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
      await ctx?.close();
    } finally {
      await own?.drop();
    }
  });

  it('reads the database gauges on a connection of their own, as SQL counts them', async () => {
    const wallet = await openWalletViaApi(ctx, '173.41');
    const holder = await holdWalletLocks(own.orm, [wallet.id]);
    const submissions: Promise<ApiResponse>[] = [];
    let scraped: Scrape;
    let measuredAt: number;
    let backlog: Backlog | undefined;
    let sessions: number;
    try {
      for (let index = 0; index < 30; index += 1) {
        submissions.push(submit(ctx, bet(ctx, wallet, '1.37')));
      }
      // PostgreSQL's own view: every pooled connection of the requests waits for the test's lock.
      await waitForLockWaiters(own.orm, holder.pid, {
        waiting: POOL_MAX_CONNECTIONS,
        blockedByHolder: 1,
      });
      scraped = await scrape(ctx.app);
      measuredAt = Date.now();
      [backlog] = await own.sql<Backlog>(BACKLOG_SQL);
      sessions = await metricsSessions(own);
    } finally {
      await holder.release();
    }
    const responses = await Promise.all(submissions);

    expect(scraped.status).toBe(200);
    expect(scraped.elapsedMs).toBeLessThan(1_000);
    expect(postgresUp(scraped)).toBe(1);
    if (backlog === undefined || backlog.oldestMs === null) {
      throw new Error('opening the wallet left no pending outbox event');
    }
    expect(sampleValue(scraped.families, 'outbox_pending_messages')).toBe(backlog.pending);
    expect(sampleValue(scraped.families, 'wager_transactions_pending_reference')).toBe(
      backlog.pendingReferences,
    );
    const age = sampleValue(scraped.families, 'outbox_oldest_pending_age_seconds') as number;
    expect(age).toBeGreaterThan(0);
    expect(Math.abs(age - (measuredAt - backlog.oldestMs) / 1000)).toBeLessThan(2);
    // One session of the gauges, apart from the 20 of the requests.
    expect(sessions).toBe(1);
    expect(logs.withMessage('metrics source read failed')).toEqual([]);
    // Released, the lock lets every request through.
    expect(responses.map((response) => response.status)).toEqual(
      Array.from({ length: 30 }, () => 200),
    );
    // Section 13: the wallet's balance equals the one the ledger rebuilds.
    expect(await expectEveryWalletConsistent(ctx)).toBe(1);
  });
});

describe('with a database that goes silent and then comes back', () => {
  const logs = new LogCapture();
  const proxy = new PgProxy();
  let own: TestDatabase;
  let app: RunningApp;

  beforeAll(async () => {
    own = await createTestDatabase();
    await proxy.start();
    app = await startApp(
      integrationConfig({
        DATABASE_NAME: own.name,
        DATABASE_PORT: String(proxy.port),
        ...queues.env,
      }),
      { logs, gaugeReadTimeoutMs: READ_TIMEOUT_MS },
    );
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      try {
        await proxy.stop();
      } finally {
        await own?.drop();
      }
    }
  });

  it('reads the database again right after it is back, not after the 20 s query timeout', async () => {
    expect(postgresUp(await scrape(app))).toBe(1);

    // Connections open and new ones get no answer: the read in flight hangs past the limit.
    proxy.freeze();
    const silent = [await scrape(app), await scrape(app)];
    for (const scraped of silent) {
      expectAnswered(scraped);
      expectDatabaseLeftOut(scraped);
    }

    // Back, as after a failover: the connections open now stay dead, new ones reach the database.
    proxy.blackholeOpen();
    proxy.thaw();
    const back = await pollUntil(
      'the database gauges back in the scrape',
      async () => {
        const scraped = await scrape(app);
        return postgresUp(scraped) === 1 ? scraped : undefined;
      },
      // A few read time limits, far below the 20 s query timeout of the request pool.
      { timeoutMs: 2_000, intervalMs: 20 },
    );

    expectAnswered(back);
    expect(sampleValue(back.families, 'outbox_pending_messages')).toBe(0);
    expectReadFailures(logs, 'postgres', 2);
    // The sessions of the dropped connections leave; the gauges keep one.
    await pollUntil(
      'one session of the gauges',
      async () => ((await metricsSessions(own)) === 1 ? true : undefined),
      { timeoutMs: 2_000, intervalMs: 20 },
    );
  });
});
