import { type EntityName, LockMode } from '@mikro-orm/core';
import type { EntityManager, MikroORM } from '@mikro-orm/postgresql';
import { Money } from '../../../src/shared/money.ts';
import {
  WagerTransactionRecord,
  type WagerTransactionRow,
} from '../../../src/wagering/infrastructure/persistence/wager-transaction.record.ts';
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

export interface OpenWalletOptions {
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
}

/**
 * Opens a wallet the way the schema demands, in one committed transaction of its own: the wallet
 * and, for a positive balance, the PROCESSED OPENING transaction and its CREDIT entry at version 1.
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
  await db.orm.em.fork().transactional(async (em) => {
    await em.insert(WalletRecord, wallet);
    await em.insert(WagerTransactionRecord, openingTransaction);
    await em.insert(WalletLedgerEntryRecord, openingEntry);
  });
  return { wallet, openingTransaction, openingEntry };
}

/** A wallet with balance zero: no OPENING transaction and no entry. */
export function openEmptyWallet(
  db: TestDatabase,
  options: Omit<OpenWalletOptions, 'balance'> = {},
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
 * Inserts a transaction built by transactionRow. Commits on its own unless `em` is given, in which
 * case it runs inside that EntityManager's transaction.
 */
export async function insertTransaction(
  db: TestDatabase,
  options: TransactionRowOptions,
  em: EntityManager = db.orm.em.fork(),
): Promise<WagerTransactionRow> {
  const row = transactionRow(options);
  await em.insert(WagerTransactionRecord, row);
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
}

interface PlannedMovement {
  wallet: WalletRow;
  direction: 'DEBIT' | 'CREDIT';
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

/** The direction the ledger demands for `source`: a ROLLBACK inverts the kind it reverses. */
async function directionOf(em: EntityManager, source: MovementSource): Promise<'DEBIT' | 'CREDIT'> {
  switch (source.kind) {
    case 'BET':
      return 'DEBIT';
    case 'OPENING':
    case 'WIN':
    case 'REFUND':
      return 'CREDIT';
    case 'ROLLBACK': {
      const reference =
        source.referenceTransactionId === null
          ? null
          : await em.findOne(
              WagerTransactionRecord,
              { id: source.referenceTransactionId },
              { disableIdentityMap: true },
            );
      if (reference?.kind === 'BET') {
        return 'CREDIT';
      }
      if (reference?.kind === 'WIN' || reference?.kind === 'REFUND') {
        return 'DEBIT';
      }
      throw new Error('a ROLLBACK moves the balance only when it reverses a BET, WIN or REFUND');
    }
    default:
      throw new Error(`a ${source.kind} does not move the balance`);
  }
}

async function planMovement(em: EntityManager, source: MovementSource): Promise<PlannedMovement> {
  const wallet = await lockWalletRow(em, source.walletId);
  const direction = await directionOf(em, source);
  const before = Money.from({ amount: wallet.balance, currency: wallet.currency });
  const amount = Money.from({ amount: source.amount, currency: source.currency });
  const after = direction === 'CREDIT' ? before.add(amount) : before.subtract(amount);
  if (after.isNegative()) {
    throw new Error('the wallet has not enough balance for this movement');
  }
  return { wallet, direction, before, after };
}

async function writeMovement(
  em: EntityManager,
  source: MovementSource,
  planned: PlannedMovement,
  at: Date,
): Promise<AppliedMovement> {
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
 * same transaction (by a repository or by SQL) and appends its ledger entry: the movement the
 * schema demands before such a transaction can be committed. The wallet row is locked, read as it
 * is now and moved by one version. Not for OPENING, whose entry belongs to the wallet insert
 * (openWallet), nor for LOSS, which moves nothing.
 */
export async function appendMovement(
  em: EntityManager,
  source: MovementSource,
  at: Date = new Date(),
): Promise<AppliedMovement> {
  if (source.kind === 'OPENING') {
    throw new Error('the OPENING entry is written with the wallet: use openWallet');
  }
  return writeMovement(em, source, await planMovement(em, source), at);
}

export type ProcessedTransactionOptions = Omit<TransactionRowOptions, 'status'>;

export interface ProcessedTransactionFixture {
  transaction: WagerTransactionRow;
  /** Absent for a LOSS, which moves nothing. */
  entry?: WalletLedgerEntryRow;
  /** The wallet row after the transaction. */
  wallet: WalletRow;
}

/**
 * Stores a PROCESSED transaction with the complete movement the schema demands, as the
 * application would: the wallet row locked, the transaction inserted, the balance moved by one
 * version and the ledger entry appended (a LOSS only gets the transaction). The observed balance
 * defaults to the balance after the movement. Commits on its own unless `em` is given, in which
 * case it runs inside that EntityManager's transaction.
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
  const kind = options.kind ?? 'BET';
  if (kind === 'OPENING') {
    throw new Error('the OPENING transaction is written with the wallet: use openWallet');
  }
  const draft = transactionRow({ ...options, kind, status: 'PROCESSED' });
  const at = draft.processedAt ?? draft.createdAt;
  if (kind === 'LOSS') {
    const wallet = await lockWalletRow(em, draft.walletId);
    const transaction: WagerTransactionRow = {
      ...draft,
      observedBalanceAmount: options.observedBalanceAmount ?? wallet.balance,
    };
    await em.insert(WagerTransactionRecord, transaction);
    return { transaction, wallet };
  }
  const planned = await planMovement(em, draft);
  const transaction: WagerTransactionRow = {
    ...draft,
    observedBalanceAmount: options.observedBalanceAmount ?? planned.after.toJSON().amount,
  };
  await em.insert(WagerTransactionRecord, transaction);
  const { wallet, entry } = await writeMovement(em, transaction, planned, at);
  return { transaction, entry, wallet };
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
