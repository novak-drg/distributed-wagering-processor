import { type EntityName, LockMode } from '@mikro-orm/core';
import type { EntityManager, MikroORM } from '@mikro-orm/postgresql';
import { Money } from '../../../src/shared/money.ts';
import {
  WagerTransactionRecord,
  type WagerTransactionRow,
} from '../../../src/wagering/infrastructure/persistence/wager-transaction.record.ts';
import {
  SystemLedgerEntryRecord,
  type SystemLedgerEntryRow,
} from '../../../src/wallet/infrastructure/persistence/system-ledger-entry.record.ts';
import {
  WalletRecord,
  type WalletRow,
} from '../../../src/wallet/infrastructure/persistence/wallet.record.ts';
import {
  WalletLedgerEntryRecord,
  type WalletLedgerEntryRow,
} from '../../../src/wallet/infrastructure/persistence/wallet-ledger-entry.record.ts';
import type { TestDatabase } from './database.ts';
import { markSensitiveAmount, markSensitiveText } from './log-hygiene.ts';

// Prerequisites built straight from SQL and records, never through the repositories, so every
// persistence test can share them.

export const DEFAULT_CURRENCY = 'BRL';
export const DEFAULT_PROVIDER_ID = 'provider-1';
/** providerId of the internal OPENING transaction, as in the domain. */
export const INTERNAL_PROVIDER_ID = 'internal';

const TERMINAL_STATUSES = new Set(['PROCESSED', 'REJECTED', 'FAILED']);

/**
 * Registers texts a generator produced as ones no log line may contain. A blank text is left out:
 * tests build one only to have it refused, and it would be found in every line.
 */
export function markGeneratedTexts(...texts: string[]): void {
  markSensitiveText(...texts.filter((text) => text.trim() !== ''));
}

/**
 * Registers amounts a generator produced as ones no log line may contain. Only decimal strings with
 * 2 places count: any other value is built to be refused, and a bare integer would match unrelated
 * tokens such as a part of an id.
 */
export function markGeneratedAmounts(...amounts: string[]): void {
  markSensitiveAmount(...amounts.filter((amount) => /^\d+\.\d{2}$/.test(amount)));
}

/** A new UUIDv7, the id format the application generates. */
export function newId(): string {
  return Bun.randomUUIDv7();
}

/** A valid payload hash (64 lowercase hex chars): SHA-256 of `seed`, or of a random value. */
export function payloadHash(seed: string = newId()): string {
  return new Bun.CryptoHasher('sha256').update(seed).digest('hex');
}

/** Raw SQL with `?` placeholders, bound to one EntityManager (and to its transaction, if any). */
export type Sql = <T = Record<string, unknown>>(
  query: string,
  params?: readonly unknown[],
) => Promise<T[]>;

export function sqlOf(em: EntityManager): Sql {
  return <T>(query: string, params: readonly unknown[] = []) => em.execute<T[]>(query, [...params]);
}

/**
 * Raw `INSERT` of a record row: property names become the record's column names. Lets a test start
 * from a valid row, change one field and send it as plain SQL.
 */
export async function insertRow<T extends object>(
  sql: Sql,
  orm: MikroORM,
  entity: EntityName<T>,
  row: Partial<T>,
): Promise<void> {
  const meta = orm.getMetadata().get(entity);
  const columns: string[] = [];
  const values: unknown[] = [];
  for (const [property, value] of Object.entries(row)) {
    const column = meta.props.find((prop) => prop.name === property)?.fieldNames[0];
    if (column === undefined) {
      throw new Error(`${meta.className} has no property ${property}`);
    }
    columns.push(column);
    values.push(value);
  }
  await sql(
    `INSERT INTO ${meta.tableName} (${columns.join(', ')}) VALUES (${values.map(() => '?').join(', ')})`,
    values,
  );
}

/** A house account of the double-entry ledger, as stored. */
export type SystemAccountName = 'FUNDING' | 'STAKES' | 'PAYOUTS';

