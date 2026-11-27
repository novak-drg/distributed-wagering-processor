import type { ApiClient } from '../../integration/api/support.ts';
import type { TestDatabase } from '../../integration/support/database.ts';
import type { CheckResult } from './report.ts';

// Correctness after the load: the invariants every repetition must keep, and the pieces of the
// client oracle (what the client was answered against what the database holds). SQL compares the
// amounts; only counts, booleans, ids and decimal text come back.

/** The wallets of one repetition, or every wallet of the database. */
export type WalletScope = readonly string[] | 'all';

/** Wallet ids quoted in a detail, at most this many. */
const IDS_IN_DETAIL = 5;
/** Requests in flight at once when the checks call the API. */
const API_PARALLELISM = 8;

/** `column IN (?, ...)` for a list of wallets, TRUE for all of them. */
function scoped(column: string, scope: WalletScope): { where: string; params: string[] } {
  if (scope === 'all') {
    return { where: 'TRUE', params: [] };
  }
  if (scope.length === 0) {
    return { where: 'FALSE', params: [] };
  }
  return { where: `${column} IN (${scope.map(() => '?').join(', ')})`, params: [...scope] };
}

/** ", e.g. <id>, <id>" for the first ids of a list; empty for none. */
export function someIds(ids: readonly string[]): string {
  if (ids.length === 0) {
    return '';
  }
  const shown = ids.slice(0, IDS_IN_DETAIL).join(', ');
  return ids.length > IDS_IN_DETAIL ? `, e.g. ${shown}, ...` : `, e.g. ${shown}`;
}

/** Runs `work` over `items`, at most `limit` at a time, keeping the order of the results. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runner = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await work(items[index] as T, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runner));
  return results;
}

async function count(db: TestDatabase, query: string, params: readonly unknown[]): Promise<number> {
  const [row] = await db.sql<{ count: number }>(query, params);
  if (row === undefined) {
    throw new Error('a count returned no row');
  }
  return row.count;
}

async function walletCount(db: TestDatabase, scope: WalletScope): Promise<number> {
  const { where, params } = scoped('id', scope);
  return count(db, `SELECT count(*)::integer AS count FROM wallets WHERE ${where}`, params);
}

/** wallets.balance equals the signed sum of the wallet's ledger entries (section 13 invariant). */
export async function balanceEqualsLedger(
  db: TestDatabase,
  scope: WalletScope,
): Promise<CheckResult> {
  const wallets = scoped('w.id', scope);
  const entries = scoped('wallet_id', scope);
  const differ = await db.sql<{ id: string }>(
    `SELECT w.id
       FROM wallets w
       LEFT JOIN (SELECT wallet_id, SUM(CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END) AS total
                    FROM wallet_ledger_entries WHERE ${entries.where} GROUP BY wallet_id) l
         ON l.wallet_id = w.id
      WHERE ${wallets.where} AND w.balance <> COALESCE(l.total, 0)
      ORDER BY w.id`,
    [...entries.params, ...wallets.params],
  );
  const checked = await walletCount(db, scope);
  return {
    name: 'balance equals ledger',
    passed: differ.length === 0,
    detail: `${checked} wallets, ${differ.length} differ${someIds(differ.map((row) => row.id))}`,
  };
}

/**
 * The ledger chain has no gap: versions continuous from 1 or 2 (a wallet opened empty has no entry
 * at version 1), the first balance_before 0.00, each balance_before equal to the previous
 * balance_after, and the last entry equal to the wallet's balance and version. A wallet without
 * entries holds 0.00 at version 1.
 */
