import { describe, expect, it } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import type { Clock } from '../../shared/clock.ts';
import { DatabaseBacklogSource } from './database-backlog.source.ts';

interface Statement {
  readonly sql: string;
  readonly params: readonly unknown[] | undefined;
  readonly inTransaction: boolean;
}

/** A MikroORM whose transactional EntityManager answers the backlog query with `rows`. */
function fakeOrm(rows: readonly Record<string, unknown>[]) {
  const statements: Statement[] = [];
  let inTransaction = false;
  const em = {
    execute: async (sql: string, params?: readonly unknown[]) => {
      statements.push({ sql, params, inTransaction });
      return sql.includes('set_config') ? [{ set_config: params?.[0] }] : rows;
    },
  };
  const orm = {
    em: {
      fork: () => ({
        transactional: async <T>(work: (transactional: typeof em) => Promise<T>): Promise<T> => {
          inTransaction = true;
          try {
            return await work(em);
          } finally {
            inTransaction = false;
          }
        },
      }),
    },
  };
  return { orm: orm as unknown as MikroORM, statements };
}

const NOW = new Date('2026-11-27T12:00:10.000Z');
const clock: Clock = { now: () => new Date(NOW) };

describe('DatabaseBacklogSource', () => {
  it('bounds its one statement by a local statement_timeout, in a transaction of its own', async () => {
    const { orm, statements } = fakeOrm([
      { outboxPending: 0, oldestPendingEpochMs: null, pendingReferences: 0 },
    ]);

    await new DatabaseBacklogSource(orm, clock, 300).read();

    expect(statements).toHaveLength(2);
    expect(statements[0]).toEqual({
      sql: "SELECT set_config('statement_timeout', ?, true)",
      params: ['300'],
      inTransaction: true,
    });
    expect(statements[1]?.inTransaction).toBe(true);
    expect(statements[1]?.sql).toContain('FROM outbox_messages WHERE published_at IS NULL');
    expect(statements[1]?.sql).toContain("status = 'PENDING_REFERENCE'");
  });

  it('reads the pending outbox events, the age of the oldest by the clock, and pending references', async () => {
    const { orm } = fakeOrm([
      {
        outboxPending: 4,
        oldestPendingEpochMs: NOW.getTime() - 2_500,
        pendingReferences: 2,
      },
    ]);
    const source = new DatabaseBacklogSource(orm, clock, 1_000);

    expect(source.source).toBe('postgres');
    expect(await source.read()).toEqual([
      { name: 'outbox_pending_messages', value: 4 },
      { name: 'outbox_oldest_pending_age_seconds', value: 2.5 },
      { name: 'wager_transactions_pending_reference', value: 2 },
    ]);
  });

  it('reads an age of 0 without pending events, and never a negative one', async () => {
    for (const oldestPendingEpochMs of [null, NOW.getTime() + 1_000]) {
      const { orm } = fakeOrm([{ outboxPending: 1, oldestPendingEpochMs, pendingReferences: 0 }]);

      const readings = await new DatabaseBacklogSource(orm, clock, 1_000).read();

      expect(readings[1]).toEqual({ name: 'outbox_oldest_pending_age_seconds', value: 0 });
    }
  });

  it('rejects the read when the query returns no row', async () => {
    const { orm } = fakeOrm([]);

    await expect(new DatabaseBacklogSource(orm, clock, 1_000).read()).rejects.toThrow(
      'the backlog query returned no row',
    );
  });

  it.each([0, -1, 1.5, Number.NaN])('refuses a statement timeout of %p', (timeoutMs) => {
    const { orm } = fakeOrm([]);

    expect(() => new DatabaseBacklogSource(orm, clock, timeoutMs)).toThrow(RangeError);
  });
});