/**
 * The house account on the other side of a movement of `kind`, by the schema's rule: a reversal
 * goes back through the account the money left from, so a ROLLBACK follows `referenceKind`, the
 * kind it reverses.
 */
export function systemAccountOf(kind: string, referenceKind?: string | null): SystemAccountName {
  switch (kind) {
    case 'OPENING':
      return 'FUNDING';
    case 'BET':
    case 'REFUND':
      return 'STAKES';
    case 'WIN':
      return 'PAYOUTS';
    case 'ROLLBACK':
      if (referenceKind === 'BET' || referenceKind === 'REFUND') {
        return 'STAKES';
      }
      if (referenceKind === 'WIN') {
        return 'PAYOUTS';
      }
      throw new Error('a ROLLBACK has a house account only when it reverses a BET, WIN or REFUND');
    default:
      throw new Error(`a ${kind} has no house account`);
  }
}

/**
 * The house side of `entry` on `account`: the same entry, transaction, amount, currency and
 * instant, in the opposite direction. Anything in `overrides` wins, so a test can break one rule.
 */
export function counterpartRow(
  entry: WalletLedgerEntryRow,
  account: string,
  overrides: Partial<SystemLedgerEntryRow> = {},
): SystemLedgerEntryRow {
  return {
    walletEntryId: entry.id,
    transactionId: entry.transactionId,
    account,
    direction: entry.direction === 'CREDIT' ? 'DEBIT' : 'CREDIT',
    amount: entry.amount,
    currency: entry.currency,
    createdAt: entry.createdAt,
    ...overrides,
  };
}

/**
 * Raw INSERT of the counterpart of the stored entry `entryId`, on the account systemAccountOf gives
 * its transaction (and, for a ROLLBACK, its reference). For tests that write entries by SQL; the
 * mirror trigger checks it like any other.
 */
export async function insertCounterpart(sql: Sql, entryId: string): Promise<SystemLedgerEntryRow> {
  const [source] = await sql<{
    id: string;
    transaction_id: string;
    direction: string;
    amount: string;
    currency: string;
    /** ISO 8601: raw queries return timestamptz unparsed. */
    created_at: string;
    kind: string;
    reference_kind: string | null;
  }>(
    `SELECT e.id, e.transaction_id, e.direction, e.amount::text AS amount, e.currency,
            to_json(e.created_at) #>> '{}' AS created_at, t.kind, r.kind AS reference_kind
       FROM wallet_ledger_entries e
       JOIN wager_transactions t ON t.id = e.transaction_id
       LEFT JOIN wager_transactions r ON r.id = t.reference_transaction_id
      WHERE e.id = ?`,
    [entryId],
  );
  if (source === undefined) {
    throw new Error(`ledger entry ${entryId} does not exist`);
  }
  const row: SystemLedgerEntryRow = {
    walletEntryId: source.id,
    transactionId: source.transaction_id,
    account: systemAccountOf(source.kind, source.reference_kind),
    direction: source.direction === 'CREDIT' ? 'DEBIT' : 'CREDIT',
    amount: source.amount,
    currency: source.currency,
    createdAt: new Date(source.created_at),
  };
  // Amount, currency and instant are copied from the entry by SQL, never sent back from here.
  await sql(
    `INSERT INTO system_ledger_entries
       (wallet_entry_id, transaction_id, account, direction, amount, currency, created_at)
     SELECT e.id, e.transaction_id, ?, ?, e.amount, e.currency, e.created_at
       FROM wallet_ledger_entries e
      WHERE e.id = ?`,
    [row.account, row.direction, entryId],
  );
  return row;
}

/** Inserts the counterpart of `entry` through the record, inside `em`'s transaction. */
async function writeCounterpart(
  em: EntityManager,
  entry: WalletLedgerEntryRow,
  account: SystemAccountName,
): Promise<SystemLedgerEntryRow> {
  const counterpart = counterpartRow(entry, account);
  await em.insert(SystemLedgerEntryRecord, counterpart);
  return counterpart;
}

export interface CounterpartOption {
  /**
   * Writes the wallet entry without its house counterpart, as before the double-entry ledger: for
   * a database migrated without system_ledger_entries. With the table there, the deferred check
   * refuses such an entry at COMMIT.
   */
  withoutCounterpart?: boolean;
}

