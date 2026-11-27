import { SpanKind, SpanStatusCode, type Tracer, trace } from '@opentelemetry/api';

/** Looked up on every use, so a registration made after this module loaded is the one used. */
const tracer = (): Tracer => trace.getTracer('wagering.database');

/** The only table names a span may carry; anything else read from a statement is dropped. */
const TABLES: ReadonlySet<string> = new Set([
  'wallets',
  'wallet_ledger_entries',
  'system_ledger_entries',
  'wager_transactions',
  'inbox_messages',
  'outbox_messages',
  'schema_migrations',
]);

/** The only operations a span may carry; a statement starting with any other word is a QUERY. */
const OPERATIONS: ReadonlySet<string> = new Set([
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
]);

export interface StatementName {
  /** First keyword, upper case, when it is in the known list (SELECT, INSERT...); else QUERY. */
  readonly operation: string;
  /** The first known table after FROM, INTO, UPDATE or JOIN, when there is one. */
  readonly table?: string;
}

/**
 * Operation and table of a statement, read only from the text before its first string literal.
 * MikroORM inlines the values into the SQL, so the statement text itself is never recorded.
 */
export function statementName(sql: string): StatementName {
  const head = sql.split("'", 1)[0] ?? '';
  const keyword = (/^\s*([A-Za-z]+)/.exec(head)?.[1] ?? '').toUpperCase();
  const operation = OPERATIONS.has(keyword) ? keyword : 'QUERY';
  const table = /\b(?:from|into|update|join)\s+"([a-z_]+)"/i.exec(head)?.[1];
  return table !== undefined && TABLES.has(table) ? { operation, table } : { operation };
}

/** The part of a Kysely connection this module wraps. */
interface QueryConnection {
  executeQuery(query: { readonly sql: string }): Promise<unknown>;
}

/**
 * MikroORM's onCreateConnection hook. Inside a trace, every statement of this connection becomes a
 * CLIENT span named after its operation and table; outside a trace, it runs untouched.
 */
export async function traceConnection(connection: unknown): Promise<void> {
  const target = connection as QueryConnection;
  const original = target.executeQuery.bind(target);
  target.executeQuery = (query) => {
    if (trace.getActiveSpan() === undefined) {
      return original(query);
    }
    const { operation, table } = statementName(query.sql);
    return tracer().startActiveSpan(
      table === undefined ? operation : `${operation} ${table}`,
      {
        kind: SpanKind.CLIENT,
        attributes: {
          'db.system.name': 'postgresql',
          'db.operation.name': operation,
          ...(table === undefined ? {} : { 'db.collection.name': table }),
        },
      },
      async (span) => {
        try {
          return await original(query);
        } catch (error) {
          span.setStatus({ code: SpanStatusCode.ERROR });
          span.setAttribute('error.type', sqlState(error));
          throw error;
        } finally {
          span.end();
        }
      },
    );
  };
}

const SQLSTATE = /^[0-9A-Z]{5}$/;
const ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** The SQLSTATE of a driver error, or its name: never its message. */
function sqlState(error: unknown): string {
  const { code, name } = (typeof error === 'object' && error !== null ? error : {}) as {
    code?: unknown;
    name?: unknown;
  };
  if (typeof code === 'string' && SQLSTATE.test(code)) {
    return code;
  }
  return typeof name === 'string' && ERROR_NAME.test(name) ? name : 'Error';
}
