import type { EntityDictionary } from '@mikro-orm/core';
import { Injectable } from '@nestjs/common';
import { MikroOrmTransactionRunner } from '../../../database/mikro-orm-transaction-runner.ts';
import { isUniqueViolation, toPersistenceError } from '../../../database/persistence-errors.ts';
import { assertTextArgument } from '../../../database/storable-text.ts';
import {
  ConcurrentModificationError,
  type DuplicateTransactionConflict,
  DuplicateTransactionError,
} from '../../../shared/errors.ts';
import { isStorableText } from '../../../shared/storable-text.ts';
import { isUuid } from '../../../shared/uuid.ts';
import {
  NO_SETTLEMENTS,
  type ReversalState,
  type UnreversedSettlements,
} from '../../domain/reference-policy.ts';
import type { WagerTransaction } from '../../domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../domain/wager-transaction-kind.ts';
import type {
  DuePendingReferencesFilter,
  WagerTransactionRepository,
} from '../../domain/wager-transaction-repository.ts';
import { WagerTransactionStatus } from '../../domain/wager-transaction-status.ts';
import { wagerTransactionFromRow, wagerTransactionToRow } from './wager-transaction.mapper.ts';
import { WagerTransactionRecord, type WagerTransactionRow } from './wager-transaction.record.ts';

const SINGLE_REVERSAL_KEY = 'wager_transactions_single_reversal_key';

const CONFLICT_BY_CONSTRAINT: ReadonlyArray<readonly [string, DuplicateTransactionConflict]> = [
  ['wager_transactions_idempotency_key_key', 'IDEMPOTENCY_KEY'],
  ['wager_transactions_provider_external_key', 'EXTERNAL_TRANSACTION_ID'],
  [SINGLE_REVERSAL_KEY, 'REVERSAL'],
  ['wager_transactions_opening_wallet_key', 'OPENING'],
];

// The only statuses a stored row can still leave; the terminal ones never change (section 6.3).
const UPDATABLE_STATUSES = [
  WagerTransactionStatus.Pending,
  WagerTransactionStatus.PendingReference,
];

// The outer lookup has the predicate of wager_transactions_single_reversal_key, which keeps it at one
// row at most: the reversal of the reference. The inner one, the ROLLBACK that undoes that reversal,
// is served by the same index. No row means no reversal.
const REVERSAL_STATE_SQL = `SELECT EXISTS (
         SELECT 1 FROM wager_transactions u
          WHERE u.reference_transaction_id = r.id AND u.kind = ? AND u.status = ?) AS undone
  FROM wager_transactions r
 WHERE r.reference_transaction_id = ?
   AND r.kind IN (?, ?) AND r.status = ?`;

// The outer lookup matches wager_transactions_settlement_reference_idx and the inner one
// wager_transactions_single_reversal_key. An aggregate without GROUP BY always returns one row.
const UNREVERSED_SETTLEMENTS_SQL = `SELECT COALESCE(bool_or(s.kind = ?), false) AS win,
       COALESCE(bool_or(s.kind = ?), false) AS loss
  FROM wager_transactions s
 WHERE s.reference_transaction_id = ?
   AND s.kind IN (?, ?) AND s.status = ?
   AND NOT EXISTS (
     SELECT 1 FROM wager_transactions r
      WHERE r.reference_transaction_id = s.id AND r.kind = ? AND r.status = ?)`;

/**
 * How deep, in batches, the due read looks for the turns of the wallets: 1 000 rows at the worker's
 * batch of 20, a head small enough to sort in memory. Its cost grows with the limit, not with how
 * many rows are due. What that gives up: a wallet not left out as locked, with
 * more due rows in front than this, fills the batches with them until they are resolved or
 * rescheduled behind the others. The others wait for that wallet to drain; they are not stopped.
 */
export const DUE_READ_HEAD_BATCHES = 50;

// The lock of each listed wallet that is free, as the worker's wallet lock would take it (FOR
// UPDATE), but without waiting: a listed wallet it does not return is held by someone else.
const FREE_WALLETS_SQL = 'SELECT id FROM wallets WHERE id = ANY (?::uuid[]) FOR UPDATE SKIP LOCKED';

const WALLET_PROBE_SAVEPOINT = 'due_read_wallet_probe';

