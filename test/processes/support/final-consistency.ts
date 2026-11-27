import { expect } from 'bun:test';
import { WAGER_TRANSACTIONS_CONSUMER } from '../../../src/wagering/messaging/wager-transaction-message.handler.ts';
import { drainEvents, type ReceivedEvent } from '../../integration/outbox/support.ts';
import { walletBalances } from '../../integration/support/fixtures.ts';
import { pollUntil } from '../../integration/support/poll.ts';
import type { ProcessEnv } from './process-env.ts';

export interface FinalExpectations {
  /** messageIds sent to the wager queue that must end applied exactly once (inbox processed). */
  readonly appliedMessageIds: readonly string[];
  /** Provider transactions that must exist exactly once. */
  readonly transactions: readonly {
    readonly providerId: string;
    readonly externalTransactionId: string;
  }[];
  /** Expected balance by wallet id, as a decimal string with 2 places. */
  readonly balances: Readonly<Record<string, string>>;
  /** Messages expected in the dead-letter queue at the end; 0 unless given. */
  readonly deadLettered?: number;
}

export interface FinalReport {
  /** Wallets of the database checked against their ledger. */
  readonly wallets: number;
  /** Events received from the events queue so far, on this call and the earlier ones. */
  readonly events: number;
}

const QUIET_TIMEOUT_MS = 60_000;
const QUIET_INTERVAL_MS = 50;

/** The events each env's queue gave so far: the queue is drained on every call. */
const receivedEvents = new WeakMap<ProcessEnv, ReceivedEvent[]>();

interface Activity {
  unpublished: number;
  pending: number;
  visible?: number;
  notVisible?: number;
}

/** Waits until nothing is left to do: the outbox published, no transaction waiting, no message. */
async function waitForQuiet(env: ProcessEnv): Promise<void> {
  let last: Activity | undefined;
  try {
    await pollUntil(
      'the outbox published, no transaction PENDING or PENDING_REFERENCE, the wager queue empty',
      async () => {
        const [row] = await env.db.sql<Activity>(
          `SELECT (SELECT count(*)::integer FROM outbox_messages WHERE published_at IS NULL) AS unpublished,
                  (SELECT count(*)::integer FROM wager_transactions
                    WHERE status IN ('PENDING', 'PENDING_REFERENCE')) AS pending`,
        );
        if (row === undefined) {
          return undefined;
        }
        last = row;
        if (row.unpublished !== 0 || row.pending !== 0) {
          return undefined;
        }
        const counts = await env.queues.counts('queue');
        last = { ...row, ...counts };
        return counts.visible === 0 && counts.notVisible === 0 ? true : undefined;
      },
      { timeoutMs: QUIET_TIMEOUT_MS, intervalMs: QUIET_INTERVAL_MS },
    );
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; last seen: ${JSON.stringify(last)}`,
    );
  }
}

/**
 * Waits until the outbox is published, no transaction is PENDING or PENDING_REFERENCE and the wager
 * queue has nothing visible or in flight; then checks every wallet's balance against its ledger
 * (SQL and the reconciliation endpoint of a running instance) and the expected balances, each
 * message applied once, each transaction stored once, the dead-letter queue, the events queue
 * holding exactly one message per outbox event id, and that every instance wrote only JSON lines.
 *
 * The events queue is drained (received and deleted) on every call, and the events of the earlier
 * calls on the same env count too, so each scenario of a file can end with it.
 */
export async function expectFinalConsistency(
  env: ProcessEnv,
  expectations: FinalExpectations,
): Promise<FinalReport> {
  const { db, queues } = env;
  await waitForQuiet(env);

  // The section 13 invariant on every wallet of the database.
  const live = [...env.instances.values()].find((instance) => instance.running);
  if (live === undefined) {
    throw new Error('no instance is running to reconcile the wallets');
  }
  const api = env.api(live.name);
  const walletIds = (await db.sql<{ id: string }>('SELECT id FROM wallets ORDER BY id')).map(
    (row) => row.id,
  );
  for (const walletId of walletIds) {
    const { stored, reconstructed } = await walletBalances(db, walletId);
    expect({ walletId, stored }).toEqual({ walletId, stored: reconstructed });
    const reconciliation = await api.post(`/wallets/${walletId}/reconciliation`);
    expect({
      walletId,
      status: reconciliation.status,
      consistent: reconciliation.body.consistent,
    }).toEqual({
      walletId,
      status: 200,
      consistent: true,
    });
    const expected = expectations.balances[walletId];
    if (expected !== undefined) {
      expect({ walletId, stored }).toEqual({ walletId, stored: expected });
    }
  }
  const unknownWallets = Object.keys(expectations.balances).filter(
    (walletId) => !walletIds.includes(walletId),
  );
  expect(unknownWallets).toEqual([]);

  // Each expected message applied once, each expected transaction stored once.
  const messageIds = expectations.appliedMessageIds;
  if (messageIds.length > 0) {
    const rows = await db.sql<{ message_id: string }>(
      `SELECT message_id FROM inbox_messages
        WHERE consumer_name = ? AND processed_at IS NOT NULL
          AND message_id IN (${messageIds.map(() => '?').join(', ')})`,
      [WAGER_TRANSACTIONS_CONSUMER, ...messageIds],
    );
    const processed = new Set(rows.map((row) => row.message_id));
    expect(messageIds.filter((messageId) => !processed.has(messageId))).toEqual([]);
  }
  const { transactions } = expectations;
  if (transactions.length > 0) {
    const rows = await db.sql<{ provider_id: string; external_transaction_id: string }>(
      `SELECT provider_id, external_transaction_id FROM wager_transactions
        WHERE (provider_id, external_transaction_id) IN (${transactions.map(() => '(?, ?)').join(', ')})`,
      transactions.flatMap((tx) => [tx.providerId, tx.externalTransactionId]),
    );
    const notOnce = transactions
      .map((tx) => ({
        ...tx,
        stored: rows.filter(
          (row) =>
            row.provider_id === tx.providerId &&
            row.external_transaction_id === tx.externalTransactionId,
        ).length,
      }))
      .filter((tx) => tx.stored !== 1);
    expect(notOnce).toEqual([]);
  }

  expect(await queues.counts('dlq')).toEqual({
    visible: expectations.deadLettered ?? 0,
    notVisible: 0,
  });

  // Every outbox event exactly once on the events queue, and nothing else.
  const events = receivedEvents.get(env) ?? [];
  events.push(...(await drainEvents(queues)));
  receivedEvents.set(env, events);
  const outboxIds = (await db.sql<{ id: string }>('SELECT id FROM outbox_messages')).map(
    (row) => row.id,
  );
  expect(events.map((event) => event.body.eventId).sort()).toEqual(outboxIds.sort());

  for (const instance of env.started) {
    expect({ instance: instance.name, rawStdout: instance.rawStdout }).toEqual({
      instance: instance.name,
      rawStdout: [],
    });
  }

  return { wallets: walletIds.length, events: events.length };
}