export interface OpenWalletOptions extends CounterpartOption {
  id?: string;
  playerId?: string;
  currency?: string;
  /** Decimal string; defaults to "100.00". */
  balance?: string;
  at?: Date;
}

export interface OpenedWalletFixture {
  wallet: WalletRow;
  /** Present only when the balance is positive. */
  openingTransaction?: WagerTransactionRow;
  /** Present only when the balance is positive. */
  openingEntry?: WalletLedgerEntryRow;
  /** The FUNDING debit of the opening entry; absent with a zero balance or withoutCounterpart. */
  openingCounterpart?: SystemLedgerEntryRow;
}

/**
 * Opens a wallet the way the schema demands, in one committed transaction of its own: the wallet
 * and, for a positive balance, the PROCESSED OPENING transaction, its CREDIT entry at version 1
 * and the FUNDING debit on the other side.
 */
export async function openWallet(
  db: TestDatabase,
  options: OpenWalletOptions = {},
): Promise<OpenedWalletFixture> {
  const id = options.id ?? newId();
  const currency = options.currency ?? DEFAULT_CURRENCY;
  const balance = Money.from({ amount: options.balance ?? '100.00', currency });
  const at = options.at ?? new Date();
  const amount = balance.toJSON().amount;
  const wallet: WalletRow = {
    id,
    playerId: options.playerId ?? `player-${newId()}`,
    currency,
    balance: amount,
    version: 1,
    createdAt: at,
    updatedAt: at,
  };
  markGeneratedTexts(wallet.playerId);
  markGeneratedAmounts(amount);
  if (balance.isZero()) {
    await db.orm.em.fork().insert(WalletRecord, wallet);
    return { wallet };
  }
  const openingTransaction = transactionRow({
    walletId: id,
    playerId: wallet.playerId,
    kind: 'OPENING',
    providerId: INTERNAL_PROVIDER_ID,
    externalTransactionId: `opening:${id}`,
    idempotencyKey: `${INTERNAL_PROVIDER_ID}:opening:${id}`,
    roundId: 'opening',
    gameId: 'opening',
    amount,
    currency,
    observedBalanceAmount: amount,
    createdAt: at,
    processedAt: at,
  });
  const openingEntry: WalletLedgerEntryRow = {
    id: newId(),
    walletId: id,
    transactionId: openingTransaction.id,
    direction: 'CREDIT',
    amount,
    currency,
    balanceBefore: '0.00',
    balanceAfter: amount,
    walletVersion: 1,
    createdAt: at,
  };
  const openingCounterpart = await db.orm.em.fork().transactional(async (em) => {
    await em.insert(WalletRecord, wallet);
    await insertTransactionRow(em, openingTransaction);
    await em.insert(WalletLedgerEntryRecord, openingEntry);
    return options.withoutCounterpart === true
      ? undefined
      : writeCounterpart(em, openingEntry, 'FUNDING');
  });
  return { wallet, openingTransaction, openingEntry, openingCounterpart };
}

/** A wallet with balance zero: no OPENING transaction and no entry. */
export function openEmptyWallet(
  db: TestDatabase,
  options: Omit<OpenWalletOptions, 'balance' | 'withoutCounterpart'> = {},
): Promise<OpenedWalletFixture> {
  return openWallet(db, { ...options, balance: '0.00' });
}

export type TransactionRowOptions = Partial<WagerTransactionRow> &
  Pick<WagerTransactionRow, 'walletId' | 'playerId'>;

/**
 * A wager_transactions row that satisfies every CHECK for its kind and status (defaults: BET,
 * PENDING, 10.00 BRL). The optional columns follow the status unless given explicitly; anything
 * in `options` wins, so a test can break exactly one rule on purpose.
 */
