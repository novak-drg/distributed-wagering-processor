import { randomBytes, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

// End-to-end check of the observability profile, run after `bun run observability:up`: Grafana and
// its data sources are up, a request sent with a known trace context shows up as a trace in Tempo
// without the player or the amount in it, and every query of the provisioned dashboard answers.
// It only talks HTTP to the published ports and imports nothing from the application.

const USAGE = `bun run observability:check [-- --token <jwt>] [--skip-app]
  --token <jwt>  bearer token for the API, when authentication is on
  --skip-app     check only Grafana and the dashboard (no traffic, no trace)
Ports come from GRAFANA_HOST_PORT (3300) and APP_HOST_PORT (3000).`;

const GRAFANA = `http://127.0.0.1:${process.env.GRAFANA_HOST_PORT ?? '3300'}`;
const APP = `http://127.0.0.1:${process.env.APP_HOST_PORT ?? '3000'}`;
const GRAFANA_AUTHORIZATION = `Basic ${Buffer.from('admin:admin').toString('base64')}`;

const STARTUP_DEADLINE_MS = 60_000;
const TRACE_DEADLINE_MS = 30_000;
const VALUES_DEADLINE_MS = 60_000;
const POLL_INTERVAL_MS = 2_000;
const REQUEST_TIMEOUT_MS = 10_000;

// Unusual values, so a leak into a span is easy to tell from anything else in the trace.
const CHECK_AMOUNT = '73.19';
const CHECK_PROVIDER = 'provider-check';

/** Queries that must return a value once the application has handled traffic and been scraped twice. */
const REQUIRED_VALUES: readonly { readonly panel: string; readonly refId?: string }[] = [
  { panel: 'Transações decididas por segundo' },
  { panel: 'Latência p99 do caso de uso' },
  { panel: 'Conflitos de lock', refId: 'A' },
  { panel: 'Backlog' },
  { panel: 'Fontes dos gauges' },
  { panel: 'Instâncias raspadas' },
];

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Calls `attempt` until it returns a value, or the deadline passes (then undefined). */
async function pollUntil<T>(
  attempt: () => Promise<T | undefined>,
  deadlineMs: number,
): Promise<T | undefined> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    const value = await attempt().catch(() => undefined);
    if (value !== undefined) {
      return value;
    }
    if (Date.now() >= deadline) {
      return undefined;
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

let failures = 0;

function report(ok: boolean, name: string, detail?: string): void {
  if (!ok) {
    failures += 1;
  }
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail === undefined ? '' : `: ${detail}`}`);
}

async function request(url: string, init: RequestInit = {}): Promise<Response> {
  return await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
}

async function grafanaJson(
  path: string,
  body?: unknown,
): Promise<{ status: number; json: unknown }> {
  const response = await request(`${GRAFANA}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: GRAFANA_AUTHORIZATION, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: await response.json().catch(() => undefined) };
}

// ---------- the Grafana query API ----------

interface Frame {
  readonly schema?: {
    readonly fields?: readonly { readonly name: string; readonly type: string }[];
  };
  readonly data?: { readonly values?: readonly (readonly unknown[])[] };
}

interface QueryResult {
  readonly status?: number;
  readonly error?: string;
  readonly frames?: readonly Frame[];
}

async function dataSourceQuery(
  queries: readonly Record<string, unknown>[],
  from: string,
  to: string,
): Promise<Record<string, QueryResult>> {
  const { status, json } = await grafanaJson('/api/ds/query', {
    queries: queries.map((query) => ({ intervalMs: 5_000, maxDataPoints: 300, ...query })),
    from,
    to,
  });
  const results = (json as { results?: Record<string, QueryResult> } | undefined)?.results;
  if (results === undefined) {
    throw new Error(`query API answered ${status} without results`);
  }
  return results;
}

/** True when some frame has a finite number in a value column (the first column is the time). */
function hasFiniteValue(result: QueryResult | undefined): boolean {
  return (result?.frames ?? []).some((frame) =>
    (frame.data?.values ?? [])
      .slice(1)
      .some((column) =>
        column.some((value) => typeof value === 'number' && Number.isFinite(value)),
      ),
  );
}

// ---------- the application ----------

class Traffic {
  private readonly playerId = randomUUID();
  private walletId: string | undefined;
  private sent = 0;

