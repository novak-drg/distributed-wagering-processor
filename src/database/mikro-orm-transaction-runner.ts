import { AsyncLocalStorage } from 'node:async_hooks';
import { IsolationLevel } from '@mikro-orm/core';
import { type EntityManager, MikroORM } from '@mikro-orm/postgresql';
import { Injectable } from '@nestjs/common';
import type { TransactionRunner } from '../shared/transaction-runner.ts';
import {
  NestedTransactionError,
  TransactionRequiredError,
  toPersistenceError,
} from './persistence-errors.ts';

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

  constructor(private readonly orm: MikroORM) {}

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.activeContext() !== undefined) {
      throw new NestedTransactionError();
    }
    try {
      // READ COMMITTED explicitly: after waiting for a row lock, SELECT ... FOR UPDATE re-reads the
      // committed row instead of failing with a serialization error as REPEATABLE READ would.
      return await this.orm.em.fork().transactional(
        (em) => {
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
      // Driver errors repeat row values in their message and detail; nothing else is touched.
      throw toPersistenceError(error);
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