export async function ledgerChainUnbroken(
  db: TestDatabase,
  scope: WalletScope,
): Promise<CheckResult> {
  const wallets = scoped('w.id', scope);
  const entries = scoped('wallet_id', scope);
  const broken = await db.sql<{ id: string }>(
    `WITH e AS (
       SELECT wallet_id, wallet_version, balance_before, balance_after,
              lag(wallet_version) OVER chain AS previous_version,
              lag(balance_after) OVER chain AS previous_after,
              row_number() OVER chain AS position
         FROM wallet_ledger_entries
        WHERE ${entries.where}
       WINDOW chain AS (PARTITION BY wallet_id ORDER BY wallet_version)
     ), gaps AS (
       SELECT wallet_id, count(*) AS gaps
         FROM e
        WHERE (position = 1 AND (balance_before <> 0 OR wallet_version NOT IN (1, 2)))
           OR (position > 1 AND (wallet_version <> previous_version + 1 OR balance_before <> previous_after))
        GROUP BY wallet_id
     ), last AS (
       SELECT DISTINCT ON (wallet_id) wallet_id, wallet_version, balance_after
         FROM e ORDER BY wallet_id, wallet_version DESC
     )
     SELECT w.id
       FROM wallets w
       LEFT JOIN gaps g ON g.wallet_id = w.id
       LEFT JOIN last l ON l.wallet_id = w.id
      WHERE ${wallets.where}
        AND (g.gaps IS NOT NULL
             OR (l.wallet_id IS NULL AND (w.balance <> 0 OR w.version <> 1))
             OR (l.wallet_id IS NOT NULL AND (l.wallet_version <> w.version OR l.balance_after <> w.balance)))
      ORDER BY w.id`,
    [...entries.params, ...wallets.params],
  );
  const checked = await walletCount(db, scope);
  return {
    name: 'ledger chain unbroken',
    passed: broken.length === 0,
    detail: `${checked} wallets, ${broken.length} broken${someIds(broken.map((row) => row.id))}`,
  };
}

/** POST /wallets/:id/reconciliation answers 200 with consistent: true for every wallet. */
export async function reconciliationAgrees(
  api: ApiClient,
  walletIds: readonly string[],
): Promise<CheckResult> {
  const answers = await mapLimit(walletIds, API_PARALLELISM, async (walletId) => {
    const response = await api.post(`/wallets/${walletId}/reconciliation`);
    return response.status === 200 && response.body.consistent === true;
  });
  const disagree = walletIds.filter((_, index) => !answers[index]);
  return {
    name: 'reconciliation consistent',
    passed: disagree.length === 0,
    detail: `${walletIds.length} wallets, ${disagree.length} not consistent${someIds(disagree)}`,
  };
}

/** Every PROCESSED transaction other than a LOSS has exactly one ledger entry; no other has any. */
export async function oneEntryPerAppliedTransaction(
  db: TestDatabase,
  scope: WalletScope,
): Promise<CheckResult> {
  const { where, params } = scoped('t.wallet_id', scope);
  const [row] = await db.sql<{
    transactions: number;
    appliedWrong: number;
    otherWithEntries: number;
  }>(
    `SELECT count(*)::integer AS transactions,
            count(*) FILTER (WHERE t.status = 'PROCESSED' AND t.kind <> 'LOSS'
                               AND COALESCE(e.entries, 0) <> 1)::integer AS "appliedWrong",
            count(*) FILTER (WHERE NOT (t.status = 'PROCESSED' AND t.kind <> 'LOSS')
                               AND COALESCE(e.entries, 0) > 0)::integer AS "otherWithEntries"
       FROM wager_transactions t
       LEFT JOIN (SELECT transaction_id, count(*) AS entries
                    FROM wallet_ledger_entries GROUP BY transaction_id) e
         ON e.transaction_id = t.id
      WHERE ${where}`,
    params,
  );
  if (row === undefined) {
    throw new Error('the entry count returned no row');
  }
  return {
    name: 'one ledger entry per applied transaction',
    passed: row.appliedWrong === 0 && row.otherWithEntries === 0,
    detail: `${row.transactions} transactions, ${row.appliedWrong} applied without exactly one entry, ${row.otherWithEntries} not applied with entries`,
  };
}

/**
 * The DEBIT entries of each wallet are as many as its debiting PROCESSED transactions: every BET,
 * and every ROLLBACK of a WIN or REFUND. And each provider transaction and each key is stored once.
 */