export function transactionRow(options: TransactionRowOptions): WagerTransactionRow {
  const kind = options.kind ?? 'BET';
  const status = options.status ?? (kind === 'OPENING' ? 'PROCESSED' : 'PENDING');
  const providerId =
    options.providerId ?? (kind === 'OPENING' ? INTERNAL_PROVIDER_ID : DEFAULT_PROVIDER_ID);
  const externalTransactionId = options.externalTransactionId ?? `ext-${newId()}`;
  const currency = options.currency ?? DEFAULT_CURRENCY;
  const createdAt = options.createdAt ?? new Date();
  const referenceExternalTransactionId =
    options.referenceExternalTransactionId !== undefined
      ? options.referenceExternalTransactionId
      : kind === 'REFUND' || kind === 'ROLLBACK'
        ? `ext-${newId()}`
        : null;
  // An explicit null is let through on purpose: a test may want that CHECK to fail.
  if (
    status === 'PROCESSED' &&
    referenceExternalTransactionId !== null &&
    options.referenceTransactionId === undefined
  ) {
    throw new Error('a PROCESSED transaction with a reference needs referenceTransactionId');
  }
  const failureCode =
    status === 'FAILED'
      ? 'INFRASTRUCTURE_FAILURE'
      : status === 'REJECTED'
        ? 'INSUFFICIENT_FUNDS'
        : null;
  const row: WagerTransactionRow = {
    id: newId(),
    providerId,
    externalTransactionId,
    idempotencyKey: `${providerId}:${externalTransactionId}`,
    payloadHash: payloadHash(),
    roundId: 'round-1',
    gameId: 'game-1',
    kind,
    amount: '10.00',
    currency,
    referenceExternalTransactionId,
    status,
    referenceTransactionId: null,
    failureCode,
    observedBalanceAmount: status === 'PROCESSED' ? '0.00' : null,
    observedBalanceCurrency: status === 'PROCESSED' ? currency : null,
    attempts: 0,
    nextAttemptAt: status === 'PENDING_REFERENCE' ? new Date(createdAt.getTime() + 1_000) : null,
    createdAt,
    processedAt: TERMINAL_STATUSES.has(status) ? createdAt : null,
    correlationId: null,
    ...options,
  };
  markGeneratedTexts(row.playerId, row.idempotencyKey);
  markGeneratedAmounts(row.amount);
  if (row.observedBalanceAmount !== null) {
    markGeneratedAmounts(row.observedBalanceAmount);
  }
  return row;
}

/**
 * INSERT of a transaction row. A correlationId of null is left out of the statement, so the same
 * row also fits a schema from before that column, as the migration tests build one.
 */
async function insertTransactionRow(em: EntityManager, row: WagerTransactionRow): Promise<void> {
  const { correlationId, ...withoutCorrelation } = row;
  await em.insert(WagerTransactionRecord, correlationId === null ? withoutCorrelation : row);
}

/**
 * Inserts a transaction built by transactionRow. Commits on its own unless `em` is given, in which
 * case it runs inside that EntityManager's transaction.
 */
export async function insertTransaction(
  db: TestDatabase,
  options: TransactionRowOptions,
  em: EntityManager = db.orm.em.fork(),
): Promise<WagerTransactionRow> {
  const row = transactionRow(options);
  await insertTransactionRow(em, row);
  return row;
}

/** The wager_transactions columns that decide the wallet movement of a PROCESSED transaction. */
export type MovementSource = Pick<
  WagerTransactionRow,
  'id' | 'walletId' | 'kind' | 'amount' | 'currency' | 'referenceTransactionId'
>;

export interface AppliedMovement {
  /** The wallet row after the movement. */
  wallet: WalletRow;
  entry: WalletLedgerEntryRow;
  /** The house side of the entry. */
  counterpart: SystemLedgerEntryRow;
}

interface PlannedMovement {
  wallet: WalletRow;
  direction: 'DEBIT' | 'CREDIT';
  account: SystemAccountName;
  before: Money;
  after: Money;
}

/** The wallet row, locked for the rest of `em`'s transaction. */
async function lockWalletRow(em: EntityManager, walletId: string): Promise<WalletRow> {
  const wallet = await em.findOne(
    WalletRecord,
    { id: walletId },
    { lockMode: LockMode.PESSIMISTIC_WRITE, disableIdentityMap: true },
  );
  if (wallet === null) {
    throw new Error(`wallet ${walletId} does not exist`);
  }
  return wallet;
}

