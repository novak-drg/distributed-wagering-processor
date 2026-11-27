import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { InMemorySpanExporter, type ReadableSpan } from '@opentelemetry/sdk-trace';
import { registerTracing } from '../observability/tracing/tracing-sdk.ts';
import { statementName, traceConnection } from './query-tracing.ts';

const SECRET = 'player-secret-123';

/** Everything of a span a backend would show, as text. */
function spanText(span: ReadableSpan): string {
  return JSON.stringify({
    name: span.name,
    attributes: span.attributes,
    events: span.events,
    status: span.status,
    links: span.links,
  });
}

describe('statementName', () => {
  it.each([
    [
      `select "w0".* from "wallets" as "w0" where "w0"."id" = '${SECRET}' limit 1 for update`,
      { operation: 'SELECT', table: 'wallets' },
    ],
    [
      `insert into "wager_transactions" ("id", "amount") values ('${SECRET}', '80.00')`,
      { operation: 'INSERT', table: 'wager_transactions' },
    ],
    [
      `update "wallets" set "balance" = '20.00', "version" = 2 where "id" = '${SECRET}'`,
      { operation: 'UPDATE', table: 'wallets' },
    ],
    [
      `insert into "wallet_ledger_entries" ("id") values ('${SECRET}')`,
      { operation: 'INSERT', table: 'wallet_ledger_entries' },
    ],
    [
      `insert into "system_ledger_entries" ("id", "amount") values ('${SECRET}', '80.00')`,
      { operation: 'INSERT', table: 'system_ledger_entries' },
    ],
    [
      `delete from "inbox_messages" where "id" = '${SECRET}'`,
      { operation: 'DELETE', table: 'inbox_messages' },
    ],
    [
      `with "due" as (select "id" from "outbox_messages" where "published_at" is null) select * from "due"`,
      { operation: 'WITH', table: 'outbox_messages' },
    ],
    [
      `select "t"."id" from "wager_transactions" as "t" left join "wallets" as "w" on "w"."id" = "t"."wallet_id"`,
      { operation: 'SELECT', table: 'wager_transactions' },
    ],
    ['start transaction isolation level read committed', { operation: 'START' }],
    ['begin', { operation: 'BEGIN' }],
    ['commit', { operation: 'COMMIT' }],
    ['rollback', { operation: 'ROLLBACK' }],
    [
      `SELECT set_config('lock_timeout', '5000', true), set_config('statement_timeout', '15000', true)`,
      { operation: 'SELECT' },
    ],
  ])('names %p', (sql, expected) => {
    expect(statementName(sql)).toEqual(expected);
  });

  it('drops a table outside the known list', () => {
    expect(statementName(`select * from "players" where "id" = '${SECRET}'`)).toEqual({
      operation: 'SELECT',
    });
    expect(statementName('select * from "public"."wallets"')).toEqual({ operation: 'SELECT' });
  });

  it('never takes a table from inside a string literal', () => {
    expect(statementName(`select 1 where "note" = 'from "wallets" join "inbox_messages"'`)).toEqual(
      { operation: 'SELECT' },
    );
    expect(statementName(`select 1 where "note" = 'from "secret"'`)).toEqual({
      operation: 'SELECT',
    });
  });

  it('calls a statement without a leading word QUERY', () => {
    expect(statementName('')).toEqual({ operation: 'QUERY' });
    expect(statementName('(select 1)')).toEqual({ operation: 'QUERY' });
    expect(statementName(`'${SECRET}'`)).toEqual({ operation: 'QUERY' });
  });

  it.each([
    'SELECT',
    'INSERT',
    'UPDATE',
    'DELETE',
    'START',
    'BEGIN',
    'COMMIT',
    'ROLLBACK',
    'SAVEPOINT',
    'RELEASE',
    'WITH',
    'SET',
    'SHOW',
  ])('keeps the known operation %p, whatever its case', (operation) => {
    expect(statementName(`  ${operation.toLowerCase()} x`)).toEqual({ operation });
    expect(statementName(`${operation} x`)).toEqual({ operation });
  });

  it('calls a statement led by any other word QUERY, never repeating that word', () => {
    for (const sql of [
      `${SECRET.replaceAll('-', '')} from "wallets"`,
      'playerSecret123 select 1',
      'truncate "wallets"',
      'vacuum',
      'explain select 1',
      'copy "wallets" to stdout',
      'listen channel',
    ]) {
      const name = statementName(sql);
      expect(name.operation).toBe('QUERY');
      expect(JSON.stringify(name)).not.toMatch(/secret|truncate|vacuum|explain|copy|listen/i);
    }
    expect(statementName(`playerSecret from "wallets" where "id" = '${SECRET}'`)).toEqual({
      operation: 'QUERY',
      table: 'wallets',
    });
  });
});

