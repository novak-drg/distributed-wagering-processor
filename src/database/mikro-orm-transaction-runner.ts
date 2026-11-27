import { AsyncLocalStorage } from 'node:async_hooks';
import { IsolationLevel } from '@mikro-orm/core';
import { type EntityManager, MikroORM } from '@mikro-orm/postgresql';
import { Inject, Injectable } from '@nestjs/common';
import { SpanKind, SpanStatusCode, type Tracer, trace } from '@opentelemetry/api';
import { PersistenceError, TransientFailureError } from '../shared/errors.ts';
import type { TransactionRunner } from '../shared/transaction-runner.ts';
import {
  NestedTransactionError,
  TransactionRequiredError,
  toPersistenceError,
} from './persistence-errors.ts';
import { classifyTransientFailure } from './transient-failures.ts';

/** Timeouts applied to every transaction of the runner, in milliseconds. */
export interface TransactionRunnerOptions {
  /** How long a statement waits for a row lock (`lock_timeout`). */
  readonly lockTimeoutMs: number;
  /** How long one statement may run (`statement_timeout`). */
  readonly statementTimeoutMs: number;
  /** How long the transaction may sit idle between statements (`idle_in_transaction_session_timeout`). */
  readonly idleInTransactionTimeoutMs: number;
}

export const TRANSACTION_RUNNER_OPTIONS = Symbol('TransactionRunnerOptions');

/** Looked up on every use, so a registration made after this module loaded is the one used. */
const tracer = (): Tracer => trace.getTracer('wagering.database');

/**
 * A wallet lock is only held for the few milliseconds of one operation, so 5 s of waiting means
 * something is wrong. The statement timeout is longer than the lock timeout, so a lock wait fails
 * as LOCK_TIMEOUT and not as STATEMENT_TIMEOUT.
 */
export const DEFAULT_TRANSACTION_RUNNER_OPTIONS: TransactionRunnerOptions = {
  lockTimeoutMs: 5_000,
  statementTimeoutMs: 15_000,
  idleInTransactionTimeoutMs: 30_000,
};

// is_local = true: the settings end with the transaction and never stay on the pooled connection.
const SET_TIMEOUTS_SQL = `SELECT set_config('lock_timeout', ?, true),
       set_config('statement_timeout', ?, true),
       set_config('idle_in_transaction_session_timeout', ?, true)`;

/** The three timeouts as set_config arguments; a value of 0 would disable a timeout, so none is. */
function timeoutArguments(options: TransactionRunnerOptions): readonly string[] {
  const values = [
    options.lockTimeoutMs,
    options.statementTimeoutMs,
    options.idleInTransactionTimeoutMs,
  ];
  for (const value of values) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError('transaction timeouts must be integers of at least 1 millisecond');
    }
  }
  return values.map(String);
}

interface TransactionContext {
  readonly em: EntityManager;
  /** False once `run` has left its work: the transaction is committing or already over. */
  active: boolean;
}

/**
 * TransactionRunner over EntityManager.transactional(). The transaction's EntityManager lives in
 * an AsyncLocalStorage, so repositories reach it without passing it around.
 */
@Injectable()
export class MikroOrmTransactionRunner implements TransactionRunner {
  private readonly storage = new AsyncLocalStorage<TransactionContext>();
  private readonly timeouts: readonly string[];

  constructor(
    private readonly orm: MikroORM,
    @Inject(TRANSACTION_RUNNER_OPTIONS)
    options: TransactionRunnerOptions = DEFAULT_TRANSACTION_RUNNER_OPTIONS,
  ) {
    this.timeouts = timeoutArguments(options);
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.activeContext() !== undefined) {
      throw new NestedTransactionError();
    }
    // Only inside a trace: the workers' idle passes would otherwise start a trace each.
    if (trace.getActiveSpan() === undefined) {
      return this.transaction(work);
    }
    // Ends after COMMIT or the failure, so its duration is the whole transaction's.
    return tracer().startActiveSpan('db transaction', { kind: SpanKind.INTERNAL }, async (span) => {
      try {
        return await this.transaction(work);
      } catch (error) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        span.setAttribute('error.type', errorType(error));
        throw error;
      } finally {
        span.end();
      }
    });
  }

  private async transaction<T>(work: () => Promise<T>): Promise<T> {
    try {
      // READ COMMITTED explicitly: after waiting for a row lock, SELECT ... FOR UPDATE re-reads the
      // committed row instead of failing with a serialization error as REPEATABLE READ would.
      return await this.orm.em.fork().transactional(
        async (em) => {
          // The first statement of every transaction, in one round trip.
          await em.execute(SET_TIMEOUTS_SQL, [...this.timeouts]);
          const context: TransactionContext = { em, active: true };
          return this.storage.run(context, async () => {
            try {
              return await work();
            } finally {
              // Work started here without await keeps this context after run returns; marking it
              // inactive makes such work see no transaction instead of a finished one.
              context.active = false;
            }
          });
        },
        { isolationLevel: IsolationLevel.READ_COMMITTED },
      );
    } catch (error) {
      throw translateRunError(error);
    }
  }

  /** The current transaction's EntityManager, or a throwaway fork for a single auto-commit read. */
  entityManager(): EntityManager {
    return this.activeContext()?.em ?? this.orm.em.fork();
  }

  /** The current transaction's EntityManager; throws TransactionRequiredError outside `run`. */
  transactionalEntityManager(): EntityManager {
    const context = this.activeContext();
    if (context === undefined) {
      throw new TransactionRequiredError();
    }
    return context.em;
  }

  private activeContext(): TransactionContext | undefined {
    const context = this.storage.getStore();
    return context?.active === true ? context : undefined;
  }
}

/**
 * What leaves `run`: a failure a retry can overcome becomes a TransientFailureError; any other
 * driver error becomes a PersistenceError, because driver errors repeat row values in their message
 * and detail; anything else (domain, typed, programming errors) leaves as the same object.
 */
function translateRunError(error: unknown): unknown {
  if (error instanceof TransientFailureError) {
    return error;
  }
  const transient = classifyTransientFailure(error);
  if (transient !== undefined) {
    return new TransientFailureError(transient.reason, transient.code);
  }
  return toPersistenceError(error);
}

const ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** What left `run` as a code: the transient reason, the SQLSTATE or the name; never the message. */
function errorType(error: unknown): string {
  if (error instanceof TransientFailureError) {
    return error.reason;
  }
  if (error instanceof PersistenceError) {
    return error.code;
  }
  const name = error instanceof Error ? error.name : undefined;
  return name !== undefined && ERROR_NAME.test(name) ? name : 'Error';
}