/** The direction the ledger demands for a `kind`: a ROLLBACK inverts `referenceKind`, the kind it reverses. */
function directionOf(kind: string, referenceKind: string | undefined): 'DEBIT' | 'CREDIT' {
  switch (kind) {
    case 'BET':
      return 'DEBIT';
    case 'OPENING':
    case 'WIN':
    case 'REFUND':
      return 'CREDIT';
    case 'ROLLBACK':
      if (referenceKind === 'BET') {
        return 'CREDIT';
      }
      if (referenceKind === 'WIN' || referenceKind === 'REFUND') {
        return 'DEBIT';
      }
      throw new Error('a ROLLBACK moves the balance only when it reverses a BET, WIN or REFUND');
    default:
      throw new Error(`a ${kind} does not move the balance`);
  }
}

/** The kind a ROLLBACK reverses, read inside `em`'s transaction; undefined for any other kind. */
async function referenceKindOf(
  em: EntityManager,
  source: MovementSource,
): Promise<string | undefined> {
  if (source.kind !== 'ROLLBACK' || source.referenceTransactionId === null) {
    return undefined;
  }
  const reference = await em.findOne(
    WagerTransactionRecord,
    { id: source.referenceTransactionId },
    { disableIdentityMap: true },
  );
  return reference?.kind;
}

async function planMovement(em: EntityManager, source: MovementSource): Promise<PlannedMovement> {
  const wallet = await lockWalletRow(em, source.walletId);
  const referenceKind = await referenceKindOf(em, source);
  const direction = directionOf(source.kind, referenceKind);
  const account = systemAccountOf(source.kind, referenceKind);
  const before = Money.from({ amount: wallet.balance, currency: wallet.currency });
  const amount = Money.from({ amount: source.amount, currency: source.currency });
  const after = direction === 'CREDIT' ? before.add(amount) : before.subtract(amount);
  if (after.isNegative()) {
    throw new Error('the wallet has not enough balance for this movement');
  }
  return { wallet, direction, account, before, after };
}

/** The wallet UPDATE and the entry INSERT, in the application's order; the counterpart is the caller's. */
async function writeMovement(
  em: EntityManager,
  source: MovementSource,
  planned: PlannedMovement,
  at: Date,
): Promise<Omit<AppliedMovement, 'counterpart'>> {
  const { wallet: current, direction, before, after } = planned;
  const wallet: WalletRow = {
    ...current,
    balance: after.toJSON().amount,
    version: current.version + 1,
    updatedAt: at,
  };
  // Same order as the application: the wallet first, so the ledger trigger sees the new state.
  const updated = await em.nativeUpdate(
    WalletRecord,
    { id: current.id, version: current.version },
    { balance: wallet.balance, version: wallet.version, updatedAt: wallet.updatedAt },
  );
  if (updated !== 1) {
    throw new Error(`wallet ${current.id} changed under the lock`);
  }
  const entry: WalletLedgerEntryRow = {
    id: newId(),
    walletId: current.id,
    transactionId: source.id,
    direction,
    amount: source.amount,
    currency: source.currency,
    balanceBefore: before.toJSON().amount,
    balanceAfter: wallet.balance,
    walletVersion: wallet.version,
    createdAt: at,
  };
  await em.insert(WalletLedgerEntryRecord, entry);
  markGeneratedAmounts(entry.balanceBefore, entry.balanceAfter);
  return { wallet, entry };
}

/**
 * Inside `em`'s transaction, moves the wallet of a PROCESSED transaction already written in that
 * same transaction (by a repository or by SQL) and appends its ledger entry and the house
 * counterpart: the movement the schema demands before such a transaction can be committed. The
 * wallet row is locked, read as it is now and moved by one version. Not for OPENING, whose entry
 * belongs to the wallet insert (openWallet), nor for LOSS, which moves nothing.
 */