  constructor(private readonly token: string | undefined) {}

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      'content-type': 'application/json',
      ...(this.token === undefined ? {} : { authorization: `Bearer ${this.token}` }),
      ...extra,
    };
  }

  get player(): string {
    return this.playerId;
  }

  async openWallet(): Promise<void> {
    const response = await request(`${APP}/wallets`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        playerId: this.playerId,
        initialBalance: { amount: '1000.00', currency: 'BRL' },
      }),
    });
    const body = (await response.json().catch(() => undefined)) as { id?: unknown } | undefined;
    if (!response.ok || typeof body?.id !== 'string') {
      throw new Error(`opening a wallet answered ${response.status}`);
    }
    this.walletId = body.id;
  }

  /** One BET; `traceparent` is sent when given. Returns the HTTP status. */
  async bet(amount: string, traceparent?: string): Promise<number> {
    if (this.walletId === undefined) {
      throw new Error('no wallet open');
    }
    this.sent += 1;
    const response = await request(`${APP}/wagering/transactions`, {
      method: 'POST',
      headers: this.headers({
        'idempotency-key': randomUUID(),
        ...(traceparent === undefined ? {} : { traceparent }),
      }),
      body: JSON.stringify({
        providerId: CHECK_PROVIDER,
        externalTransactionId: `check-${randomUUID()}`,
        playerId: this.playerId,
        walletId: this.walletId,
        roundId: `round-${this.sent}`,
        gameId: 'check-game',
        kind: 'BET',
        money: { amount, currency: 'BRL' },
      }),
    });
    return response.status;
  }
}

// ---------- the trace ----------

interface SpanRow {
  readonly spanId: string;
  readonly parentSpanId: string;
  readonly name: string;
  /** Every text and structured column of the row: what a leak would show up in. */
  readonly text: string;
}

/** The spans of a trace as Grafana's Tempo data source returns them; undefined while not found. */
async function readTrace(traceId: string): Promise<SpanRow[] | undefined> {
  const now = Date.now();
  const results = await dataSourceQuery(
    [
      {
        refId: 'A',
        datasource: { type: 'tempo', uid: 'tempo' },
        queryType: 'traceId',
        query: traceId,
      },
    ],
    String(now - 15 * 60_000),
    String(now + 60_000),
  );
  const frame = results.A?.frames?.[0];
  const fields = frame?.schema?.fields;
  const values = frame?.data?.values;
  if (results.A?.error !== undefined || fields === undefined || values === undefined) {
    return undefined;
  }
  const column = (name: string): readonly unknown[] =>
    values[fields.findIndex((field) => field.name === name)] ?? [];
  const names = column('operationName');
  return names.map((name, index) => ({
    spanId: String(column('spanID')[index] ?? ''),
    parentSpanId: String(column('parentSpanID')[index] ?? ''),
    name: String(name),
    text: JSON.stringify(
      fields.flatMap((field, fieldIndex) =>
        field.type === 'number' ? [] : [values[fieldIndex]?.[index]],
      ),
    ),
  }));
}

async function checkTrace(traffic: Traffic): Promise<void> {
  const traceId = randomBytes(16).toString('hex');
  const callerSpanId = randomBytes(8).toString('hex');
  const status = await traffic.bet(CHECK_AMOUNT, `00-${traceId}-${callerSpanId}-01`);
  report(status === 200 || status === 201, 'bet sent with a traceparent', `HTTP ${status}`);

  const spans = await pollUntil(async () => {
    const rows = await readTrace(traceId);
    return rows?.some((row) => row.name === 'SELECT wallets') ? rows : undefined;
  }, TRACE_DEADLINE_MS);
  if (spans === undefined) {
    report(
      false,
      'trace found in Tempo through Grafana',
      `no trace ${traceId} with its statements`,
    );
    return;
  }
  report(true, 'trace found in Tempo through Grafana', `${spans.length} spans`);

  const server = spans.find((row) => row.name === 'POST /wagering/transactions');
  report(
    server !== undefined && server.parentSpanId === callerSpanId,
    'server span is a child of the traceparent sent',
  );
  const transaction = spans.find((row) => row.name === 'db transaction');
  report(
    transaction !== undefined && transaction.parentSpanId === server?.spanId,
    'db transaction span is a child of the server span',
  );
  report(
    spans.some((row) => row.name === 'SELECT wallets'),
    'SELECT wallets span present',
  );
  const leaked = spans.some(
    (row) =>
      row.name.includes(traffic.player) ||
      row.text.includes(traffic.player) ||
      row.name.includes(CHECK_AMOUNT) ||
      row.text.includes(CHECK_AMOUNT),
  );
  report(!leaked, 'no span carries the player id or the amount');
}

// ---------- the dashboard ----------

interface Target extends Record<string, unknown> {
  readonly refId: string;
}

interface Panel {
  readonly title?: string;
  readonly type?: string;
  readonly targets?: readonly Target[];
  readonly panels?: readonly Panel[];
}

function flatten(panels: readonly Panel[]): Panel[] {
  return panels.flatMap((panel) => [panel, ...flatten(panel.panels ?? [])]);
}

interface QueryOutcome {
  readonly key: string;
  readonly panel: string;
  readonly refId: string;
  readonly error?: string;
  readonly hasValue: boolean;
}