// The head: the rows due first, read through wager_transactions_due_reference_idx (next_attempt_at,
// partial on the status; the status and the instant are literals once the parameters are inlined,
// so the planner can use it), whose scan stops at DUE_READ_HEAD_BATCHES times the limit. Inside the
// head only, the rows are ordered by their place among the rows of their wallet first, so the
// wallets take turns. The rows of the wallets left out are filtered before the head is cut.
const DUE_PENDING_REFERENCES_SQL = `WITH head AS (
  SELECT * FROM wager_transactions
   WHERE status = ? AND next_attempt_at <= ?::timestamptz
     AND wallet_id <> ALL (?::uuid[])
   ORDER BY next_attempt_at, id
   LIMIT ?
)
SELECT * FROM head
 ORDER BY row_number() OVER (PARTITION BY wallet_id ORDER BY next_attempt_at, id),
          next_attempt_at, id
 LIMIT ?`;

// FOR NO KEY UPDATE, not FOR UPDATE: the FOR KEY SHARE of a foreign key check does not wait for it.
const CLAIM_PENDING_REFERENCE_SQL = `SELECT id FROM wager_transactions
 WHERE id = ? AND status = ?
   FOR NO KEY UPDATE SKIP LOCKED`;

/**
 * WagerTransactionRepository with explicit statements, sent in the order they are called because
 * the triggers depend on that order: no persist or flush. Reads bypass the identity map, because
 * writes never go through the Unit of Work.
 */
@Injectable()
export class MikroOrmWagerTransactionRepository implements WagerTransactionRepository {
  constructor(private readonly runner: MikroOrmTransactionRunner) {}

  async insert(transaction: WagerTransaction): Promise<void> {
    const em = this.runner.transactionalEntityManager();
    try {
      await em.insert(WagerTransactionRecord, wagerTransactionToRow(transaction));
    } catch (error) {
      const conflict = CONFLICT_BY_CONSTRAINT.find(([constraint]) =>
        isUniqueViolation(error, constraint),
      )?.[1];
      if (conflict !== undefined) {
        throw new DuplicateTransactionError(conflict, undefined, {
          cause: toPersistenceError(error),
        });
      }
      throw error;
    }
  }

  async update(transaction: WagerTransaction): Promise<void> {
    const em = this.runner.transactionalEntityManager();
    const row = wagerTransactionToRow(transaction);
    let affected: number;
    try {
      // Identity columns are left out on purpose: only what a transition changes is written.
      affected = await em.nativeUpdate(
        WagerTransactionRecord,
        { id: row.id, status: { $in: UPDATABLE_STATUSES } },
        {
          status: row.status,
          referenceTransactionId: row.referenceTransactionId,
          failureCode: row.failureCode,
          observedBalanceAmount: row.observedBalanceAmount,
          observedBalanceCurrency: row.observedBalanceCurrency,
          attempts: row.attempts,
          nextAttemptAt: row.nextAttemptAt,
          processedAt: row.processedAt,
        },
      );
    } catch (error) {
      if (isUniqueViolation(error, SINGLE_REVERSAL_KEY)) {
        throw new DuplicateTransactionError('REVERSAL', undefined, {
          cause: toPersistenceError(error),
        });
      }
      throw error;
    }
    if (affected !== 1) {
      throw new ConcurrentModificationError(
        'the wager transaction is missing or no longer PENDING or PENDING_REFERENCE',
      );
    }
  }