export async function appendMovement(
  em: EntityManager,
  source: MovementSource,
  at: Date = new Date(),
): Promise<AppliedMovement> {
  if (source.kind === 'OPENING') {
    throw new Error('the OPENING entry is written with the wallet: use openWallet');
  }
  const planned = await planMovement(em, source);
  const { wallet, entry } = await writeMovement(em, source, planned, at);
  const counterpart = await writeCounterpart(em, entry, planned.account);
  return { wallet, entry, counterpart };
}

export type ProcessedTransactionOptions = Omit<TransactionRowOptions, 'status'> & CounterpartOption;

export interface ProcessedTransactionFixture {
  transaction: WagerTransactionRow;
  /** Absent for a LOSS, which moves nothing. */
  entry?: WalletLedgerEntryRow;
  /** The house side of the entry; absent for a LOSS or withoutCounterpart. */
  counterpart?: SystemLedgerEntryRow;
  /** The wallet row after the transaction. */
  wallet: WalletRow;
}

/**
 * Stores a PROCESSED transaction with the complete movement the schema demands, as the
 * application would: the wallet row locked, the transaction inserted, the balance moved by one
 * version, the ledger entry and its house counterpart appended (a LOSS only gets the
 * transaction). The observed balance defaults to the balance after the movement. Commits on its
 * own unless `em` is given, in which case it runs inside that EntityManager's transaction.
 */
export async function insertProcessedTransaction(
  db: TestDatabase,
  options: ProcessedTransactionOptions,
  em?: EntityManager,
): Promise<ProcessedTransactionFixture> {
  if (em === undefined) {
    return db.orm.em
      .fork()
      .transactional((inner) => insertProcessedTransaction(db, options, inner));
  }
  const { withoutCounterpart = false, ...rowOptions } = options;
  const kind = rowOptions.kind ?? 'BET';
  if (kind === 'OPENING') {
    throw new Error('the OPENING transaction is written with the wallet: use openWallet');
  }
  const draft = transactionRow({ ...rowOptions, kind, status: 'PROCESSED' });
  const at = draft.processedAt ?? draft.createdAt;
  if (kind === 'LOSS') {
    const wallet = await lockWalletRow(em, draft.walletId);
    const transaction: WagerTransactionRow = {
      ...draft,
      observedBalanceAmount: options.observedBalanceAmount ?? wallet.balance,
    };
    await insertTransactionRow(em, transaction);
    return { transaction, wallet };
  }
  const planned = await planMovement(em, draft);
  const transaction: WagerTransactionRow = {
    ...draft,
    observedBalanceAmount: options.observedBalanceAmount ?? planned.after.toJSON().amount,
  };
  await insertTransactionRow(em, transaction);
  const { wallet, entry } = await writeMovement(em, transaction, planned, at);
  const counterpart = withoutCounterpart
    ? undefined
    : await writeCounterpart(em, entry, planned.account);
  return { transaction, entry, counterpart, wallet };
}

export interface WalletBalances {
  /** wallets.balance as stored. */
  stored: string;
  /** Sum of the wallet's ledger entries (credits minus debits). */
  reconstructed: string;
  entryCount: number;
}

/** Both sides of the section 13 invariant, as decimal strings with 2 places. */
export async function walletBalances(db: TestDatabase, walletId: string): Promise<WalletBalances> {
  const [row] = await db.sql<{ stored: string; reconstructed: string; entry_count: number }>(
    `SELECT w.balance::text AS stored,
            COALESCE(SUM(CASE e.direction WHEN 'CREDIT' THEN e.amount ELSE -e.amount END), 0)::numeric(38,2)::text AS reconstructed,
            COUNT(e.id)::integer AS entry_count
       FROM wallets w
       LEFT JOIN wallet_ledger_entries e ON e.wallet_id = w.id
      WHERE w.id = ?
      GROUP BY w.balance`,
    [walletId],
  );
  if (row === undefined) {
    throw new Error(`wallet ${walletId} does not exist`);
  }
  return { stored: row.stored, reconstructed: row.reconstructed, entryCount: row.entry_count };
}
