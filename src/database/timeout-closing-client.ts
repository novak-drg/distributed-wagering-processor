import { Client } from 'pg';
import { QUERY_READ_TIMEOUT_MESSAGE } from './transient-failures.ts';

/**
 * The `pg` client of the pool. When a query runs out of query_timeout, `pg` fails it but keeps the
 * connection open, so the pool would hand that silent connection to the next caller, again and
 * again until the system closes the socket. This client closes the connection instead, and the
 * pool opens a new one for the next caller.
 *
 * It covers the promise form of query(), the one kysely (MikroORM's query layer) calls; a callback
 * or a submittable query passes through unchanged.
 */
export class TimeoutClosingClient extends Client {
  override query(...args: unknown[]): unknown {
    const result = super.query(...args);
    if (!(result instanceof Promise)) {
      return result;
    }
    return result.catch((error: unknown) => {
      if (error instanceof Error && error.message === QUERY_READ_TIMEOUT_MESSAGE) {
        // end(), not stream.destroy(): it also marks the client ending, so the pool drops it now.
        void this.end();
      }
      throw error;
    });
  }
}
