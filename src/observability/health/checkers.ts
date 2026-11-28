import { GetQueueUrlCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { ConnectionConfig, MikroORM } from '@mikro-orm/postgresql';
import type { OnApplicationShutdown } from '@nestjs/common';
import { Pool } from 'pg';
import { DEFAULT_HEALTH_CHECK_TIMEOUT_MS, type DependencyChecker } from './health.service.ts';

/** How the readiness check shows in pg_stat_activity, apart from the sessions of the requests. */
export const HEALTH_APPLICATION_NAME = 'wagering-health';

/**
 * The readiness check's own pool: one connection to the database of the ORM, outside the pool of
 * the requests. Every wait on it is bounded by the check timeout: the connection, the statement on
 * the server and the answer on the client.
 */
export function healthPoolOptions(connection: ConnectionConfig, timeoutMs: number) {
  // 0 would disable every one of the three bounds.
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new RangeError('the check timeout must be an integer of at least 1 millisecond');
  }
  return {
    host: connection.host,
    port: connection.port,
    database: connection.database,
    user: connection.user,
    password: connection.password,
    max: 1,
    application_name: HEALTH_APPLICATION_NAME,
    connectionTimeoutMillis: timeoutMs,
    statement_timeout: timeoutMs,
    query_timeout: timeoutMs,
  };
}

/**
 * PostgreSQL answers `select 1` on a connection of the check's own, so requests holding every
 * connection of their pool (waiting for the locks of a few busy wallets, say) do not read as a
 * database that is down. A connection that failed a check is closed, not reused.
 */
export class PostgresChecker implements DependencyChecker, OnApplicationShutdown {
  private readonly pool: Pool;

  constructor(orm: MikroORM, timeoutMs = DEFAULT_HEALTH_CHECK_TIMEOUT_MS) {
    this.pool = new Pool(
      healthPoolOptions(orm.em.getConnection().getConnectionOptions(), timeoutMs),
    );
    // Without a listener the error of an idle connection would end the process. The pool drops
    // that connection, and the next check opens another or reports the database down.
    this.pool.on('error', () => {});
  }

  // Takes no signal: the pool's own timeouts already bound the connection, the statement and the
  // answer, and the connection of a check that fails is closed.
  async check(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('select 1');
    } catch (error) {
      client.release(true);
      throw error;
    }
    client.release();
  }

  /** After the HTTP server closed, so no check starts any more. */
  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}

/**
 * SQS is reachable and every queue the service uses exists: one GetQueueUrl each, in parallel. The
 * calls carry the check's signal, so a check that ran out of time does not leave them waiting for
 * the client's own timeout, probe after probe.
 */
export class SqsChecker implements DependencyChecker {
  constructor(
    private readonly client: SQSClient,
    private readonly queueNames: readonly string[],
  ) {}

  async check(signal: AbortSignal): Promise<void> {
    await Promise.all(
      this.queueNames.map((name) =>
        this.client.send(new GetQueueUrlCommand({ QueueName: name }), { abortSignal: signal }),
      ),
    );
  }
}