export async function noDuplicatedDebit(
  db: TestDatabase,
  scope: WalletScope,
): Promise<CheckResult> {
  const wallets = scoped('w.id', scope);
  const entries = scoped('wallet_id', scope);
  const transactions = scoped('t.wallet_id', scope);
  const differ = await db.sql<{ id: string }>(
    `SELECT w.id
       FROM wallets w
       LEFT JOIN (SELECT wallet_id, count(*) AS debits
                    FROM wallet_ledger_entries
                   WHERE direction = 'DEBIT' AND ${entries.where}
                   GROUP BY wallet_id) d ON d.wallet_id = w.id
       LEFT JOIN (SELECT t.wallet_id, count(*) AS debiting
                    FROM wager_transactions t
                    LEFT JOIN wager_transactions r ON r.id = t.reference_transaction_id
                   WHERE t.status = 'PROCESSED' AND ${transactions.where}
                     AND (t.kind = 'BET' OR (t.kind = 'ROLLBACK' AND r.kind IN ('WIN', 'REFUND')))
                   GROUP BY t.wallet_id) b ON b.wallet_id = w.id
      WHERE ${wallets.where} AND COALESCE(d.debits, 0) <> COALESCE(b.debiting, 0)
      ORDER BY w.id`,
    [...entries.params, ...transactions.params, ...wallets.params],
  );
  const [row] = await db.sql<{ repeatedExternal: number; repeatedKeys: number }>(
    `SELECT (count(*) - count(DISTINCT (t.provider_id, t.external_transaction_id)))::integer AS "repeatedExternal",
            (count(*) - count(DISTINCT t.idempotency_key))::integer AS "repeatedKeys"
       FROM wager_transactions t WHERE ${transactions.where}`,
    transactions.params,
  );
  if (row === undefined) {
    throw new Error('the duplicate count returned no row');
  }
  return {
    name: 'no duplicated debit',
    passed: differ.length === 0 && row.repeatedExternal === 0 && row.repeatedKeys === 0,
    detail: `${differ.length} wallets with debits unlike their debiting transactions${someIds(differ.map((r) => r.id))}; ${row.repeatedExternal} provider transactions and ${row.repeatedKeys} keys stored more than once`,
  };
}

/** No ledger entry and no wallet ever below zero. */
export async function noNegativeBalance(
  db: TestDatabase,
  scope: WalletScope,
): Promise<CheckResult> {
  const entries = scoped('wallet_id', scope);
  const wallets = scoped('id', scope);
  const negative = await db.sql<{ id: string }>(
    `SELECT DISTINCT wallet_id AS id FROM wallet_ledger_entries
      WHERE ${entries.where} AND (balance_after < 0 OR balance_before < 0)
     UNION
     SELECT id FROM wallets WHERE ${wallets.where} AND balance < 0
     ORDER BY id`,
    [...entries.params, ...wallets.params],
  );
  return {
    name: 'no negative balance',
    passed: negative.length === 0,
    detail: `${negative.length} wallets went below zero${someIds(negative.map((row) => row.id))}`,
  };
}

/** No outbox row is left unpublished, in the whole database. */
export async function outboxPublished(db: TestDatabase): Promise<CheckResult> {
  const unpublished = await count(
    db,
    'SELECT count(*)::integer AS count FROM outbox_messages WHERE published_at IS NULL',
    [],
  );
  const total = await count(db, 'SELECT count(*)::integer AS count FROM outbox_messages', []);
  return {
    name: 'outbox published',
    passed: unpublished === 0,
    detail: `${total} outbox rows, ${unpublished} unpublished`,
  };
}

/** pg_stat_database.deadlocks did not grow. */
export function noDeadlock(deadlocks: number): CheckResult {
  return { name: 'no deadlock', passed: deadlocks === 0, detail: `${deadlocks} deadlocks` };
}

export interface InvariantOptions {
  /** Reconciles every wallet of the scope through the API; skipped without it. */
  readonly api?: ApiClient;
  /** Growth of pg_stat_database.deadlocks over what is checked. */
  readonly deadlocks: number;
}

/** The invariants every repetition keeps, on the wallets of `scope`. */
export async function invariantChecks(
  db: TestDatabase,
  scope: WalletScope,
  options: InvariantOptions,
): Promise<CheckResult[]> {
  const checks = [await balanceEqualsLedger(db, scope), await ledgerChainUnbroken(db, scope)];
  if (options.api !== undefined) {
    const walletIds =
      scope === 'all'
        ? (await db.sql<{ id: string }>('SELECT id FROM wallets ORDER BY id')).map((row) => row.id)
        : scope;
    checks.push(await reconciliationAgrees(options.api, walletIds));
  }
  checks.push(
    await oneEntryPerAppliedTransaction(db, scope),
    await noDuplicatedDebit(db, scope),
    await noNegativeBalance(db, scope),
    await outboxPublished(db),
    noDeadlock(options.deadlocks),
  );
  return checks;
}

/**
 * The checks of the whole database at the end of the run, when no instance is left to answer the
 * API: the invariants over every wallet, nothing left PENDING or PENDING_REFERENCE and every inbox
 * message processed.
 */
