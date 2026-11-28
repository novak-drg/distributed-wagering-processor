import { expect } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import { pollUntil } from './poll.ts';

// Probes of a wallet row lock that a session of the test holds. They run on `observer`, an ORM of
// their own, so they never queue behind the runs they watch.

/** SQLSTATE of FOR UPDATE NOWAIT on a row another session holds. */
export const LOCK_NOT_AVAILABLE = '55P03';

/** Whether PostgreSQL shows a session of this database blocked by `holder`. */
export async function blockedBy(observer: MikroORM, holder: number): Promise<boolean> {
  const rows = await observer.em.fork().execute<{ pid: number }[]>(
    `SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND ?::integer = ANY(pg_blocking_pids(pid))`,
    [holder],
  );
  return rows.length > 0;
}

/** Awaits `running`, failing as soon as a session is seen blocked by `holder` before it settles. */
export async function settledWithoutWaiting<T>(
  observer: MikroORM,
  holder: number,
  running: Promise<T>,
): Promise<T> {
  let settled = false;
  running.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  const seen = await pollUntil(
    `the run settled, or a session blocked by backend ${holder}`,
    async () => {
      if (settled) {
        return 'settled';
      }
      return (await blockedBy(observer, holder)) ? 'waited for the wallet lock' : undefined;
    },
    { timeoutMs: 20_000, intervalMs: 5 },
  );
  expect(seen).toBe('settled');
  return running;
}

/** The lock state of the wallet row as another session finds it, without waiting. */
export async function lockState(observer: MikroORM, walletId: string): Promise<string> {
  try {
    await observer.em
      .fork()
      .execute('SELECT id FROM wallets WHERE id = ? FOR UPDATE NOWAIT', [walletId]);
    return 'acquired';
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : 'unknown';
  }
}