/** A Kysely connection double whose statements answer or fail as the test says. */
function fakeConnection(answer: (sql: string) => Promise<unknown> = async () => ({ rows: [] })) {
  const seen: string[] = [];
  const connection = {
    executeQuery(query: { readonly sql: string }): Promise<unknown> {
      seen.push(query.sql);
      return answer(query.sql);
    },
  };
  return { connection, seen };
}

describe('traceConnection', () => {
  let exporter: InMemorySpanExporter;
  let handle: ReturnType<typeof registerTracing> | undefined;
  const tracer = () => trace.getTracer('test');

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
  });

  afterEach(async () => {
    await handle?.shutdown();
    handle = undefined;
  });

  function register(): void {
    handle = registerTracing({ serviceName: 'test', exporter, batch: false });
  }

  it('runs a statement outside a trace untouched, without a span', async () => {
    register();
    const { connection, seen } = fakeConnection();
    await traceConnection(connection);

    await expect(connection.executeQuery({ sql: 'select 1' })).resolves.toEqual({ rows: [] });

    expect(seen).toEqual(['select 1']);
    expect(exporter.getFinishedSpans()).toEqual([]);
  });

  it('makes each statement inside a trace a CLIENT child span named after operation and table', async () => {
    register();
    const { connection, seen } = fakeConnection();
    await traceConnection(connection);
    const sql = `select "w0".* from "wallets" as "w0" where "w0"."id" = '${SECRET}' for update`;

    const parentId = await tracer().startActiveSpan('parent', async (parent) => {
      await connection.executeQuery({ sql });
      parent.end();
      return parent.spanContext().spanId;
    });

    expect(seen).toEqual([sql]);
    const statement = exporter.getFinishedSpans().find((span) => span.name !== 'parent');
    expect(statement?.name).toBe('SELECT wallets');
    expect(statement?.kind).toBe(SpanKind.CLIENT);
    expect(statement?.parentSpanContext?.spanId).toBe(parentId);
    expect(statement?.attributes).toEqual({
      'db.system.name': 'postgresql',
      'db.operation.name': 'SELECT',
      'db.collection.name': 'wallets',
    });
    expect(statement?.status.code).toBe(SpanStatusCode.UNSET);
    expect(spanText(statement as ReadableSpan)).not.toContain(SECRET);
  });

  it('leaves the table out of a statement without a known one', async () => {
    register();
    const { connection } = fakeConnection();
    await traceConnection(connection);

    await tracer().startActiveSpan('parent', async (parent) => {
      await connection.executeQuery({ sql: 'commit' });
      parent.end();
    });

    const statement = exporter.getFinishedSpans().find((span) => span.name !== 'parent');
    expect(statement?.name).toBe('COMMIT');
    expect(statement?.attributes).toEqual({
      'db.system.name': 'postgresql',
      'db.operation.name': 'COMMIT',
    });
  });

  it('marks a failed statement with its SQLSTATE, never the driver message', async () => {
    register();
    const failure = Object.assign(new Error(`invalid input syntax for type uuid: "${SECRET}"`), {
      code: '22P02',
    });
    const { connection } = fakeConnection(async () => Promise.reject(failure));
    await traceConnection(connection);

    const caught = await tracer().startActiveSpan('parent', async (parent) => {
      try {
        await connection.executeQuery({ sql: `insert into "wallets" ("id") values ('${SECRET}')` });
        return undefined;
      } catch (error) {
        return error;
      } finally {
        parent.end();
      }
    });

    expect(caught).toBe(failure);
    const statement = exporter.getFinishedSpans().find((span) => span.name !== 'parent');
    expect(statement?.name).toBe('INSERT wallets');
    expect(statement?.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(statement?.attributes['error.type']).toBe('22P02');
    expect(spanText(statement as ReadableSpan)).not.toContain(SECRET);
    expect(spanText(statement as ReadableSpan)).not.toContain('invalid input syntax');
  });

  it('marks a failure without a SQLSTATE with the error name', async () => {
    register();
    const { connection } = fakeConnection(async () => Promise.reject(new TypeError(SECRET)));
    await traceConnection(connection);

    await tracer().startActiveSpan('parent', async (parent) => {
      await connection.executeQuery({ sql: 'select 1' }).catch(() => undefined);
      parent.end();
    });

    const statement = exporter.getFinishedSpans().find((span) => span.name !== 'parent');
    expect(statement?.attributes['error.type']).toBe('TypeError');
    expect(spanText(statement as ReadableSpan)).not.toContain(SECRET);
  });

  it('makes no span inside a trace when no provider is registered', async () => {
    const { connection, seen } = fakeConnection();
    await traceConnection(connection);

    await tracer().startActiveSpan('parent', async (parent) => {
      await connection.executeQuery({ sql: 'select 1' });
      parent.end();
    });

    expect(seen).toEqual(['select 1']);
    expect(exporter.getFinishedSpans()).toEqual([]);
  });
});