export async function finalChecks(db: TestDatabase, deadlocks: number): Promise<CheckResult[]> {
  const checks = await invariantChecks(db, 'all', { deadlocks });
  const pending = await count(
    db,
    `SELECT count(*)::integer AS count FROM wager_transactions
      WHERE status IN ('PENDING', 'PENDING_REFERENCE')`,
    [],
  );
  checks.push({
    name: 'nothing left pending',
    passed: pending === 0,
    detail: `${pending} transactions PENDING or PENDING_REFERENCE`,
  });
  const unprocessed = await count(
    db,
    'SELECT count(*)::integer AS count FROM inbox_messages WHERE processed_at IS NULL',
    [],
  );
  const inbox = await count(db, 'SELECT count(*)::integer AS count FROM inbox_messages', []);
  checks.push({
    name: 'inbox processed',
    passed: unprocessed === 0,
    detail: `${inbox} inbox messages, ${unprocessed} not processed`,
  });
  return checks;
}

// ---- the client oracle -------------------------------------------------------------------------

/** Statuses whose answer tells the outcome; any other leaves it unknown until it is looked up. */
export const KNOWN_OUTCOME_STATUSES: ReadonlySet<number> = new Set([200, 202, 409, 422]);

/** One answer the client got for one submission. */
export interface ClientAnswer {
  readonly key: string;
  readonly externalTransactionId: string;
  /** HTTP status; 0 when no response came. */
  readonly status: number;
  /** From a transaction result body (200, 202, 422). */
  readonly transactionId?: string;
  readonly transactionStatus?: string;
  readonly failureCode?: string;
}

/** A provider transaction of the database (OPENING left out), as the oracle compares it. */
export interface StoredTransaction {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly externalTransactionId: string;
  readonly walletId: string;
  readonly kind: string;
  readonly status: string;
  readonly failureCode: string | null;
  /** Decimal text with 2 places. */
  readonly amount: string;
}

/** The provider transactions of these wallets. */
export async function storedTransactionsOf(
  db: TestDatabase,
  walletIds: readonly string[],
): Promise<StoredTransaction[]> {
  const { where, params } = scoped('wallet_id', walletIds);
  return db.sql<StoredTransaction>(
    `SELECT id, idempotency_key AS "idempotencyKey",
            external_transaction_id AS "externalTransactionId", wallet_id AS "walletId",
            kind, status, failure_code AS "failureCode", amount::text AS amount
       FROM wager_transactions
      WHERE kind <> 'OPENING' AND ${where}`,
    params,
  );
}

/** wallets.balance of each wallet, as decimal text with 2 places. */
export async function storedBalances(
  db: TestDatabase,
  walletIds: readonly string[],
): Promise<Map<string, string>> {
  const { where, params } = scoped('id', walletIds);
  const rows = await db.sql<{ id: string; balance: string }>(
    `SELECT id, balance::text AS balance FROM wallets WHERE ${where}`,
    params,
  );
  return new Map(rows.map((row) => [row.id, row.balance]));
}

/** What looking up an unknown outcome found. */
export type ResolvedOutcome =
  | { readonly found: false }
  | {
      readonly found: true;
      readonly transactionId: string;
      readonly status: string;
      readonly failureCode?: string;
    }
  /** The lookup itself did not answer 200 or 404. */
  | { readonly found: 'unknown'; readonly httpStatus: number };

/**
 * Looks up each provider transaction by GET /providers/:providerId/wagering/transactions/:id, the
 * way a provider resolves an answer it never got: 404 means never applied.
 */
export async function resolveOutcomes(
  api: ApiClient,
  providerId: string,
  externalTransactionIds: readonly string[],
): Promise<Map<string, ResolvedOutcome>> {
  const resolved = await mapLimit(
    externalTransactionIds,
    API_PARALLELISM,
    async (externalId): Promise<ResolvedOutcome> => {
      try {
        const response = await api.get(
          `/providers/${encodeURIComponent(providerId)}/wagering/transactions/${encodeURIComponent(externalId)}`,
        );
        if (response.status === 404) {
          return { found: false } as const;
        }
        if (response.status !== 200) {
          return { found: 'unknown', httpStatus: response.status } as const;
        }
        const { transactionId, status, failureCode } = response.body;
        return {
          found: true,
          transactionId: String(transactionId),
          status: String(status),
          ...(typeof failureCode === 'string' ? { failureCode } : {}),
        } as const;
      } catch {
        return { found: 'unknown', httpStatus: 0 } as const;
      }
    },
  );
  return new Map(
    externalTransactionIds.map((externalId, index): [string, ResolvedOutcome] => [
      externalId,
      resolved[index] ?? { found: 'unknown', httpStatus: 0 },
    ]),
  );
}