async function runDashboardQueries(panels: readonly Panel[]): Promise<QueryOutcome[]> {
  const outcomes: QueryOutcome[] = [];
  for (const panel of panels) {
    const targets = panel.targets ?? [];
    if (targets.length === 0) {
      continue;
    }
    const results = await dataSourceQuery(targets, 'now-15m', 'now').catch((error: unknown) => {
      const message = error instanceof Error ? error.message : 'query failed';
      return Object.fromEntries(
        targets.map((target) => [target.refId, { error: message } satisfies QueryResult]),
      );
    });
    for (const target of targets) {
      const result = results[target.refId];
      const error = result?.error ?? (result === undefined ? 'no result' : undefined);
      outcomes.push({
        key: `${panel.title}/${target.refId}`,
        panel: panel.title ?? '',
        refId: target.refId,
        hasValue: hasFiniteValue(result),
        ...(error === undefined ? {} : { error }),
      });
    }
  }
  return outcomes;
}

async function checkDashboard(traffic: Traffic | undefined): Promise<void> {
  const { status, json } = await grafanaJson('/api/dashboards/uid/wagering');
  const dashboard = json as
    | { dashboard?: { panels?: readonly Panel[] }; meta?: { provisioned?: boolean } }
    | undefined;
  report(
    status === 200 && dashboard?.meta?.provisioned === true,
    'dashboard wagering is provisioned',
    `HTTP ${status}`,
  );
  const panels = flatten(dashboard?.dashboard?.panels ?? []).filter(
    (panel) => panel.type !== 'row',
  );
  const queryCount = panels.reduce((sum, panel) => sum + (panel.targets?.length ?? 0), 0);
  report(
    panels.length > 0 && queryCount > 0,
    'dashboard has panels',
    `${panels.length} panels, ${queryCount} queries`,
  );

  let outcomes: QueryOutcome[] = [];
  const settled = await pollUntil(async () => {
    // Fresh traffic on every pass, so the rates have two scrapes to be computed from.
    await traffic?.bet('1.00').catch(() => undefined);
    outcomes = await runDashboardQueries(panels);
    const missing = REQUIRED_VALUES.filter(
      (required) =>
        !outcomes.some(
          (outcome) =>
            outcome.panel === required.panel &&
            (required.refId === undefined || outcome.refId === required.refId) &&
            outcome.hasValue,
        ),
    );
    return missing.length === 0 && outcomes.every((outcome) => outcome.error === undefined)
      ? true
      : undefined;
  }, VALUES_DEADLINE_MS);

  const failed = outcomes.filter((outcome) => outcome.error !== undefined);
  report(
    failed.length === 0 && outcomes.length === queryCount,
    'every dashboard query answers without error',
    failed.length === 0
      ? `${outcomes.length} queries`
      : failed.map((outcome) => `${outcome.key}: ${outcome.error}`).join('; '),
  );
  const withoutValue = REQUIRED_VALUES.filter(
    (required) =>
      !outcomes.some(
        (outcome) =>
          outcome.panel === required.panel &&
          (required.refId === undefined || outcome.refId === required.refId) &&
          outcome.hasValue,
      ),
  ).map((required) => required.panel);
  report(
    settled === true && withoutValue.length === 0,
    'transactions, latency, lock wait, backlog, sources and instances have a value',
    withoutValue.length === 0 ? undefined : `no value: ${withoutValue.join(', ')}`,
  );
  const empty = outcomes.filter((outcome) => !outcome.hasValue).length;
  console.log(`info ${outcomes.length - empty} of ${outcomes.length} queries have a value now`);
}

// ---------- main ----------

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      token: { type: 'string' },
      'skip-app': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    // `bun run script -- --flag` passes the flags straight through.
    allowPositionals: true,
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }

  const grafanaUp = await pollUntil(async () => {
    const { status } = await grafanaJson('/api/health');
    return status === 200 ? true : undefined;
  }, STARTUP_DEADLINE_MS);
  report(grafanaUp === true, 'grafana is up', GRAFANA);
  if (grafanaUp !== true) {
    return 1;
  }
  for (const uid of ['prometheus', 'tempo']) {
    const { json } = await grafanaJson(`/api/datasources/uid/${uid}/health`);
    const status = (json as { status?: string } | undefined)?.status;
    report(status === 'OK', `data source ${uid} is healthy`, status);
  }

  let traffic: Traffic | undefined;
  if (values['skip-app']) {
    console.log('info application checks skipped');
  } else {
    const ready = await pollUntil(async () => {
      const response = await request(`${APP}/health/ready`);
      return response.ok ? true : undefined;
    }, STARTUP_DEADLINE_MS);
    report(ready === true, 'application is ready', APP);
    if (ready !== true) {
      return 1;
    }
    traffic = new Traffic(values.token);
    await traffic.openWallet();
    await checkTrace(traffic);
  }
  await checkDashboard(traffic);

  console.log(
    failures === 0 ? 'observability check passed' : `observability check failed: ${failures}`,
  );
  return failures === 0 ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    // The messages above are written here and never carry a response body.
    console.error(
      `observability check aborted: ${error instanceof Error ? error.message : 'error'}`,
    );
    process.exit(1);
  });