  async findById(id: string): Promise<WagerTransaction | undefined> {
    if (!isUuid(id)) {
      return undefined;
    }
    return this.findOne({ id });
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<WagerTransaction | undefined> {
    assertTextArgument(idempotencyKey, 'idempotencyKey');
    // No row can hold a text the database cannot store, so there is nothing to look for.
    if (!isStorableText(idempotencyKey)) {
      return undefined;
    }
    return this.findOne({ idempotencyKey });
  }

  async findByProviderAndExternalId(
    providerId: string,
    externalTransactionId: string,
  ): Promise<WagerTransaction | undefined> {
    assertTextArgument(providerId, 'providerId');
    assertTextArgument(externalTransactionId, 'externalTransactionId');
    if (!isStorableText(providerId) || !isStorableText(externalTransactionId)) {
      return undefined;
    }
    return this.findOne({ providerId, externalTransactionId });
  }

  async findReversalState(referenceTransactionId: string): Promise<ReversalState> {
    if (!isUuid(referenceTransactionId)) {
      return 'NONE';
    }
    const em = this.runner.entityManager();
    const [row] = await em.execute<{ undone: boolean }[]>(REVERSAL_STATE_SQL, [
      WagerTransactionKind.Rollback,
      WagerTransactionStatus.Processed,
      referenceTransactionId,
      WagerTransactionKind.Refund,
      WagerTransactionKind.Rollback,
      WagerTransactionStatus.Processed,
    ]);
    if (row === undefined) {
      return 'NONE';
    }
    return row.undone ? 'UNDONE' : 'STANDING';
  }

  async findUnreversedSettlements(betTransactionId: string): Promise<UnreversedSettlements> {
    if (!isUuid(betTransactionId)) {
      return NO_SETTLEMENTS;
    }
    const em = this.runner.entityManager();
    const [row] = await em.execute<{ win: boolean; loss: boolean }[]>(UNREVERSED_SETTLEMENTS_SQL, [
      WagerTransactionKind.Win,
      WagerTransactionKind.Loss,
      betTransactionId,
      WagerTransactionKind.Win,
      WagerTransactionKind.Loss,
      WagerTransactionStatus.Processed,
      WagerTransactionKind.Rollback,
      WagerTransactionStatus.Processed,
    ]);
    if (row === undefined) {
      throw new Error('the settlements query returned no row');
    }
    return { win: row.win, loss: row.loss };
  }

  async findDuePendingReferences(
    now: Date,
    limit: number,
    filter: DuePendingReferencesFilter = {},
  ): Promise<WagerTransaction[]> {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError('limit must be an integer of at least 1');
    }
    const listed = filter.skipWhileLocked ?? [];
    const lockedElsewhere = listed.length === 0 ? [] : await this.walletsLockedElsewhere(listed);
    const em = this.runner.entityManager();
    const rows = await em.execute<EntityDictionary<WagerTransactionRow>[]>(
      DUE_PENDING_REFERENCES_SQL,
      [
        WagerTransactionStatus.PendingReference,
        now.toISOString(),
        `{${lockedElsewhere.join(',')}}`,
        limit * DUE_READ_HEAD_BATCHES,
        limit,
      ],
    );
    return rows.map((row) =>
      wagerTransactionFromRow(em.map(WagerTransactionRecord, row, { disableIdentityMap: true })),
    );
  }

  /**
   * The ones of `walletIds` another transaction holds. Probed in a savepoint rolled back right after
   * the probe, which releases the locks it took on the free ones: the read that follows, and the
   * rest of the transaction, hold none of them.
   */
  private async walletsLockedElsewhere(walletIds: readonly string[]): Promise<string[]> {
    // Taken before the id check, so a probe outside a transaction always fails loudly.
    const em = this.runner.transactionalEntityManager();
    // No wallet has an id that is not a uuid, so leaving one out changes nothing; the rest are
    // safe inside an array literal.
    const listed = walletIds.filter(isUuid).map((id) => id.toLowerCase());
    if (listed.length === 0) {
      return [];
    }
    await em.execute(`SAVEPOINT ${WALLET_PROBE_SAVEPOINT}`);
    const free = await em.execute<{ id: string }[]>(FREE_WALLETS_SQL, [`{${listed.join(',')}}`]);
    await em.execute(`ROLLBACK TO SAVEPOINT ${WALLET_PROBE_SAVEPOINT}`);
    const freeIds = new Set(free.map(({ id }) => id));
    return listed.filter((id) => !freeIds.has(id));
  }

  async claimPendingReference(id: string): Promise<boolean> {
    // Taken before the id check, so a claim outside a transaction always fails loudly.
    const em = this.runner.transactionalEntityManager();
    if (!isUuid(id)) {
      return false;
    }
    const rows = await em.execute<{ id: string }[]>(CLAIM_PENDING_REFERENCE_SQL, [
      id,
      WagerTransactionStatus.PendingReference,
    ]);
    return rows.length === 1;
  }

  private async findOne(
    where:
      | { id: string }
      | { idempotencyKey: string }
      | { providerId: string; externalTransactionId: string },
  ): Promise<WagerTransaction | undefined> {
    const em = this.runner.entityManager();
    const row = await em.findOne(WagerTransactionRecord, where, { disableIdentityMap: true });
    return row === null ? undefined : wagerTransactionFromRow(row);
  }
}