/** The outcome of each answer: its own when known, the lookup's otherwise. */
export function settledStatus(
  answer: ClientAnswer,
  resolved: ReadonlyMap<string, ResolvedOutcome>,
): string | 'NOT_APPLIED' | 'UNRESOLVED' {
  if (KNOWN_OUTCOME_STATUSES.has(answer.status)) {
    return answer.transactionStatus ?? 'NOT_APPLIED';
  }
  const outcome = resolved.get(answer.externalTransactionId);
  if (outcome === undefined || outcome.found === 'unknown') {
    return 'UNRESOLVED';
  }
  return outcome.found ? outcome.status : 'NOT_APPLIED';
}

/** Every unknown answer was resolved by its lookup. */
export function unknownOutcomesResolved(
  answers: readonly ClientAnswer[],
  resolved: ReadonlyMap<string, ResolvedOutcome>,
): CheckResult {
  const unknown = answers.filter((answer) => !KNOWN_OUTCOME_STATUSES.has(answer.status));
  let applied = 0;
  let notApplied = 0;
  let unresolved = 0;
  for (const answer of unknown) {
    const outcome = resolved.get(answer.externalTransactionId);
    if (outcome === undefined || outcome.found === 'unknown') {
      unresolved += 1;
    } else if (outcome.found) {
      applied += 1;
    } else {
      notApplied += 1;
    }
  }
  return {
    name: 'unknown outcomes resolved',
    passed: unresolved === 0,
    detail: `${unknown.length} answers without a known outcome: ${applied} stored, ${notApplied} never stored, ${unresolved} unresolved`,
  };
}

/**
 * Each answer of a transaction result (200, 202, 422) matches the transaction stored under its key:
 * same transactionId, status and failureCode. An unknown answer that its lookup found matches the
 * same way. 409 answers are left to the scenario, which knows what the key was first used for.
 */
export function answersMatchDatabase(
  answers: readonly ClientAnswer[],
  stored: readonly StoredTransaction[],
  resolved: ReadonlyMap<string, ResolvedOutcome>,
): CheckResult {
  const byKey = new Map(stored.map((transaction) => [transaction.idempotencyKey, transaction]));
  let compared = 0;
  let differ = 0;
  for (const answer of answers) {
    let expected: { transactionId?: string; status?: string; failureCode?: string } | undefined;
    if (answer.status === 200 || answer.status === 202 || answer.status === 422) {
      expected = {
        transactionId: answer.transactionId,
        status: answer.transactionStatus,
        failureCode: answer.failureCode,
      };
    } else if (!KNOWN_OUTCOME_STATUSES.has(answer.status)) {
      const outcome = resolved.get(answer.externalTransactionId);
      if (outcome?.found === true) {
        expected = outcome;
      }
      if (outcome?.found === false && byKey.has(answer.key)) {
        // The lookup said never applied, yet the key is stored.
        compared += 1;
        differ += 1;
      }
    }
    if (expected === undefined) {
      continue;
    }
    compared += 1;
    const row = byKey.get(answer.key);
    if (
      row === undefined ||
      row.id !== expected.transactionId ||
      row.status !== expected.status ||
      (row.failureCode ?? undefined) !== expected.failureCode
    ) {
      differ += 1;
    }
  }
  return {
    name: 'answers match the database',
    passed: differ === 0,
    detail: `${compared} answers compared, ${differ} differ`,
  };
}

/** Every stored provider transaction of the wallets has a key the client sent. */
export function noTransactionNotSent(
  sentKeys: ReadonlySet<string>,
  stored: readonly StoredTransaction[],
): CheckResult {
  const strangers = stored.filter((transaction) => !sentKeys.has(transaction.idempotencyKey));
  return {
    name: 'no transaction the client did not send',
    passed: strangers.length === 0,
    detail: `${stored.length} stored, ${strangers.length} not sent${someIds(strangers.map((t) => t.id))}`,
  };
}

/** The stored balance of each wallet equals the one the client's own sums expect. */
export function balancesMatchClient(
  expected: ReadonlyMap<string, string>,
  stored: ReadonlyMap<string, string>,
): CheckResult {
  const differ = [...expected].filter(([walletId, balance]) => stored.get(walletId) !== balance);
  return {
    name: "balances equal the client's sums",
    passed: differ.length === 0 && expected.size > 0,
    detail: `${expected.size} wallets, ${differ.length} differ${someIds(differ.map(([walletId]) => walletId))}`,
  };
}
