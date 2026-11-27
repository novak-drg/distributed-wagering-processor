import { DomainError, type TransientFailureReason } from '../shared/errors.ts';

export interface TransientFailure {
  readonly reason: TransientFailureReason;
  /** The SQLSTATE, the Node code, or one of the codes below for errors that carry none. */
  readonly code: string;
}

const REASON_BY_SQLSTATE: ReadonlyMap<string, TransientFailureReason> = new Map([
  ['40P01', 'DEADLOCK'],
  ['40001', 'SERIALIZATION_FAILURE'],
  ['55P03', 'LOCK_TIMEOUT'],
  ['57014', 'STATEMENT_TIMEOUT'],
  ['25P03', 'IDLE_IN_TRANSACTION_TIMEOUT'],
  ['57P01', 'DATABASE_UNAVAILABLE'],
  ['57P02', 'DATABASE_UNAVAILABLE'],
  ['57P03', 'DATABASE_UNAVAILABLE'],
  ['53300', 'TOO_MANY_CONNECTIONS'],
]);

const SQLSTATE = /^[0-9A-Z]{5}$/;
// SQLSTATE class 08 is "connection exception".
const CONNECTION_EXCEPTION_CLASS = '08';

const CONNECTION_NODE_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

/** The message of the error `pg` (8.23) fails a query with when query_timeout runs out. */
export const QUERY_READ_TIMEOUT_MESSAGE = 'Query read timeout';

/**
 * Errors that `pg` (8.23) and `pg-pool` (3.14) raise without a code, known only by their exact
 * message. They arrive as a plain Error, or as a DriverException with the same message when
 * MikroORM wrapped them.
 */
const FAILURE_BY_MESSAGE: ReadonlyMap<string, TransientFailure> = new Map([
  // pg-pool: every connection is checked out and none came back within connectionTimeoutMillis.
  ['timeout exceeded when trying to connect', { reason: 'POOL_EXHAUSTED', code: 'POOL_TIMEOUT' }],
  // pg-pool: a new connection did not finish its handshake within connectionTimeoutMillis.
  [
    'Connection terminated due to connection timeout',
    { reason: 'CONNECTION', code: 'CONNECTION_TIMEOUT' },
  ],
  // pg: the socket closed with no error from the server.
  ['Connection terminated unexpectedly', { reason: 'CONNECTION', code: 'CONNECTION_TERMINATED' }],
  // pg: the connection already failed (the server ended it while idle) before this query was sent.
  [
    'Client has encountered a connection error and is not queryable',
    { reason: 'CONNECTION', code: 'CONNECTION_LOST' },
  ],
  // pg: no answer within query_timeout, with the connection still open (the server or the network
  // went silent). A plain Error, or a DriverException when it failed a statement of a transaction.
  [QUERY_READ_TIMEOUT_MESSAGE, { reason: 'CONNECTION', code: 'QUERY_TIMEOUT' }],
]);

function codeOf(error: Error): string | undefined {
  const { code } = error as { code?: unknown };
  return typeof code === 'string' ? code : undefined;
}

function bySqlState(code: string): TransientFailureReason | undefined {
  if (!SQLSTATE.test(code)) {
    return undefined;
  }
  const reason = REASON_BY_SQLSTATE.get(code);
  if (reason !== undefined) {
    return reason;
  }
  return code.startsWith(CONNECTION_EXCEPTION_CLASS) ? 'CONNECTION' : undefined;
}

/**
 * The transient failure `error` stands for, or undefined when a retry would not help. Reads the
 * `code` that a MikroORM DriverException, a raw `pg` error, a PersistenceError and a Node socket
 * error all carry; errors with no code are matched by their exact library message. Domain errors
 * are never transient.
 */
export function classifyTransientFailure(error: unknown): TransientFailure | undefined {
  if (!(error instanceof Error) || error instanceof DomainError) {
    return undefined;
  }
  const code = codeOf(error);
  if (code !== undefined) {
    const reason = bySqlState(code);
    if (reason !== undefined) {
      return { reason, code };
    }
    if (CONNECTION_NODE_CODES.has(code)) {
      return { reason: 'CONNECTION', code };
    }
  }
  const byMessage = FAILURE_BY_MESSAGE.get(error.message);
  return byMessage === undefined ? undefined : { ...byMessage };
}
