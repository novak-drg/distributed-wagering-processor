import { expect } from 'bun:test';
import { WAGER_TRANSACTIONS_CONSUMER } from '../../../src/wagering/messaging/wager-transaction-message.handler.ts';
import { drainEvents, type ReceivedEvent } from '../../integration/outbox/support.ts';
import { walletBalances } from '../../integration/support/fixtures.ts';
import { pollUntil } from '../../integration/support/poll.ts';
import type { ProcessEnv } from './process-env.ts';

export interface ProviderTransaction {
  readonly providerId: string;
  readonly externalTransactionId: string;
}

export interface FinalExpectations {
  /** messageIds sent to the wager queue that must end applied exactly once (inbox processed). */
  readonly appliedMessageIds: readonly string[];
  /** Provider transactions that must exist exactly once. */
  readonly transactions: readonly ProviderTransaction[];
  /**
   * Those of `transactions` that waited for their reference before they were settled: each one
   * has its WagerTransactionPendingReference event, and the others of `transactions` have none.
   */
  readonly waitedForReference?: readonly ProviderTransaction[];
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

// ---- the events of each transaction ----------------------------------------------------------

/** The events whose aggregate is the transaction itself: one of each at most. */
const TRANSACTION_EVENTS = [
  'WagerTransactionProcessed',
  'WagerTransactionRejected',
  'WagerTransactionPendingReference',
] as const;
type TransactionEventType = (typeof TRANSACTION_EVENTS)[number];

/** The outbox events of one transaction. */
type TransactionEvents = Record<TransactionEventType, number> & {
  /** WalletBalanceChanged events of each ledger entry of the transaction, in version order. */
  WalletBalanceChanged: number[];
};

/** A transaction whose events differ from those its state demands. Ids only, nothing sensitive. */
interface WrongEvents {
  transactionId: string;
  kind: string;
  status: string;
  required: TransactionEvents;
  found: TransactionEvents;
}

interface TransactionRow {
  id: string;
  kind: string;
  status: string;
  attempts: number;
  providerId: string;
  externalTransactionId: string;
  hasReference: boolean;
}

interface EntryRow {
  walletId: string;
  transactionId: string;
  walletVersion: number;
}

interface EventRow {
  eventType: string;
  aggregateId: string;
  /** data.transactionId and data.walletVersion of the payload; null where the event has none. */
  transactionId: string | null;
  walletVersion: number | null;
}

const keyOf = (tx: ProviderTransaction): string =>
  JSON.stringify([tx.providerId, tx.externalTransactionId]);

const entryKeyOf = (walletId: string, transactionId: string, walletVersion: number): string =>
  JSON.stringify([walletId, transactionId, walletVersion]);

function isTransactionEvent(eventType: string): eventType is TransactionEventType {
  return (TRANSACTION_EVENTS as readonly string[]).includes(eventType);
}

/**
 * WagerTransactionPendingReference events a transaction must have: one if it waited for its
 * reference, none if it did not. `waited` is what the test knows; without it, the row tells a
 * wait only while it lasts or once it was retried, so a transaction with a reference settled
 * after a single wait may have one or none.
 */
function pendingReferenceEvents(
  tx: TransactionRow,
  found: number,
  waited: boolean | undefined,
): number {
  if (waited !== undefined) {
    return waited ? 1 : 0;
  }
  if (tx.status === 'PENDING_REFERENCE' || tx.status === 'FAILED' || tx.attempts > 0) {
    return 1;
  }
  return tx.hasReference ? Math.min(found, 1) : 0;
}

/**
 * Every transaction of the database has in the outbox the events its state demands, once each:
 * WagerTransactionProcessed when PROCESSED, plus one WalletBalanceChanged per ledger entry;
 * WagerTransactionRejected when REJECTED; WagerTransactionPendingReference when it waited for its
 * reference (FAILED has no event of its own). Every outbox event belongs to a transaction or to
 * a ledger entry. An OPENING may have no event at all: a wallet opened by SQL writes no outbox row.
 */
async function expectEventsOfEveryTransaction(
  env: ProcessEnv,
  expectations: FinalExpectations,
): Promise<void> {
  const transactions = await env.db.sql<TransactionRow>(
    `SELECT id, kind, status, attempts, provider_id AS "providerId",
            external_transaction_id AS "externalTransactionId",
            reference_external_transaction_id IS NOT NULL AS "hasReference"
       FROM wager_transactions`,
  );
  const entries = await env.db.sql<EntryRow>(
    `SELECT wallet_id AS "walletId", transaction_id AS "transactionId",
            wallet_version AS "walletVersion"
       FROM wallet_ledger_entries
      ORDER BY wallet_id, wallet_version`,
  );
  const events = await env.db.sql<EventRow>(
    `SELECT event_type AS "eventType", aggregate_id AS "aggregateId",
            payload->'data'->>'transactionId' AS "transactionId",
            (payload->'data'->>'walletVersion')::integer AS "walletVersion"
       FROM outbox_messages`,
  );

  const transactionIds = new Set(transactions.map((tx) => tx.id));
  const entryKeys = new Set(
    entries.map((entry) => entryKeyOf(entry.walletId, entry.transactionId, entry.walletVersion)),
  );
  const counted = new Map<string, number>();
  const count = (key: string): void => {
    counted.set(key, (counted.get(key) ?? 0) + 1);
  };
  const unmatched: { eventType: string; aggregateId: string }[] = [];
  for (const event of events) {
    if (event.eventType === 'WalletBalanceChanged') {
      // Its aggregate is the wallet: it belongs to the entry of that wallet version.
      const key = entryKeyOf(
        event.aggregateId,
        event.transactionId ?? '',
        event.walletVersion ?? -1,
      );
      if (entryKeys.has(key)) {
        count(key);
        continue;
      }
    } else if (isTransactionEvent(event.eventType) && transactionIds.has(event.aggregateId)) {
      count(JSON.stringify([event.eventType, event.aggregateId]));
      continue;
    }
    unmatched.push({ eventType: event.eventType, aggregateId: event.aggregateId });
  }

  const expected = new Set(expectations.transactions.map(keyOf));
  const waited = new Set((expectations.waitedForReference ?? []).map(keyOf));
  const wrong: WrongEvents[] = [];
  for (const tx of transactions) {
    const own = entries.filter((entry) => entry.transactionId === tx.id);
    const of = (eventType: TransactionEventType): number =>
      counted.get(JSON.stringify([eventType, tx.id])) ?? 0;
    const found: TransactionEvents = {
      WagerTransactionProcessed: of('WagerTransactionProcessed'),
      WagerTransactionRejected: of('WagerTransactionRejected'),
      WagerTransactionPendingReference: of('WagerTransactionPendingReference'),
      WalletBalanceChanged: own.map(
        (entry) =>
          counted.get(entryKeyOf(entry.walletId, entry.transactionId, entry.walletVersion)) ?? 0,
      ),
    };
    const none =
      TRANSACTION_EVENTS.every((eventType) => found[eventType] === 0) &&
      found.WalletBalanceChanged.every((events) => events === 0);
    if (tx.kind === 'OPENING' && none) {
      continue;
    }
    const key = keyOf(tx);
    const required: TransactionEvents = {
      WagerTransactionProcessed: tx.status === 'PROCESSED' ? 1 : 0,
      WagerTransactionRejected: tx.status === 'REJECTED' ? 1 : 0,
      WagerTransactionPendingReference: pendingReferenceEvents(
        tx,
        found.WagerTransactionPendingReference,
        waited.has(key) ? true : expected.has(key) ? false : undefined,
      ),
      WalletBalanceChanged: own.map(() => 1),
    };
    if (!Bun.deepEquals(found, required)) {
      wrong.push({ transactionId: tx.id, kind: tx.kind, status: tx.status, required, found });
    }
  }
  expect({ wrong, unmatched }).toEqual({ wrong: [], unmatched: [] });
}

/**
 * Waits until the outbox is published, no transaction is PENDING or PENDING_REFERENCE and the wager
 * queue has nothing visible or in flight; then checks every wallet's balance against its ledger
 * (SQL and the reconciliation endpoint of a running instance) and the expected balances, each
 * message applied once, each transaction stored once, the dead-letter queue, the events queue
 * holding exactly one message per outbox event id, the outbox holding the events each transaction's
 * state demands, once each, and that every instance wrote only JSON lines.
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
  // And the outbox holds the events of every transaction, none missing, none twice.
  await expectEventsOfEveryTransaction(env, expectations);

  for (const instance of env.started) {
    expect({ instance: instance.name, rawStdout: instance.rawStdout }).toEqual({
      instance: instance.name,
      rawStdout: [],
    });
  }

  return { wallets: walletIds.length, events: events.length };
}
