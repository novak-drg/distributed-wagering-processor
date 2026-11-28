import { randomBytes, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

// End-to-end check of the observability profile, run after `bun run observability:up`: Grafana and
// its data sources are up, every Prometheus target is up, a request and a queue message sent with
// a known trace context show up as traces in Tempo, these and the outbox publications without the
// player or the amount in them, and every query of the provisioned dashboard answers.
// It only talks HTTP to the published ports and imports nothing from the application.

const USAGE = `bun run observability:check [-- --token <jwt>] [--provider <id>] [--skip-app]
  --token <jwt>    bearer token for the API, when authentication is on
  --provider <id>  provider of the bets; by default the provider_id claim of --token, without
                   a token provider-check
  --skip-app       check only Grafana, the scrape targets and the dashboard (no traffic, no trace)
Ports come from GRAFANA_HOST_PORT (3300), APP_HOST_PORT (3000) and SQS_HOST_PORT (4566).`;

const GRAFANA = `http://127.0.0.1:${process.env.GRAFANA_HOST_PORT ?? '3300'}`;
const APP = `http://127.0.0.1:${process.env.APP_HOST_PORT ?? '3000'}`;
const SQS = `http://127.0.0.1:${process.env.SQS_HOST_PORT ?? '4566'}`;
const GRAFANA_AUTHORIZATION = `Basic ${Buffer.from('admin:admin').toString('base64')}`;

// The queue names of docker-compose.yml.
const WAGER_QUEUE = 'wager-transactions.fifo';
const EVENTS_QUEUE = 'wager-events.fifo';

const STARTUP_DEADLINE_MS = 60_000;
const TARGETS_DEADLINE_MS = 30_000;
const TRACE_DEADLINE_MS = 30_000;
const VALUES_DEADLINE_MS = 60_000;
/** How many outbox publication traces are read, at most. */
const PUBLICATION_TRACES = 20;
const POLL_INTERVAL_MS = 2_000;
const REQUEST_TIMEOUT_MS = 10_000;

// Unusual values, so a leak into a span is easy to tell from anything else in the trace.
const CHECK_AMOUNT = '73.19';
/** The provider of the bets without a token: the anonymous API takes any. */
const CHECK_PROVIDER = 'provider-check';
/** The claim of an access token that names the provider it acts for, as the API reads it. */
const PROVIDER_CLAIM = 'provider_id';
/** A provider id the API accepts in a token: no ":", which separates the key namespace. */
const PROVIDER_ID = /^[A-Za-z0-9._-]{1,100}$/;

/** Queries that must return a value once the application has handled traffic and been scraped twice. */
const REQUIRED_VALUES: readonly { readonly panel: string; readonly refId?: string }[] = [
  { panel: 'Transações por segundo' },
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

/** A failure the check itself words: a status it got or a thing it did not find. */
export class CheckError extends Error {}

/** The provider_id claim of a JWT, read without verifying it (the API does); undefined if none. */
function providerClaimOf(token: string): string | undefined {
  try {
    const payload: unknown = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'),
    );
    const claim =
      typeof payload === 'object' && payload !== null
        ? Reflect.get(payload, PROVIDER_CLAIM)
        : undefined;
    return typeof claim === 'string' && PROVIDER_ID.test(claim) ? claim : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The provider the bets are sent for: --provider; else, with --token, the provider the token acts
 * for, since the API refuses a bet of another one (403); else provider-check.
 */
export function betProvider(options: { readonly token?: string; readonly provider?: string }) {
  if (options.provider !== undefined) {
    if (!PROVIDER_ID.test(options.provider)) {
      throw new CheckError('--provider must be 1 to 100 letters, digits, ".", "_" or "-"');
    }
    return options.provider;
  }
  if (options.token === undefined) {
    return CHECK_PROVIDER;
  }
  const claimed = providerClaimOf(options.token);
  if (claimed === undefined) {
    throw new CheckError(`the token has no ${PROVIDER_CLAIM} claim; pass --provider <id>`);
  }
  return claimed;
}

/** Its own wording, else only the name of the error and its code: never the text of another's. */
function describeFailure(error: unknown): string {
  if (error instanceof CheckError) {
    return error.message;
  }
  if (!(error instanceof Error)) {
    return 'error';
  }
  const { code } = error as { code?: unknown };
  return typeof code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(code)
    ? `${error.name} ${code}`
    : error.name;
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
    readonly fields?: readonly {
      readonly name: string;
      readonly type: string;
      readonly labels?: Readonly<Record<string, string>>;
    }[];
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
    throw new CheckError(`query API answered ${status} without results`);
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

// ---------- the scrape targets ----------

interface ScrapeTarget {
  readonly instance: string;
  readonly up: boolean;
}

/** The last value of `up` for every target Prometheus scrapes, through Grafana. */
async function scrapeTargets(): Promise<ScrapeTarget[]> {
  const results = await dataSourceQuery(
    [
      {
        refId: 'A',
        datasource: { type: 'prometheus', uid: 'prometheus' },
        expr: 'up',
        instant: true,
        range: false,
      },
    ],
    'now-1m',
    'now',
  );
  return (results.A?.frames ?? []).map((frame) => {
    const fields = frame.schema?.fields ?? [];
    const valueIndex = fields.findIndex((field) => field.type === 'number');
    const values = frame.data?.values?.[valueIndex] ?? [];
    const labels = fields[valueIndex]?.labels ?? {};
    return {
      instance: `${labels.job ?? '?'}/${labels.instance ?? '?'}`,
      up: values.at(-1) === 1,
    };
  });
}

/** Every target up: a replica the demonstration runs (app-2, app-3) that is down fails it. */
async function checkTargets(): Promise<void> {
  let targets: ScrapeTarget[] = [];
  const allUp = await pollUntil(async () => {
    targets = await scrapeTargets();
    return targets.length > 0 && targets.every((target) => target.up) ? true : undefined;
  }, TARGETS_DEADLINE_MS);
  const down = targets.filter((target) => !target.up).map((target) => target.instance);
  report(
    allUp === true,
    'every Prometheus target is up',
    targets.length === 0
      ? 'no target'
      : down.length === 0
        ? `${targets.length} of ${targets.length}`
        : `down: ${down.join(', ')} (were the replicas started with --profile replicas?)`,
  );
}

// ---------- the queue emulator ----------

/** One call of the SQS JSON protocol; the emulator takes it unsigned. */
async function sqsCall(operation: string, body: unknown): Promise<unknown> {
  const response = await request(`${SQS}/`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-amz-json-1.0',
      'x-amz-target': `AmazonSQS.${operation}`,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new CheckError(`SQS ${operation} answered ${response.status}`);
  }
  return await response.json();
}

// ---------- the application ----------

class Traffic {
  private readonly playerId = randomUUID();
  private walletId: string | undefined;
  private sent = 0;

  constructor(
    private readonly token: string | undefined,
    private readonly provider: string,
  ) {}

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
      throw new CheckError(`opening a wallet answered ${response.status}`);
    }
    this.walletId = body.id;
  }

  /** The body of one BET of this player on the open wallet. */
  private betBody(amount: string): Record<string, unknown> {
    if (this.walletId === undefined) {
      throw new CheckError('no wallet open');
    }
    this.sent += 1;
    return {
      providerId: this.provider,
      externalTransactionId: `check-${randomUUID()}`,
      playerId: this.playerId,
      walletId: this.walletId,
      roundId: `round-${this.sent}`,
      gameId: 'check-game',
      kind: 'BET',
      money: { amount, currency: 'BRL' },
    };
  }

  /** One BET; `traceparent` is sent when given. Returns the HTTP status. */
  async bet(amount: string, traceparent?: string): Promise<number> {
    const body = this.betBody(amount);
    const response = await request(`${APP}/wagering/transactions`, {
      method: 'POST',
      headers: this.headers({
        // A caller bound to a provider may only use keys of its namespace.
        'idempotency-key': `${this.provider}:${String(body.externalTransactionId)}`,
        ...(traceparent === undefined ? {} : { traceparent }),
      }),
      body: JSON.stringify(body),
    });
    return response.status;
  }

  /** One BET as a provider sends it to the wager queue, with `traceparent` as an attribute. */
  async betByQueue(amount: string, traceparent: string): Promise<void> {
    const data = this.betBody(amount);
    const messageId = randomUUID();
    const { QueueUrl } = (await sqsCall('GetQueueUrl', { QueueName: WAGER_QUEUE })) as {
      QueueUrl?: unknown;
    };
    if (typeof QueueUrl !== 'string') {
      throw new CheckError(`no URL for the queue ${WAGER_QUEUE}`);
    }
    await sqsCall('SendMessage', {
      QueueUrl,
      MessageBody: JSON.stringify({
        messageId,
        type: 'WagerTransactionRequested',
        occurredAt: new Date().toISOString(),
        data: {
          ...data,
          idempotencyKey: `${this.provider}:${String(data.externalTransactionId)}`,
        },
      }),
      MessageGroupId: this.walletId,
      MessageDeduplicationId: messageId,
      MessageAttributes: { traceparent: { DataType: 'String', StringValue: traceparent } },
    });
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

/** The ids of the traces a TraceQL query finds between `from` and now, through Grafana. */
async function searchTraces(query: string, from: number): Promise<string[] | undefined> {
  const results = await dataSourceQuery(
    [
      {
        refId: 'A',
        datasource: { type: 'tempo', uid: 'tempo' },
        queryType: 'traceql',
        query,
        limit: PUBLICATION_TRACES,
        tableType: 'traces',
      },
    ],
    String(from),
    String(Date.now() + 60_000),
  );
  const frame = results.A?.frames?.[0];
  const fields = frame?.schema?.fields ?? [];
  const ids = frame?.data?.values?.[fields.findIndex((field) => field.name === 'traceID')];
  if (results.A?.error !== undefined || ids === undefined) {
    return undefined;
  }
  return ids.map(String);
}

function leaks(spans: readonly SpanRow[], traffic: Traffic): boolean {
  return spans.some((row) =>
    [traffic.player, CHECK_AMOUNT].some(
      (sensitive) => row.name.includes(sensitive) || row.text.includes(sensitive),
    ),
  );
}

/** A new sampled W3C trace context, as a caller would send it. */
function newTraceContext(): { traceId: string; spanId: string; traceparent: string } {
  const traceId = randomBytes(16).toString('hex');
  const spanId = randomBytes(8).toString('hex');
  return { traceId, spanId, traceparent: `00-${traceId}-${spanId}-01` };
}

/** The trace once it has `required` spans, or undefined at the deadline (reported as missing). */
async function awaitTrace(
  traceId: string,
  required: readonly string[],
  what: string,
): Promise<SpanRow[] | undefined> {
  const spans = await pollUntil(async () => {
    const rows = await readTrace(traceId);
    return required.every((name) => rows?.some((row) => row.name === name)) ? rows : undefined;
  }, TRACE_DEADLINE_MS);
  report(
    spans !== undefined,
    `${what} trace found in Tempo through Grafana`,
    spans === undefined
      ? `no trace ${traceId} with ${required.join(', ')}`
      : `${spans.length} spans`,
  );
  return spans;
}

async function checkHttpTrace(traffic: Traffic): Promise<void> {
  const caller = newTraceContext();
  const status = await traffic.bet(CHECK_AMOUNT, caller.traceparent);
  report(status === 200 || status === 201, 'bet sent with a traceparent', `HTTP ${status}`);

  const spans = await awaitTrace(caller.traceId, ['SELECT wallets'], 'request');
  if (spans === undefined) {
    return;
  }
  const server = spans.find((row) => row.name === 'POST /wagering/transactions');
  report(
    server !== undefined && server.parentSpanId === caller.spanId,
    'server span is a child of the traceparent sent',
  );
  const transaction = spans.find((row) => row.name === 'db transaction');
  report(
    transaction !== undefined && transaction.parentSpanId === server?.spanId,
    'db transaction span is a child of the server span',
  );
  report(!leaks(spans, traffic), 'no request span carries the player id or the amount');
}

async function checkQueueTrace(traffic: Traffic): Promise<void> {
  const caller = newTraceContext();
  const sent = await traffic.betByQueue(CHECK_AMOUNT, caller.traceparent).then(
    () => true,
    () => false,
  );
  report(sent, 'bet sent to the queue with a traceparent', `${SQS} ${WAGER_QUEUE}`);
  if (!sent) {
    return;
  }

  const consumer = `process ${WAGER_QUEUE}`;
  const spans = await awaitTrace(caller.traceId, [consumer, 'SELECT wallets'], 'queue message');
  if (spans === undefined) {
    return;
  }
  report(
    spans.some((row) => row.name === consumer && row.parentSpanId === caller.spanId),
    'consumer span is a child of the traceparent sent',
  );
  report(!leaks(spans, traffic), 'no queue span carries the player id or the amount');
}

/**
 * The outbox publications since `since`, which include the events of the bets above: they are
 * traces of their own, so they are found by name and every one read is checked.
 */
async function checkPublicationTraces(traffic: Traffic, since: number): Promise<void> {
  const publication = `SendMessageBatch ${EVENTS_QUEUE}`;
  const traces = await pollUntil(async () => {
    const ids = await searchTraces(`{ name = "${publication}" }`, since);
    if (ids === undefined || ids.length === 0) {
      return undefined;
    }
    const read = await Promise.all(ids.map((id) => readTrace(id)));
    return read.every((spans) => spans?.some((row) => row.name === publication))
      ? (read as SpanRow[][])
      : undefined;
  }, TRACE_DEADLINE_MS);
  report(
    traces !== undefined,
    'outbox publication traces found in Tempo through Grafana',
    traces === undefined ? `no trace with ${publication}` : `${traces.length} traces`,
  );
  if (traces !== undefined) {
    report(
      !traces.some((spans) => leaks(spans, traffic)),
      'no publication span carries the player id or the amount',
    );
  }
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
      const message = describeFailure(error);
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
      provider: { type: 'string' },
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
  // Before any check, so a token without a provider stops the run at once.
  const provider = betProvider(values);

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
    const since = Date.now();
    traffic = new Traffic(values.token, provider);
    await traffic.openWallet();
    await checkHttpTrace(traffic);
    await checkQueueTrace(traffic);
    await checkPublicationTraces(traffic, since);
  }
  await checkTargets();
  await checkDashboard(traffic);

  console.log(
    failures === 0 ? 'observability check passed' : `observability check failed: ${failures}`,
  );
  return failures === 0 ? 0 : 1;
}

if (import.meta.main) {
  main()
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      // The messages above are written here and never carry a response body.
      console.error(`observability check aborted: ${describeFailure(error)}`);
      process.exit(1);
    });
}
