import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { isUniqueViolation, violatedConstraint } from '../../../src/database/persistence-errors.ts';
import { InboxMessageRecord } from '../../../src/messaging/infrastructure/persistence/inbox-message.record.ts';
import {
  OutboxMessageRecord,
  type OutboxMessageRow,
} from '../../../src/messaging/infrastructure/persistence/outbox-message.record.ts';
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
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import {
  appendMovement,
  INTERNAL_PROVIDER_ID,
  insertCounterpart,
  insertProcessedTransaction,
  insertRow,
  insertTransaction,
  newId,
  openEmptyWallet,
  openWallet,
  payloadHash,
  type Sql,
  sqlOf,
  type TransactionRowOptions,
  transactionRow,
  walletBalances,
} from '../support/fixtures.ts';

// Every constraint, unique index and trigger branch of the schema, each violated with raw SQL and
// identified by name, next to the matching valid case.

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db?.drop();
});

/** The error `work` rejects with. Fails the test when it resolves. */
async function failureOf(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  throw new Error('expected the database to refuse this');
}

async function expectViolation(work: Promise<unknown>, constraint: string): Promise<unknown> {
  const error = await failureOf(work);
  expect(violatedConstraint(error)).toBe(constraint);
  return error;
}

async function expectUniqueViolation(work: Promise<unknown>, constraint: string): Promise<void> {
  const error = await expectViolation(work, constraint);
  expect(isUniqueViolation(error, constraint)).toBe(true);
}

/** A refusal by a guard trigger: integrity_constraint_violation, named after the rule. */
async function expectGuardRefusal(work: Promise<unknown>, rule: string): Promise<void> {
  const error = await expectViolation(work, rule);
  expect(error).toMatchObject({ code: '23000' });
}

/** Raw SQL inside one runner transaction. */
function inTransaction<T>(work: (sql: Sql) => Promise<T>): Promise<T> {
  return db.runner.run(() => work(sqlOf(db.runner.transactionalEntityManager())));
}

/**
 * Raw SQL with the user triggers of `table` off, for a declarative constraint that a BEFORE trigger
 * would otherwise reject first. The ALTER is transactional, so it never outlives the test.
 */
function withoutTriggers(table: string, work: (sql: Sql) => Promise<unknown>): Promise<void> {
  return inTransaction(async (sql) => {
    await sql(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
    await work(sql);
    await sql(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
  });
}

/**
 * Raw SQL with the user triggers of the ledger off and its arithmetic CHECK dropped, in a
 * transaction that is always rolled back. A NaN on one balance only never satisfies the
 * arithmetic, so this is how each NaN balance reaches the non-negative CHECK by itself.
 */
async function withoutLedgerArithmetic(work: (sql: Sql) => Promise<unknown>): Promise<void> {
  await inTransaction(async (sql) => {
    await sql('ALTER TABLE wallet_ledger_entries DISABLE TRIGGER USER');
    await sql('ALTER TABLE wallet_ledger_entries DROP CONSTRAINT wallet_ledger_entries_arithmetic');
    await work(sql);
    throw new Error('expected the database to refuse this; rolling back');
  });
}

/** The balance the wallet holds now, as a decimal string. */
async function storedBalance(sql: Sql, walletId: string): Promise<string> {
  const [row] = await sql<{ balance: string }>(
    'SELECT balance::text AS balance FROM wallets WHERE id = ?',
    [walletId],
  );
  if (row === undefined) {
    throw new Error(`wallet ${walletId} does not exist`);
  }
  return row.balance;
}

/** `balance` moved by `amount` in `direction`, as a decimal string. */
function shifted(balance: string, amount: string, direction: string): string {
  const before = Money.from({ amount: balance, currency: 'BRL' });
  const moved = Money.from({ amount, currency: 'BRL' });
  return (direction === 'CREDIT' ? before.add(moved) : before.subtract(moved)).toJSON().amount;
}

const insertWallet = (sql: Sql, row: Partial<WalletRow>) =>
  insertRow(sql, db.orm, WalletRecord, row);
const insertTx = (sql: Sql, row: Partial<WagerTransactionRow>) =>
  insertRow(sql, db.orm, WagerTransactionRecord, row);
const insertEntry = (sql: Sql, row: Partial<WalletLedgerEntryRow>) =>
  insertRow(sql, db.orm, WalletLedgerEntryRecord, row);

function walletRow(overrides: Partial<WalletRow> = {}): WalletRow {
  const at = new Date();
  return {
    id: newId(),
    playerId: `player-${newId()}`,
    currency: 'BRL',
    balance: '0.00',
    version: 1,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

function txFor(wallet: WalletRow, options: Partial<WagerTransactionRow> = {}): WagerTransactionRow {
  const props: TransactionRowOptions = {
    walletId: wallet.id,
    playerId: wallet.playerId,
    currency: wallet.currency,
    ...options,
  };
  return transactionRow(props);
}

function entryFor(
  wallet: WalletRow,
  transactionId: string,
  options: Partial<WalletLedgerEntryRow> = {},
): WalletLedgerEntryRow {
  return {
    id: newId(),
    walletId: wallet.id,
    transactionId,
    direction: 'CREDIT',
    amount: '10.00',
    currency: wallet.currency,
    balanceBefore: '100.00',
    balanceAfter: '110.00',
    walletVersion: 2,
    createdAt: new Date(),
    ...options,
  };
}

/**
 * A PROCESSED transaction committed with its complete movement (wallet moved by one version and
 * its ledger entry; a LOSS moves nothing), as the schema demands.
 */
async function processed(
  wallet: WalletRow,
  options: Partial<Omit<WagerTransactionRow, 'status'>> = {},
): Promise<WagerTransactionRow> {
  const { transaction } = await insertProcessedTransaction(db, {
    walletId: wallet.id,
    playerId: wallet.playerId,
    currency: wallet.currency,
    ...options,
  });
  return transaction;
}

/** Reference columns that point a reversal at `target`. */
function referencing(target: WagerTransactionRow): Partial<WagerTransactionRow> {
  return {
    referenceTransactionId: target.id,
    referenceExternalTransactionId: target.externalTransactionId,
  };
}

interface MoveOptions {
  kind: string;
  direction: string;
  amount?: string;
  /** Balance before the move; defaults to the stored balance. */
  before?: string;
  /** Balance after the move; defaults to `before` moved by `amount` in `direction`. */
  after?: string;
  /** Wallet version after the move; defaults to the stored version + 1. */
  version?: number;
  /** Overrides on the PROCESSED transaction the move inserts. */
  transaction?: Partial<WagerTransactionRow>;
  /** Uses an existing transaction instead of inserting one. */
  transactionId?: string;
  /** Overrides on the ledger entry. */
  entry?: Partial<WalletLedgerEntryRow>;
}

/**
 * One balance movement in the order the triggers demand: transaction, wallet, entry, and the
 * house counterpart of the entry once the entry is accepted.
 */
async function move(
  sql: Sql,
  wallet: WalletRow,
  options: MoveOptions,
): Promise<WalletLedgerEntryRow> {
  const amount = options.amount ?? '10.00';
  const [stored] = await sql<{ balance: string; version: number }>(
    'SELECT balance::text AS balance, version FROM wallets WHERE id = ?',
    [wallet.id],
  );
  if (stored === undefined) {
    throw new Error(`wallet ${wallet.id} does not exist`);
  }
  const before = options.before ?? stored.balance;
  const after = options.after ?? shifted(before, amount, options.direction);
  const version = options.version ?? stored.version + 1;
  let transactionId = options.transactionId;
  if (transactionId === undefined) {
    const transaction = txFor(wallet, {
      kind: options.kind,
      status: 'PROCESSED',
      amount,
      observedBalanceAmount: after,
      ...options.transaction,
    });
    await insertTx(sql, transaction);
    transactionId = transaction.id;
  }
  await sql('UPDATE wallets SET balance = ?, version = ?, updated_at = ? WHERE id = ?', [
    after,
    version,
    new Date(),
    wallet.id,
  ]);
  const entry = entryFor(wallet, transactionId, {
    direction: options.direction,
    amount,
    balanceBefore: before,
    balanceAfter: after,
    walletVersion: version,
    ...options.entry,
  });
  await insertEntry(sql, entry);
  await insertCounterpart(sql, entry.id);
  return entry;
}

async function expectBalanced(walletId: string, stored: string, entryCount: number): Promise<void> {
  expect(await walletBalances(db, walletId)).toEqual({
    stored,
    reconstructed: stored,
    entryCount,
  });
}

/** Section 13: the stored balance equals the balance rebuilt from the ledger. */
async function expectConsistent(walletId: string): Promise<void> {
  const balances = await walletBalances(db, walletId);
  expect(balances.stored).toBe(balances.reconstructed);
}

describe('wallets', () => {
  it('accepts a wallet with balance zero at version 1', async () => {
    const wallet = walletRow();
    await insertWallet(db.sql, wallet);

    await expectBalanced(wallet.id, '0.00', 0);
  });

  it('wallets_pkey: refuses a second wallet with the same id', async () => {
    const { wallet } = await openEmptyWallet(db);

    await expectUniqueViolation(insertWallet(db.sql, walletRow({ id: wallet.id })), 'wallets_pkey');
  });

  it('wallets_player_currency_key: refuses two wallets for the same player and currency', async () => {
    const { wallet } = await openEmptyWallet(db);

    await expectUniqueViolation(
      insertWallet(db.sql, walletRow({ playerId: wallet.playerId })),
      'wallets_player_currency_key',
    );
  });

  it('wallets_player_currency_key: accepts the same player in another currency', async () => {
    const { wallet } = await openEmptyWallet(db);

    await insertWallet(db.sql, walletRow({ playerId: wallet.playerId, currency: 'USD' }));
  });

  it('wallets_player_id_not_blank: refuses a blank player id', async () => {
    await expectViolation(
      insertWallet(db.sql, walletRow({ playerId: '   ' })),
      'wallets_player_id_not_blank',
    );
  });

  it.each(['brl', 'B1L', 'BR'])(
    'wallets_currency_format: refuses currency %p',
    async (currency) => {
      await expectViolation(
        insertWallet(db.sql, walletRow({ currency })),
        'wallets_currency_format',
      );
    },
  );

  it('wallets_balance_non_negative: refuses a negative balance', async () => {
    await expectViolation(
      insertWallet(db.sql, walletRow({ balance: '-0.01' })),
      'wallets_balance_non_negative',
    );
  });

  // numeric accepts NaN and orders it above every number, so `NaN >= 0` alone would hold.
  it('wallets_balance_non_negative: refuses a NaN balance, on INSERT and on UPDATE', async () => {
    await expectViolation(
      insertWallet(db.sql, walletRow({ balance: 'NaN' })),
      'wallets_balance_non_negative',
    );
    const { wallet } = await openWallet(db);
    await expectViolation(
      db.sql('UPDATE wallets SET balance = ?, version = ? WHERE id = ?', ['NaN', 2, wallet.id]),
      'wallets_balance_non_negative',
    );
    await expectBalanced(wallet.id, '100.00', 1);
  });

  it('wallets_version_positive: refuses version 0 (with the triggers off, which reject it first)', async () => {
    await expectViolation(
      withoutTriggers('wallets', (sql) => insertWallet(sql, walletRow({ version: 0 }))),
      'wallets_version_positive',
    );
  });

  describe('wallets_guard', () => {
    it.each([0, 2])('INSERT branch: refuses a wallet born at version %p', async (version) => {
      await expectViolation(
        insertWallet(db.sql, walletRow({ version })),
        'wallets_version_starts_at_one',
      );
    });

    it('DELETE branch: refuses to delete a wallet', async () => {
      const { wallet } = await openEmptyWallet(db);

      await expectViolation(
        db.sql('DELETE FROM wallets WHERE id = ?', [wallet.id]),
        'wallets_no_delete',
      );
      await expectBalanced(wallet.id, '0.00', 0);
    });

    it.each([
      ['id', (): unknown => newId()],
      ['player_id', (): unknown => `player-${newId()}`],
      ['currency', (): unknown => 'USD'],
      ['created_at', (): unknown => new Date(Date.now() + 1_000)],
    ] as const)('identity branch: refuses a change of %s', async (column, value) => {
      const { wallet } = await openEmptyWallet(db);

      await expectViolation(
        db.sql(`UPDATE wallets SET ${column} = ? WHERE id = ?`, [value(), wallet.id]),
        'wallets_identity_immutable',
      );
    });

    it.each([
      ['the balance changes and the version stays', '110.00', 1],
      ['the balance changes and the version jumps by two', '110.00', 3],
      ['the balance stays and the version moves', '100.00', 2],
    ] as const)('version branch: refuses an update where %s', async (_label, balance, version) => {
      const { wallet } = await openWallet(db);

      await expectViolation(
        db.sql('UPDATE wallets SET balance = ?, version = ? WHERE id = ?', [
          balance,
          version,
          wallet.id,
        ]),
        'wallets_version_follows_balance',
      );
    });

    it('accepts an update that touches neither balance nor version', async () => {
      const { wallet } = await openWallet(db);
      await db.sql('UPDATE wallets SET updated_at = ? WHERE id = ?', [new Date(), wallet.id]);

      await expectBalanced(wallet.id, '100.00', 1);
    });

    it('accepts a balance change with version + 1 and its ledger entry', async () => {
      const { wallet } = await openWallet(db);
      await inTransaction((sql) =>
        move(sql, wallet, { kind: 'WIN', direction: 'CREDIT', before: '100.00', after: '110.00' }),
      );

      await expectBalanced(wallet.id, '110.00', 2);
    });
  });

  describe('wallets_balance_has_ledger_entry (deferred to COMMIT)', () => {
    it('refuses at COMMIT a balance change without a ledger entry, after the UPDATE itself passed', async () => {
      const { wallet } = await openWallet(db);
      let updated = false;

      await expectViolation(
        inTransaction(async (sql) => {
          await sql('UPDATE wallets SET balance = ?, version = ? WHERE id = ?', [
            '110.00',
            2,
            wallet.id,
          ]);
          updated = true;
        }),
        'wallets_balance_has_ledger_entry',
      );
      expect(updated).toBe(true);
      await expectBalanced(wallet.id, '100.00', 1);
    });

    it('refuses at COMMIT a wallet inserted with a balance and no ledger entry', async () => {
      const wallet = walletRow({ balance: '50.00' });
      let inserted = false;

      await expectViolation(
        inTransaction(async (sql) => {
          await insertWallet(sql, wallet);
          inserted = true;
        }),
        'wallets_balance_has_ledger_entry',
      );
      expect(inserted).toBe(true);
      expect(await db.sql('SELECT 1 FROM wallets WHERE id = ?', [wallet.id])).toEqual([]);
    });

    it('refuses at COMMIT an entry that does not carry the final balance of its version', async () => {
      const { wallet } = await openWallet(db);

      await expectViolation(
        inTransaction(async (sql) => {
          await move(sql, wallet, {
            kind: 'WIN',
            direction: 'CREDIT',
            before: '100.00',
            after: '110.00',
          });
          // A second change, to version 3, without its entry: each deferred check looks for the entry
          // of its own version, so this one fails although version 2 has one.
          await sql('UPDATE wallets SET balance = ?, version = ? WHERE id = ?', [
            '120.00',
            3,
            wallet.id,
          ]);
        }),
        'wallets_balance_has_ledger_entry',
      );
      await expectBalanced(wallet.id, '100.00', 1);
    });

    it('accepts a wallet opened with a balance, its OPENING transaction and its entry', async () => {
      const { wallet } = await openWallet(db, { balance: '50.00' });

      await expectBalanced(wallet.id, '50.00', 1);
    });

    it('accepts two movements of one wallet in one transaction, each with its own entry', async () => {
      const { wallet } = await openWallet(db);
      await inTransaction(async (sql) => {
        await move(sql, wallet, {
          kind: 'WIN',
          direction: 'CREDIT',
          before: '100.00',
          after: '110.00',
        });
        await move(sql, wallet, {
          kind: 'BET',
          direction: 'DEBIT',
          before: '110.00',
          after: '80.00',
          amount: '30.00',
          version: 3,
        });
      });

      await expectBalanced(wallet.id, '80.00', 3);
    });
  });
});

describe('wager_transactions', () => {
  let wallet: WalletRow;
  let otherWallet: WalletRow;

  beforeAll(async () => {
    // Funded, so the PROCESSED BETs below can be committed with their debit.
    wallet = (await openWallet(db, { balance: '1000.00' })).wallet;
    otherWallet = (await openEmptyWallet(db)).wallet;
  });

  const insert = (overrides: Partial<WagerTransactionRow>) =>
    insertTx(db.sql, txFor(wallet, overrides));

  describe('valid rows', () => {
    it.each([
      ['PENDING BET', {}],
      ['PENDING WIN without a reference', { kind: 'WIN' }],
      [
        'PENDING LOSS with a reference',
        { kind: 'LOSS', referenceExternalTransactionId: 'ext-bet' },
      ],
      ['PENDING_REFERENCE ROLLBACK', { kind: 'ROLLBACK', status: 'PENDING_REFERENCE' }],
      [
        'PENDING_REFERENCE WIN with a reference',
        { kind: 'WIN', status: 'PENDING_REFERENCE', referenceExternalTransactionId: 'ext-bet' },
      ],
      ['PROCESSED LOSS, which needs no ledger entry', { kind: 'LOSS', status: 'PROCESSED' }],
      ['REJECTED BET without an observed balance', { status: 'REJECTED' }],
      [
        'REJECTED BET observing a balance in another currency',
        { status: 'REJECTED', observedBalanceAmount: '5.00', observedBalanceCurrency: 'USD' },
      ],
      ['FAILED BET', { status: 'FAILED' }],
    ] as const)('accepts a %s', async (_label, overrides) => {
      await insert(overrides);
    });

    it('accepts a PROCESSED BET committed with its debit and ledger entry', async () => {
      const bet = await processed(wallet);

      expect(await db.sql('SELECT status FROM wager_transactions WHERE id = ?', [bet.id])).toEqual([
        { status: 'PROCESSED' },
      ]);
      await expectConsistent(wallet.id);
    });

    it('accepts a PROCESSED reversal pointing at its reference', async () => {
      const bet = await processed(wallet);

      await processed(wallet, { kind: 'REFUND', ...referencing(bet) });
      await expectConsistent(wallet.id);
    });

    it('accepts the OPENING of a new wallet, written with the wallet and its entry', async () => {
      const opened = walletRow({ balance: '10.00' });
      const opening = txFor(opened, {
        kind: 'OPENING',
        amount: '10.00',
        observedBalanceAmount: '10.00',
      });
      await inTransaction(async (sql) => {
        await insertWallet(sql, opened);
        await insertTx(sql, opening);
        const entry = entryFor(opened, opening.id, {
          balanceBefore: '0.00',
          walletVersion: 1,
          amount: '10.00',
          balanceAfter: '10.00',
        });
        await insertEntry(sql, entry);
        await insertCounterpart(sql, entry.id);
      });

      await expectBalanced(opened.id, '10.00', 1);
    });
  });

  describe('keys', () => {
    it('wager_transactions_pkey: refuses a second row with the same id', async () => {
      const first = await insertTransaction(db, { walletId: wallet.id, playerId: wallet.playerId });

      await expectUniqueViolation(insert({ id: first.id }), 'wager_transactions_pkey');
    });

    it('wager_transactions_provider_external_key: refuses the same provider and external id', async () => {
      const first = await insertTransaction(db, { walletId: wallet.id, playerId: wallet.playerId });

      await expectUniqueViolation(
        insert({
          externalTransactionId: first.externalTransactionId,
          idempotencyKey: `other-${newId()}`,
        }),
        'wager_transactions_provider_external_key',
      );
    });

    it('wager_transactions_provider_external_key: accepts the same external id from another provider', async () => {
      const first = await insertTransaction(db, { walletId: wallet.id, playerId: wallet.playerId });

      await insert({
        providerId: 'provider-2',
        externalTransactionId: first.externalTransactionId,
      });
    });

    it('wager_transactions_idempotency_key_key: refuses the same idempotency key', async () => {
      const first = await insertTransaction(db, { walletId: wallet.id, playerId: wallet.playerId });

      await expectUniqueViolation(
        insert({ idempotencyKey: first.idempotencyKey }),
        'wager_transactions_idempotency_key_key',
      );
    });

    it('wager_transactions_wallet_fkey: refuses a transaction of a missing wallet', async () => {
      await expectViolation(insert({ walletId: newId() }), 'wager_transactions_wallet_fkey');
    });

    it('wager_transactions_reference_fkey: refuses a reference to a missing transaction', async () => {
      await expectViolation(
        insert({
          kind: 'ROLLBACK',
          status: 'PROCESSED',
          referenceTransactionId: newId(),
          referenceExternalTransactionId: 'ext-missing',
        }),
        'wager_transactions_reference_fkey',
      );
    });

    it('wager_transactions_single_reversal_key: refuses a second PROCESSED reversal of the same transaction', async () => {
      const bet = await processed(wallet);
      await processed(wallet, { kind: 'REFUND', ...referencing(bet) });

      // The unique index is checked on the INSERT itself, long before the COMMIT.
      await expectUniqueViolation(
        insert({ kind: 'ROLLBACK', status: 'PROCESSED', ...referencing(bet) }),
        'wager_transactions_single_reversal_key',
      );
    });

    it('wager_transactions_single_reversal_key: a REJECTED or waiting reversal does not take the slot', async () => {
      const bet = await processed(wallet);
      const reference = { referenceExternalTransactionId: bet.externalTransactionId };
      await insert({ kind: 'ROLLBACK', status: 'REJECTED', ...reference });
      await insert({ kind: 'REFUND', status: 'PENDING_REFERENCE', ...reference });

      await processed(wallet, { kind: 'ROLLBACK', ...referencing(bet) });
      await expectConsistent(wallet.id);
    });

    it('wager_transactions_opening_wallet_key: refuses a second OPENING for the same wallet', async () => {
      const { wallet: opened } = await openWallet(db);

      await expectUniqueViolation(
        insertTx(db.sql, txFor(opened, { kind: 'OPENING', providerId: INTERNAL_PROVIDER_ID })),
        'wager_transactions_opening_wallet_key',
      );
    });
  });

  describe('checks', () => {
    it.each([
      ['providerId', 'provider_id'],
      ['externalTransactionId', 'external_transaction_id'],
      ['idempotencyKey', 'idempotency_key'],
      ['playerId', 'player_id'],
      ['roundId', 'round_id'],
      ['gameId', 'game_id'],
    ] as const)('wager_transactions_identifiers_not_blank: refuses a blank %s', async (field) => {
      await expectViolation(insert({ [field]: '  ' }), 'wager_transactions_identifiers_not_blank');
    });

    it('wager_transactions_identifiers_not_blank: refuses a blank reference external id', async () => {
      await expectViolation(
        insert({ kind: 'REFUND', referenceExternalTransactionId: ' ' }),
        'wager_transactions_identifiers_not_blank',
      );
    });

    it.each([
      ['uppercase hex', 'A'.repeat(64)],
      ['63 characters', 'a'.repeat(63)],
      ['a non-hex character', `${'a'.repeat(63)}g`],
    ])('wager_transactions_payload_hash_format: refuses %s', async (_label, hash) => {
      await expectViolation(
        insert({ payloadHash: hash }),
        'wager_transactions_payload_hash_format',
      );
    });

    it.each([
      ['an empty one', ''],
      ['a space', 'request 1'],
      ['a line break', 'request-1\nforged'],
      ['129 characters', 'a'.repeat(129)],
    ])('wager_transactions_correlation_id_format: refuses %s', async (_label, correlationId) => {
      await expectViolation(insert({ correlationId }), 'wager_transactions_correlation_id_format');
    });

    it.each([
      ['none', null],
      ['a UUID', newId()],
      ['128 characters of every allowed kind', `Az09._:-${'a'.repeat(120)}`],
    ])('wager_transactions_correlation_id_format: accepts %s', async (_label, correlationId) => {
      await insert({ correlationId });
    });

    it('wager_transactions_kind_valid: refuses an unknown kind', async () => {
      await expectViolation(insert({ kind: 'DEPOSIT' }), 'wager_transactions_kind_valid');
    });

    it('wager_transactions_status_valid: refuses an unknown status', async () => {
      await expectViolation(insert({ status: 'DONE' }), 'wager_transactions_status_valid');
    });

    it.each(['0.00', '-1.00', 'NaN'])(
      'wager_transactions_amount_positive: refuses amount %p',
      async (amount) => {
        await expectViolation(insert({ amount }), 'wager_transactions_amount_positive');
      },
    );

    it('wager_transactions_currency_format: refuses a lowercase currency', async () => {
      await expectViolation(insert({ currency: 'brl' }), 'wager_transactions_currency_format');
    });

    it('wager_transactions_attempts_non_negative: refuses negative attempts', async () => {
      await expectViolation(insert({ attempts: -1 }), 'wager_transactions_attempts_non_negative');
    });

    it.each([
      ['a REFUND without a reference', { kind: 'REFUND', referenceExternalTransactionId: null }],
      [
        'a ROLLBACK without a reference',
        { kind: 'ROLLBACK', referenceExternalTransactionId: null },
      ],
      ['a BET with a reference', { kind: 'BET', referenceExternalTransactionId: 'ext-other' }],
    ] as const)('wager_transactions_reference_by_kind: refuses %s', async (_label, overrides) => {
      await expectViolation(insert(overrides), 'wager_transactions_reference_by_kind');
    });

    it('wager_transactions_reference_by_kind: refuses an OPENING with a reference', async () => {
      const { wallet: empty } = await openEmptyWallet(db);
      // A LOSS, so the target exists without moving the wallet the OPENING is for.
      const target = await processed(empty, { kind: 'LOSS' });

      await expectViolation(
        insertTx(
          db.sql,
          txFor(empty, {
            kind: 'OPENING',
            providerId: INTERNAL_PROVIDER_ID,
            ...referencing(target),
          }),
        ),
        'wager_transactions_reference_by_kind',
      );
    });

    it.each([
      ['an OPENING from a provider', { kind: 'OPENING', providerId: 'provider-1' }],
      ['a BET from the internal provider', { kind: 'BET', providerId: INTERNAL_PROVIDER_ID }],
    ] as const)(
      'wager_transactions_internal_provider_is_opening: refuses %s',
      async (_label, overrides) => {
        await expectViolation(insert(overrides), 'wager_transactions_internal_provider_is_opening');
      },
    );

    it('wager_transactions_opening_is_processed: refuses an OPENING that is not PROCESSED', async () => {
      await expectViolation(
        insert({ kind: 'OPENING', providerId: INTERNAL_PROVIDER_ID, status: 'PENDING' }),
        'wager_transactions_opening_is_processed',
      );
    });

    it.each([
      ['PROCESSED without processed_at', { status: 'PROCESSED', processedAt: null }],
      ['REJECTED without processed_at', { status: 'REJECTED', processedAt: null }],
      ['FAILED without processed_at', { status: 'FAILED', processedAt: null }],
      ['PENDING with processed_at', { status: 'PENDING', processedAt: new Date() }],
      [
        'PENDING_REFERENCE with processed_at',
        { kind: 'ROLLBACK', status: 'PENDING_REFERENCE', processedAt: new Date() },
      ],
    ] as const)(
      'wager_transactions_processed_at_matches_status: refuses %s',
      async (_label, overrides) => {
        await expectViolation(insert(overrides), 'wager_transactions_processed_at_matches_status');
      },
    );

    it.each([
      ['REJECTED without a failure code', { status: 'REJECTED', failureCode: null }],
      ['FAILED without a failure code', { status: 'FAILED', failureCode: null }],
      ['PENDING with a failure code', { status: 'PENDING', failureCode: 'INSUFFICIENT_FUNDS' }],
      ['PROCESSED with a failure code', { status: 'PROCESSED', failureCode: 'INSUFFICIENT_FUNDS' }],
      ['FAILED with a business code', { status: 'FAILED', failureCode: 'INSUFFICIENT_FUNDS' }],
      [
        'REJECTED with the infrastructure code',
        { status: 'REJECTED', failureCode: 'INFRASTRUCTURE_FAILURE' },
      ],
    ] as const)(
      'wager_transactions_failure_code_matches_status: refuses %s',
      async (_label, overrides) => {
        await expectViolation(insert(overrides), 'wager_transactions_failure_code_matches_status');
      },
    );

    it.each(['insufficient_funds', '1NSUFFICIENT', 'INSUFFICIENT FUNDS'])(
      'wager_transactions_failure_code_format: refuses %p',
      async (failureCode) => {
        await expectViolation(
          insert({ status: 'REJECTED', failureCode }),
          'wager_transactions_failure_code_format',
        );
      },
    );

    it.each([
      [
        'PENDING_REFERENCE without next_attempt_at',
        { kind: 'ROLLBACK', status: 'PENDING_REFERENCE', nextAttemptAt: null },
      ],
      ['PENDING with next_attempt_at', { status: 'PENDING', nextAttemptAt: new Date() }],
      ['PROCESSED with next_attempt_at', { status: 'PROCESSED', nextAttemptAt: new Date() }],
    ] as const)(
      'wager_transactions_next_attempt_matches_status: refuses %s',
      async (_label, overrides) => {
        await expectViolation(insert(overrides), 'wager_transactions_next_attempt_matches_status');
      },
    );

    it.each([
      ['a BET', { kind: 'BET' }],
      ['a WIN without a reference', { kind: 'WIN', referenceExternalTransactionId: null }],
      ['a LOSS without a reference', { kind: 'LOSS', referenceExternalTransactionId: null }],
    ] as const)(
      'wager_transactions_pending_reference_has_reference: refuses %s waiting in PENDING_REFERENCE',
      async (_label, overrides) => {
        await expectViolation(
          insert({ status: 'PENDING_REFERENCE', ...overrides }),
          'wager_transactions_pending_reference_has_reference',
        );
      },
    );

    it('wager_transactions_reference_link_matches_status: refuses a PROCESSED reversal without its link', async () => {
      await expectViolation(
        insert({ kind: 'REFUND', status: 'PROCESSED', referenceTransactionId: null }),
        'wager_transactions_reference_link_matches_status',
      );
    });

    it('wager_transactions_reference_link_matches_status: refuses a PROCESSED BET with a link', async () => {
      const target = await processed(wallet);

      await expectViolation(
        insert({ status: 'PROCESSED', referenceTransactionId: target.id }),
        'wager_transactions_reference_link_matches_status',
      );
    });

    it.each(['PENDING', 'PENDING_REFERENCE', 'REJECTED', 'FAILED'])(
      'wager_transactions_reference_link_matches_status: refuses a link on a %s transaction',
      async (status) => {
        const target = await processed(wallet);

        await expectViolation(
          insert({ kind: 'ROLLBACK', status, ...referencing(target) }),
          'wager_transactions_reference_link_matches_status',
        );
      },
    );

    it('wager_transactions_no_self_reference: refuses a transaction that references itself', async () => {
      const id = newId();

      await expectViolation(
        insert({
          id,
          kind: 'ROLLBACK',
          status: 'PROCESSED',
          referenceTransactionId: id,
          referenceExternalTransactionId: 'ext-self',
        }),
        'wager_transactions_no_self_reference',
      );
    });

    it.each([
      [
        'an amount without a currency',
        { observedBalanceAmount: '1.00', observedBalanceCurrency: null },
      ],
      [
        'a currency without an amount',
        { observedBalanceAmount: null, observedBalanceCurrency: 'BRL' },
      ],
    ] as const)(
      'wager_transactions_observed_balance_pair: refuses %s',
      async (_label, overrides) => {
        await expectViolation(
          insert({ status: 'REJECTED', ...overrides }),
          'wager_transactions_observed_balance_pair',
        );
      },
    );

    it('wager_transactions_observed_balance_non_negative: refuses a negative observed balance', async () => {
      await expectViolation(
        insert({
          status: 'REJECTED',
          observedBalanceAmount: '-1.00',
          observedBalanceCurrency: 'BRL',
        }),
        'wager_transactions_observed_balance_non_negative',
      );
    });

    it('wager_transactions_observed_balance_non_negative: refuses a NaN observed balance', async () => {
      await expectViolation(
        insert({
          status: 'REJECTED',
          observedBalanceAmount: 'NaN',
          observedBalanceCurrency: 'BRL',
        }),
        'wager_transactions_observed_balance_non_negative',
      );
    });

    it('wager_transactions_observed_balance_non_negative: still accepts no observed balance at all', async () => {
      const row = txFor(wallet, {
        status: 'REJECTED',
        observedBalanceAmount: null,
        observedBalanceCurrency: null,
      });
      await insertTx(db.sql, row);

      expect(
        await db.sql('SELECT observed_balance_amount FROM wager_transactions WHERE id = ?', [
          row.id,
        ]),
      ).toEqual([{ observed_balance_amount: null }]);
    });

    it('wager_transactions_observed_balance_currency_format: refuses a malformed observed currency', async () => {
      await expectViolation(
        insert({
          status: 'REJECTED',
          observedBalanceAmount: '1.00',
          observedBalanceCurrency: 'brl',
        }),
        'wager_transactions_observed_balance_currency_format',
      );
    });

    it.each([
      [
        'PROCESSED without an observed balance',
        { status: 'PROCESSED', observedBalanceAmount: null, observedBalanceCurrency: null },
      ],
      [
        'PROCESSED observing another currency',
        { status: 'PROCESSED', observedBalanceAmount: '1.00', observedBalanceCurrency: 'USD' },
      ],
      [
        'PENDING with an observed balance',
        { status: 'PENDING', observedBalanceAmount: '1.00', observedBalanceCurrency: 'BRL' },
      ],
      [
        'PENDING_REFERENCE with an observed balance',
        {
          kind: 'ROLLBACK',
          status: 'PENDING_REFERENCE',
          observedBalanceAmount: '1.00',
          observedBalanceCurrency: 'BRL',
        },
      ],
      [
        'FAILED with an observed balance',
        { status: 'FAILED', observedBalanceAmount: '1.00', observedBalanceCurrency: 'BRL' },
      ],
    ] as const)(
      'wager_transactions_observed_balance_matches_status: refuses %s',
      async (_label, overrides) => {
        await expectViolation(
          insert(overrides),
          'wager_transactions_observed_balance_matches_status',
        );
      },
    );
  });

  describe('wager_transactions_guard', () => {
    /** A stored transaction in `status`; a PROCESSED one is committed with its movement. */
    function stored(status: string): Promise<WagerTransactionRow> {
      return status === 'PROCESSED'
        ? processed(wallet)
        : insertTransaction(db, { walletId: wallet.id, playerId: wallet.playerId, status });
    }

    it.each(['PENDING', 'PROCESSED'])(
      'DELETE branch: refuses to delete a %s transaction',
      async (status) => {
        const row = await stored(status);

        await expectViolation(
          db.sql('DELETE FROM wager_transactions WHERE id = ?', [row.id]),
          'wager_transactions_no_delete',
        );
      },
    );

    it.each(['PROCESSED', 'REJECTED', 'FAILED'])(
      'terminal branch: refuses any UPDATE of a %s transaction, even one that changes nothing',
      async (status) => {
        const row = await stored(status);

        await expectViolation(
          db.sql('UPDATE wager_transactions SET attempts = attempts WHERE id = ?', [row.id]),
          'wager_transactions_terminal_immutable',
        );
      },
    );

    it.each([
      ['id', (): unknown => newId()],
      ['provider_id', (): unknown => 'provider-2'],
      ['external_transaction_id', (): unknown => `ext-${newId()}`],
      ['idempotency_key', (): unknown => `key-${newId()}`],
      ['payload_hash', (): unknown => payloadHash()],
      ['wallet_id', (): unknown => otherWallet.id],
      ['player_id', (): unknown => 'player-other'],
      ['round_id', (): unknown => 'round-2'],
      ['game_id', (): unknown => 'game-2'],
      ['kind', (): unknown => 'LOSS'],
      ['amount', (): unknown => '20.00'],
      ['currency', (): unknown => 'USD'],
      ['reference_external_transaction_id', (): unknown => 'ext-bet'],
      ['created_at', (): unknown => new Date(Date.now() + 1_000)],
    ] as const)('identity branch: refuses a change of %s', async (column, value) => {
      // A PENDING WIN, so every new value would pass the CHECKs: only identity is at stake.
      const row = await insertTransaction(db, {
        walletId: wallet.id,
        playerId: wallet.playerId,
        kind: 'WIN',
      });

      await expectViolation(
        db.sql(`UPDATE wager_transactions SET ${column} = ? WHERE id = ?`, [value(), row.id]),
        'wager_transactions_identity_immutable',
      );
    });

    it('transition branch: refuses going back from PENDING_REFERENCE to PENDING', async () => {
      const row = await insertTransaction(db, {
        walletId: wallet.id,
        playerId: wallet.playerId,
        kind: 'ROLLBACK',
        status: 'PENDING_REFERENCE',
      });

      await expectViolation(
        db.sql(
          "UPDATE wager_transactions SET status = 'PENDING', next_attempt_at = NULL WHERE id = ?",
          [row.id],
        ),
        'wager_transactions_valid_transition',
      );
    });

    it('accepts the valid transitions of the mutable columns', async () => {
      const row = await insertTransaction(db, {
        walletId: wallet.id,
        playerId: wallet.playerId,
        kind: 'ROLLBACK',
      });
      const at = new Date();
      await db.sql(
        "UPDATE wager_transactions SET status = 'PENDING_REFERENCE', next_attempt_at = ? WHERE id = ?",
        [at, row.id],
      );
      await db.sql(
        'UPDATE wager_transactions SET attempts = attempts + 1, next_attempt_at = ? WHERE id = ?',
        [new Date(at.getTime() + 2_000), row.id],
      );
      await db.sql(
        `UPDATE wager_transactions
            SET status = 'REJECTED', failure_code = 'REFERENCE_NOT_FOUND', next_attempt_at = NULL, processed_at = ?
          WHERE id = ?`,
        [at, row.id],
      );

      const [stored] = await db.sql<{ status: string; attempts: number }>(
        'SELECT status, attempts FROM wager_transactions WHERE id = ?',
        [row.id],
      );
      expect(stored).toEqual({ status: 'REJECTED', attempts: 1 });
    });

    it('accepts PENDING to PROCESSED, with the debit and its entry in the same transaction', async () => {
      const row = await insertTransaction(db, { walletId: wallet.id, playerId: wallet.playerId });

      await db.runner.run(async () => {
        const em = db.runner.transactionalEntityManager();
        const sql = sqlOf(em);
        const after = shifted(await storedBalance(sql, wallet.id), row.amount, 'DEBIT');
        await sql(
          `UPDATE wager_transactions
              SET status = 'PROCESSED', processed_at = ?, observed_balance_amount = ?, observed_balance_currency = 'BRL'
            WHERE id = ?`,
          [new Date(), after, row.id],
        );
        await appendMovement(em, row);
      });

      expect(await db.sql('SELECT status FROM wager_transactions WHERE id = ?', [row.id])).toEqual([
        { status: 'PROCESSED' },
      ]);
      await expectConsistent(wallet.id);
    });
  });

  describe('wager_transactions_processed_has_ledger_entry (deferred to COMMIT)', () => {
    async function isStored(id: string): Promise<boolean> {
      return (await db.sql('SELECT 1 FROM wager_transactions WHERE id = ?', [id])).length === 1;
    }

    /** A PROCESSED row of `kind` that would move the balance, ready to INSERT. */
    async function processedRow(kind: string): Promise<WagerTransactionRow> {
      if (kind === 'OPENING') {
        const { wallet: empty } = await openEmptyWallet(db);
        return txFor(empty, { kind, amount: '10.00', observedBalanceAmount: '10.00' });
      }
      const reference =
        kind === 'REFUND' || kind === 'ROLLBACK' ? referencing(await processed(wallet)) : {};
      return txFor(wallet, { kind, status: 'PROCESSED', ...reference });
    }

    it.each(['BET', 'WIN', 'REFUND', 'ROLLBACK', 'OPENING'])(
      'refuses at COMMIT a PROCESSED %s inserted without its ledger entry, after the INSERT itself passed',
      async (kind) => {
        const row = await processedRow(kind);
        let inserted = false;

        await expectViolation(
          inTransaction(async (sql) => {
            await insertTx(sql, row);
            inserted = true;
          }),
          'wager_transactions_processed_has_ledger_entry',
        );
        expect(inserted).toBe(true);
        expect(await isStored(row.id)).toBe(false);
      },
    );

    it.each(['WIN', 'REFUND', 'ROLLBACK'])(
      'refuses at COMMIT a %s moved from PENDING_REFERENCE to PROCESSED without its ledger entry',
      async (kind) => {
        const bet = await processed(wallet);
        const row = await insertTransaction(db, {
          walletId: wallet.id,
          playerId: wallet.playerId,
          kind,
          status: 'PENDING_REFERENCE',
          referenceExternalTransactionId: bet.externalTransactionId,
        });
        let updated = false;

        await expectViolation(
          inTransaction(async (sql) => {
            await sql(
              `UPDATE wager_transactions
                  SET status = 'PROCESSED', reference_transaction_id = ?, next_attempt_at = NULL,
                      processed_at = ?, observed_balance_amount = '1.00', observed_balance_currency = 'BRL'
                WHERE id = ?`,
              [bet.id, new Date(), row.id],
            );
            updated = true;
          }),
          'wager_transactions_processed_has_ledger_entry',
        );
        expect(updated).toBe(true);
        expect(
          await db.sql('SELECT status FROM wager_transactions WHERE id = ?', [row.id]),
        ).toEqual([{ status: 'PENDING_REFERENCE' }]);
      },
    );

    it('refuses at COMMIT a BET moved from PENDING to PROCESSED without its ledger entry', async () => {
      const row = await insertTransaction(db, { walletId: wallet.id, playerId: wallet.playerId });

      await expectViolation(
        db.sql(
          `UPDATE wager_transactions
              SET status = 'PROCESSED', processed_at = ?, observed_balance_amount = '1.00', observed_balance_currency = 'BRL'
            WHERE id = ?`,
          [new Date(), row.id],
        ),
        'wager_transactions_processed_has_ledger_entry',
      );
      expect(await db.sql('SELECT status FROM wager_transactions WHERE id = ?', [row.id])).toEqual([
        { status: 'PENDING' },
      ]);
    });

    it('accepts a PROCESSED LOSS without a ledger entry, inserted or moved from PENDING', async () => {
      const inserted = txFor(wallet, { kind: 'LOSS', status: 'PROCESSED' });
      await insertTx(db.sql, inserted);
      const pending = await insertTransaction(db, {
        walletId: wallet.id,
        playerId: wallet.playerId,
        kind: 'LOSS',
      });
      await db.sql(
        `UPDATE wager_transactions
            SET status = 'PROCESSED', processed_at = ?, observed_balance_amount = '1.00', observed_balance_currency = 'BRL'
          WHERE id = ?`,
        [new Date(), pending.id],
      );

      expect(await isStored(inserted.id)).toBe(true);
      expect(
        await db.sql('SELECT status FROM wager_transactions WHERE id = ?', [pending.id]),
      ).toEqual([{ status: 'PROCESSED' }]);
    });

    it.each(['REJECTED', 'FAILED'])('accepts a %s BET without a ledger entry', async (status) => {
      const row = txFor(wallet, { status });
      await insertTx(db.sql, row);

      expect(await isStored(row.id)).toBe(true);
    });
  });
});

describe('wallet_ledger_entries', () => {
  describe('keys', () => {
    it('wallet_ledger_entries_pkey: refuses a second entry with the same id', async () => {
      const { wallet, openingEntry } = await openWallet(db);

      await expectUniqueViolation(
        inTransaction((sql) =>
          move(sql, wallet, {
            kind: 'WIN',
            direction: 'CREDIT',
            before: '100.00',
            after: '110.00',
            entry: { id: openingEntry?.id as string },
          }),
        ),
        'wallet_ledger_entries_pkey',
      );
    });

    it('wallet_ledger_entries_wallet_version_key: refuses a second entry for the same wallet version', async () => {
      const { wallet } = await openWallet(db);

      await expectUniqueViolation(
        inTransaction(async (sql) => {
          await move(sql, wallet, {
            kind: 'WIN',
            direction: 'CREDIT',
            before: '100.00',
            after: '110.00',
          });
          // Matches the wallet (version 2, 110.00), continues the entry of version 1 and has a
          // PROCESSED WIN of its own: only the uniqueness of version 2 is broken.
          const win = txFor(wallet, {
            kind: 'WIN',
            status: 'PROCESSED',
            observedBalanceAmount: '110.00',
          });
          await insertTx(sql, win);
          await insertEntry(
            sql,
            entryFor(wallet, win.id, {
              balanceBefore: '100.00',
              balanceAfter: '110.00',
              walletVersion: 2,
            }),
          );
        }),
        'wallet_ledger_entries_wallet_version_key',
      );
      await expectBalanced(wallet.id, '100.00', 1);
    });

    it('wallet_ledger_entries_transaction_wallet_key: refuses a second entry of one transaction in one wallet', async () => {
      const { wallet } = await openWallet(db);

      await expectUniqueViolation(
        inTransaction(async (sql) => {
          const first = await move(sql, wallet, {
            kind: 'WIN',
            direction: 'CREDIT',
            before: '100.00',
            after: '110.00',
          });
          await move(sql, wallet, {
            kind: 'WIN',
            direction: 'CREDIT',
            before: '110.00',
            after: '120.00',
            version: 3,
            transactionId: first.transactionId,
          });
        }),
        'wallet_ledger_entries_transaction_wallet_key',
      );
    });

    it('wallet_ledger_entries_wallet_fkey: refuses an entry of a missing wallet (with the triggers off)', async () => {
      const { wallet, openingTransaction } = await openWallet(db);
      const ghost = walletRow();

      await expectViolation(
        withoutTriggers('wallet_ledger_entries', (sql) =>
          insertEntry(sql, entryFor(ghost, openingTransaction?.id as string)),
        ),
        'wallet_ledger_entries_wallet_fkey',
      );
      await expectBalanced(wallet.id, '100.00', 1);
    });

    it('wallet_ledger_entries_transaction_fkey: refuses an entry of a missing transaction (with the triggers off)', async () => {
      const { wallet } = await openWallet(db);

      await expectViolation(
        withoutTriggers('wallet_ledger_entries', (sql) =>
          insertEntry(sql, entryFor(wallet, newId())),
        ),
        'wallet_ledger_entries_transaction_fkey',
      );
    });
  });

  describe('checks', () => {
    it('wallet_ledger_entries_arithmetic: refuses an entry whose balances do not add up', async () => {
      const { wallet } = await openWallet(db);

      // The wallet goes to 130.00 and the entry ends there, continuing 100.00, but moves 10.00:
      // everything the trigger compares holds, only the arithmetic does not.
      await expectViolation(
        inTransaction((sql) =>
          move(sql, wallet, {
            kind: 'WIN',
            direction: 'CREDIT',
            amount: '10.00',
            before: '100.00',
            after: '130.00',
          }),
        ),
        'wallet_ledger_entries_arithmetic',
      );
      await expectBalanced(wallet.id, '100.00', 1);
    });

    // The BEFORE INSERT trigger compares the entry with its wallet, the previous entry and the
    // transaction first: an entry that passes it has the transaction's valid amount and direction,
    // the wallet's valid currency, version and balance, and a balance_before equal to a stored
    // balance_after (or zero). So these declarative checks are reached with the triggers off; they
    // still hold if a trigger is disabled.
    it.each([
      ['wallet_ledger_entries_direction_valid', { direction: 'UP', balanceAfter: '90.00' }],
      ['wallet_ledger_entries_amount_positive', { amount: '0.00', balanceAfter: '100.00' }],
      ['wallet_ledger_entries_amount_positive', { amount: 'NaN', balanceAfter: 'NaN' }],
      ['wallet_ledger_entries_currency_format', { currency: 'brl' }],
      [
        'wallet_ledger_entries_balances_non_negative',
        { balanceBefore: '-10.00', balanceAfter: '0.00' },
      ],
      // NaN plus anything is NaN and NaN equals NaN in numeric, so the arithmetic holds here.
      [
        'wallet_ledger_entries_balances_non_negative',
        { balanceBefore: 'NaN', balanceAfter: 'NaN' },
      ],
      ['wallet_ledger_entries_wallet_version_positive', { walletVersion: 0 }],
    ] as const)(
      '%s: refuses the entry %p (with the triggers off)',
      async (constraint, overrides) => {
        const { wallet } = await openWallet(db);

        await expectViolation(
          withoutTriggers('wallet_ledger_entries', async (sql) => {
            const win = txFor(wallet, { kind: 'WIN', status: 'PROCESSED' });
            await insertTx(sql, win);
            await insertEntry(sql, entryFor(wallet, win.id, overrides));
          }),
          constraint,
        );
      },
    );

    it.each([
      ['balance_before', { balanceBefore: 'NaN' }],
      ['balance_after', { balanceAfter: 'NaN' }],
    ] as const)(
      'wallet_ledger_entries_balances_non_negative: refuses a NaN %s on its own',
      async (_column, overrides) => {
        const { wallet } = await openWallet(db);
        const entry = (transactionId: string) => entryFor(wallet, transactionId, overrides);

        // With the arithmetic in place, a NaN on one side never adds up, so it is refused first...
        await expectViolation(
          withoutTriggers('wallet_ledger_entries', async (sql) => {
            const win = txFor(wallet, { kind: 'WIN', status: 'PROCESSED' });
            await insertTx(sql, win);
            await insertEntry(sql, entry(win.id));
          }),
          'wallet_ledger_entries_arithmetic',
        );
        // ...and without it, the non-negative CHECK refuses that one column by itself.
        await expectViolation(
          withoutLedgerArithmetic(async (sql) => {
            const win = txFor(wallet, { kind: 'WIN', status: 'PROCESSED' });
            await insertTx(sql, win);
            await insertEntry(sql, entry(win.id));
          }),
          'wallet_ledger_entries_balances_non_negative',
        );
        await expectBalanced(wallet.id, '100.00', 1);
      },
    );
  });

  describe('wallet_ledger_entries_append_only', () => {
    it('refuses an UPDATE of an entry', async () => {
      const { openingEntry } = await openWallet(db);

      await expectViolation(
        db.sql('UPDATE wallet_ledger_entries SET created_at = created_at WHERE id = ?', [
          openingEntry?.id,
        ]),
        'wallet_ledger_entries_append_only',
      );
    });

    it('refuses a DELETE of an entry', async () => {
      const { wallet, openingEntry } = await openWallet(db);

      await expectViolation(
        db.sql('DELETE FROM wallet_ledger_entries WHERE id = ?', [openingEntry?.id]),
        'wallet_ledger_entries_append_only',
      );
      await expectBalanced(wallet.id, '100.00', 1);
    });

    it('refuses a TRUNCATE of the ledger, also one that cascades to the house counterparts', async () => {
      const { wallet } = await openWallet(db);

      // The counterparts' foreign key refuses a plain TRUNCATE before any trigger runs (0A000)...
      expect(await failureOf(db.sql('TRUNCATE wallet_ledger_entries'))).toMatchObject({
        code: '0A000',
      });
      // ...and the append-only trigger refuses the one that would empty both tables.
      await expectViolation(
        db.sql('TRUNCATE wallet_ledger_entries CASCADE'),
        'wallet_ledger_entries_append_only',
      );
      await expectBalanced(wallet.id, '100.00', 1);
    });
  });

  describe('wallet_ledger_entries_match_sources', () => {
    it('wallet branch: refuses an entry of a missing wallet, before the foreign key is checked', async () => {
      const { openingTransaction } = await openWallet(db);

      await expectViolation(
        insertEntry(db.sql, entryFor(walletRow(), openingTransaction?.id as string)),
        'wallet_ledger_entries_matches_wallet',
      );
    });

    it('wallet branch: refuses an entry for a version the wallet is not at', async () => {
      const { wallet } = await openWallet(db);

      // The wallet is still at version 1 with 100.00; the entry is for version 2.
      await expectViolation(
        inTransaction(async (sql) => {
          const win = txFor(wallet, { kind: 'WIN', status: 'PROCESSED' });
          await insertTx(sql, win);
          await insertEntry(sql, entryFor(wallet, win.id));
        }),
        'wallet_ledger_entries_matches_wallet',
      );
    });

    it('wallet branch: refuses an entry whose final balance differs from the wallet', async () => {
      const { wallet } = await openWallet(db);

      await expectViolation(
        inTransaction((sql) =>
          move(sql, wallet, {
            kind: 'WIN',
            direction: 'CREDIT',
            before: '100.00',
            after: '110.00',
            amount: '10.00',
            entry: { amount: '11.00', balanceAfter: '111.00' },
          }),
        ),
        'wallet_ledger_entries_matches_wallet',
      );
    });

    it('wallet branch: refuses an entry in another currency than the wallet', async () => {
      const { wallet } = await openWallet(db);

      await expectViolation(
        inTransaction((sql) =>
          move(sql, wallet, {
            kind: 'WIN',
            direction: 'CREDIT',
            before: '100.00',
            after: '110.00',
            entry: { currency: 'USD' },
          }),
        ),
        'wallet_ledger_entries_matches_wallet',
      );
    });

    it('transaction branch: refuses an entry of a missing transaction', async () => {
      const { wallet } = await openWallet(db);

      // Matches the wallet as it is (version 1, 100.00) and starts from zero as a first entry
      // does, so the transaction is what fails.
      await expectViolation(
        insertEntry(
          db.sql,
          entryFor(wallet, newId(), {
            amount: '100.00',
            balanceBefore: '0.00',
            balanceAfter: '100.00',
            walletVersion: 1,
          }),
        ),
        'wallet_ledger_entries_matches_transaction',
      );
    });

    it('transaction branch: refuses a transaction of another wallet', async () => {
      const { wallet } = await openWallet(db);
      const { wallet: other } = await openEmptyWallet(db);
      const foreign = await processed(other, { kind: 'WIN' });

      await expectViolation(
        inTransaction((sql) =>
          move(sql, wallet, {
            kind: 'WIN',
            direction: 'CREDIT',
            before: '100.00',
            after: '110.00',
            transactionId: foreign.id,
          }),
        ),
        'wallet_ledger_entries_matches_transaction',
      );
    });

    it.each(['REJECTED', 'PENDING', 'FAILED'])(
      'transaction branch: refuses a %s transaction',
      async (status) => {
        const { wallet } = await openWallet(db);
        const notProcessed = await insertTransaction(db, {
          walletId: wallet.id,
          playerId: wallet.playerId,
          kind: 'WIN',
          status,
        });

        await expectViolation(
          inTransaction((sql) =>
            move(sql, wallet, {
              kind: 'WIN',
              direction: 'CREDIT',
              before: '100.00',
              after: '110.00',
              transactionId: notProcessed.id,
            }),
          ),
          'wallet_ledger_entries_matches_transaction',
        );
      },
    );

    it('transaction branch: refuses an amount that differs from the transaction', async () => {
      const { wallet } = await openWallet(db);

      await expectViolation(
        inTransaction((sql) =>
          move(sql, wallet, {
            kind: 'WIN',
            direction: 'CREDIT',
            before: '100.00',
            after: '120.00',
            amount: '20.00',
            transaction: { amount: '10.00' },
          }),
        ),
        'wallet_ledger_entries_matches_transaction',
      );
    });

    it('transaction branch: refuses a transaction in another currency', async () => {
      const { wallet } = await openWallet(db);

      await expectViolation(
        inTransaction((sql) =>
          move(sql, wallet, {
            kind: 'WIN',
            direction: 'CREDIT',
            before: '100.00',
            after: '110.00',
            transaction: { currency: 'USD', observedBalanceCurrency: 'USD' },
          }),
        ),
        'wallet_ledger_entries_matches_transaction',
      );
    });

    it.each([
      ['a LOSS as a debit', 'LOSS', 'DEBIT'],
      ['a LOSS as a credit', 'LOSS', 'CREDIT'],
      ['a BET as a credit', 'BET', 'CREDIT'],
      ['a WIN as a debit', 'WIN', 'DEBIT'],
      ['a REFUND as a debit', 'REFUND', 'DEBIT'],
    ] as const)('direction branch: refuses %s', async (_label, kind, direction) => {
      const { wallet } = await openWallet(db);
      const reference = kind === 'REFUND' ? referencing(await processed(wallet)) : {};

      // From the wallet as it stands, so every check before the direction passes.
      await expectViolation(
        inTransaction((sql) => move(sql, wallet, { kind, direction, transaction: reference })),
        'wallet_ledger_entries_direction_matches_kind',
      );
    });

    it('direction branch: refuses an OPENING as a debit', async () => {
      // An OPENING entry only exists at version 1, written with its wallet; here it is a debit
      // whose balances read as a credit, so the trigger refuses it before the arithmetic does.
      const opened = walletRow({ balance: '10.00' });
      const opening = txFor(opened, {
        kind: 'OPENING',
        amount: '10.00',
        observedBalanceAmount: '10.00',
      });

      await expectViolation(
        inTransaction(async (sql) => {
          await insertWallet(sql, opened);
          await insertTx(sql, opening);
          await insertEntry(
            sql,
            entryFor(opened, opening.id, {
              direction: 'DEBIT',
              amount: '10.00',
              balanceBefore: '0.00',
              balanceAfter: '10.00',
              walletVersion: 1,
            }),
          );
        }),
        'wallet_ledger_entries_direction_matches_kind',
      );
      expect(await db.sql('SELECT 1 FROM wallets WHERE id = ?', [opened.id])).toEqual([]);
    });

    it.each([
      ['a ROLLBACK of a BET as a debit', 'BET', 'DEBIT'],
      ['a ROLLBACK of a WIN as a credit', 'WIN', 'CREDIT'],
      ['a ROLLBACK of a REFUND as a credit', 'REFUND', 'CREDIT'],
      ['a ROLLBACK of a LOSS', 'LOSS', 'CREDIT'],
    ] as const)('direction branch: refuses %s', async (_label, referenceKind, direction) => {
      const { wallet } = await openWallet(db);
      const target = await referenceOfKind(wallet, referenceKind);

      await expectViolation(
        inTransaction((sql) =>
          move(sql, wallet, { kind: 'ROLLBACK', direction, transaction: referencing(target) }),
        ),
        'wallet_ledger_entries_direction_matches_kind',
      );
    });

    it.each([
      ['a BET as a debit', 'BET', 'DEBIT', undefined],
      ['a WIN as a credit', 'WIN', 'CREDIT', undefined],
      ['a REFUND as a credit', 'REFUND', 'CREDIT', 'BET'],
      ['a ROLLBACK of a BET as a credit', 'ROLLBACK', 'CREDIT', 'BET'],
      ['a ROLLBACK of a WIN as a debit', 'ROLLBACK', 'DEBIT', 'WIN'],
      ['a ROLLBACK of a REFUND as a debit', 'ROLLBACK', 'DEBIT', 'REFUND'],
    ] as const)('accepts %s', async (_label, kind, direction, referenceKind) => {
      const { wallet } = await openWallet(db);
      const reference =
        referenceKind === undefined
          ? {}
          : referencing(await referenceOfKind(wallet, referenceKind));

      const entry = await inTransaction((sql) =>
        move(sql, wallet, { kind, direction, transaction: reference }),
      );

      // A wallet opened with a balance has one entry per version.
      await expectBalanced(wallet.id, entry.balanceAfter, entry.walletVersion);
    });
  });

  describe('wallet_ledger_entries_match_sources: chain branch', () => {
    it('refuses an entry whose balance_before is not the balance_after of the previous entry', async () => {
      const { wallet } = await openWallet(db);

      await expectViolation(
        inTransaction((sql) =>
          move(sql, wallet, {
            kind: 'WIN',
            direction: 'CREDIT',
            before: '95.00',
            after: '105.00',
          }),
        ),
        'wallet_ledger_entries_continues_previous_entry',
      );
      await expectBalanced(wallet.id, '100.00', 1);
    });

    it('refuses a first entry that does not start from zero', async () => {
      const { wallet } = await openEmptyWallet(db);

      await expectViolation(
        inTransaction((sql) =>
          move(sql, wallet, {
            kind: 'WIN',
            direction: 'CREDIT',
            before: '5.00',
            after: '15.00',
          }),
        ),
        'wallet_ledger_entries_continues_previous_entry',
      );
      await expectBalanced(wallet.id, '0.00', 0);
    });

    it('refuses an entry with no previous one above version 2, even from zero', async () => {
      const { wallet } = await openEmptyWallet(db);

      await expectViolation(
        inTransaction(async (sql) => {
          // Version 2 moves without an entry, so the entry of version 3 has nothing to continue.
          await sql('UPDATE wallets SET balance = ?, version = ? WHERE id = ?', [
            '5.00',
            2,
            wallet.id,
          ]);
          await move(sql, wallet, {
            kind: 'WIN',
            direction: 'CREDIT',
            amount: '20.00',
            before: '0.00',
            after: '20.00',
            version: 3,
          });
        }),
        'wallet_ledger_entries_continues_previous_entry',
      );
      await expectBalanced(wallet.id, '0.00', 0);
    });

    it('accepts the first movement of a wallet opened with zero: version 2, from zero', async () => {
      const { wallet } = await openEmptyWallet(db);

      await inTransaction((sql) =>
        move(sql, wallet, { kind: 'WIN', direction: 'CREDIT', before: '0.00', after: '10.00' }),
      );

      await expectBalanced(wallet.id, '10.00', 1);
    });

    it('accepts entries that continue one another across transactions', async () => {
      const { wallet } = await openWallet(db);
      await inTransaction((sql) =>
        move(sql, wallet, { kind: 'WIN', direction: 'CREDIT', before: '100.00', after: '110.00' }),
      );
      await inTransaction((sql) =>
        move(sql, wallet, {
          kind: 'BET',
          direction: 'DEBIT',
          amount: '30.00',
          before: '110.00',
          after: '80.00',
          version: 3,
        }),
      );

      await expectBalanced(wallet.id, '80.00', 3);
    });
  });

  describe('wallet_ledger_entries_match_sources: opening branch', () => {
    it('refuses an OPENING entry outside wallet version 1, even one that continues the chain', async () => {
      const { wallet } = await openEmptyWallet(db);

      await expectViolation(
        inTransaction(async (sql) => {
          await move(sql, wallet, {
            kind: 'WIN',
            direction: 'CREDIT',
            before: '0.00',
            after: '10.00',
          });
          await move(sql, wallet, {
            kind: 'OPENING',
            direction: 'CREDIT',
            before: '10.00',
            after: '20.00',
            version: 3,
          });
        }),
        'wallet_ledger_entries_opening_is_first_entry',
      );
      await expectBalanced(wallet.id, '0.00', 0);
    });

    it('refuses an entry at wallet version 1 whose transaction is not the OPENING', async () => {
      const opened = walletRow({ balance: '10.00' });
      const win = txFor(opened, {
        kind: 'WIN',
        status: 'PROCESSED',
        amount: '10.00',
        observedBalanceAmount: '10.00',
      });

      await expectViolation(
        inTransaction(async (sql) => {
          await insertWallet(sql, opened);
          await insertTx(sql, win);
          await insertEntry(
            sql,
            entryFor(opened, win.id, {
              amount: '10.00',
              balanceBefore: '0.00',
              balanceAfter: '10.00',
              walletVersion: 1,
            }),
          );
        }),
        'wallet_ledger_entries_opening_is_first_entry',
      );
      expect(await db.sql('SELECT 1 FROM wallets WHERE id = ?', [opened.id])).toEqual([]);
    });
  });

  // Each forges a wallet balance that differs from the sum of its ledger, with every other rule
  // satisfied: the arithmetic of the entry, its final balance and version, and its transaction.
  describe('forged divergences between balance and ledger', () => {
    it('refuses a wallet going from 100.00 to 80.00 with an entry DEBIT 50.00 from 130.00', async () => {
      const { wallet } = await openWallet(db);

      await expectViolation(
        inTransaction((sql) =>
          move(sql, wallet, {
            kind: 'BET',
            direction: 'DEBIT',
            amount: '50.00',
            before: '130.00',
            after: '80.00',
          }),
        ),
        'wallet_ledger_entries_continues_previous_entry',
      );
      await expectBalanced(wallet.id, '100.00', 1);
    });

    it('refuses a new wallet with 100.00 whose opening entry is CREDIT 30.00 from 70.00', async () => {
      const opened = walletRow({ balance: '100.00' });
      const opening = txFor(opened, {
        kind: 'OPENING',
        amount: '30.00',
        observedBalanceAmount: '100.00',
      });

      await expectViolation(
        inTransaction(async (sql) => {
          await insertWallet(sql, opened);
          await insertTx(sql, opening);
          await insertEntry(
            sql,
            entryFor(opened, opening.id, {
              amount: '30.00',
              balanceBefore: '70.00',
              balanceAfter: '100.00',
              walletVersion: 1,
            }),
          );
        }),
        'wallet_ledger_entries_continues_previous_entry',
      );
      expect(await db.sql('SELECT 1 FROM wallets WHERE id = ?', [opened.id])).toEqual([]);
    });

    it('refuses an entry at version 1 on a wallet with 0.00 that leaves the balance unchanged', async () => {
      const { wallet } = await openEmptyWallet(db);

      await expectViolation(
        inTransaction(async (sql) => {
          const bet = txFor(wallet, {
            kind: 'BET',
            status: 'PROCESSED',
            amount: '50.00',
            observedBalanceAmount: '0.00',
          });
          await insertTx(sql, bet);
          // DEBIT 50.00 from 50.00 to 0.00 adds up and ends at the wallet's 0.00, version 1.
          await insertEntry(
            sql,
            entryFor(wallet, bet.id, {
              direction: 'DEBIT',
              amount: '50.00',
              balanceBefore: '50.00',
              balanceAfter: '0.00',
              walletVersion: 1,
            }),
          );
        }),
        'wallet_ledger_entries_continues_previous_entry',
      );
      await expectBalanced(wallet.id, '0.00', 0);
    });

    it('refuses an OPENING crediting a wallet at version 2', async () => {
      const { wallet } = await openEmptyWallet(db);

      await expectViolation(
        inTransaction((sql) =>
          move(sql, wallet, {
            kind: 'OPENING',
            direction: 'CREDIT',
            before: '0.00',
            after: '10.00',
          }),
        ),
        'wallet_ledger_entries_opening_is_first_entry',
      );
      await expectBalanced(wallet.id, '0.00', 0);
    });

    it('refuses a wallet going from 100.00 to 90.00 with a WIN entry CREDIT 40.00 from 50.00', async () => {
      const { wallet } = await openWallet(db);

      await expectViolation(
        inTransaction((sql) =>
          move(sql, wallet, {
            kind: 'WIN',
            direction: 'CREDIT',
            amount: '40.00',
            before: '50.00',
            after: '90.00',
          }),
        ),
        'wallet_ledger_entries_continues_previous_entry',
      );
      await expectBalanced(wallet.id, '100.00', 1);
    });
  });
});

/** A PROCESSED transaction of `kind` on the wallet, committed with its movement, as the target of a ROLLBACK. */
async function referenceOfKind(wallet: WalletRow, kind: string): Promise<WagerTransactionRow> {
  if (kind === 'REFUND') {
    const bet = await processed(wallet);
    return processed(wallet, { kind: 'REFUND', ...referencing(bet) });
  }
  return processed(wallet, { kind });
}

describe('inbox_messages', () => {
  const inbox = (overrides: Record<string, unknown> = {}) => ({
    consumerName: 'wager-consumer',
    messageId: `message-${newId()}`,
    payloadHash: payloadHash(),
    receivedAt: new Date(),
    processedAt: null,
    ...overrides,
  });
  const insertInbox = (row: Record<string, unknown>) =>
    insertRow(db.sql, db.orm, InboxMessageRecord, row);

  it('inbox_messages_pkey: refuses the same message twice for the same consumer', async () => {
    const first = inbox();
    await insertInbox(first);

    await expectUniqueViolation(
      insertInbox(inbox({ messageId: first.messageId })),
      'inbox_messages_pkey',
    );
  });

  it('inbox_messages_pkey: accepts the same message for another consumer', async () => {
    const first = inbox();
    await insertInbox(first);

    await insertInbox(inbox({ messageId: first.messageId, consumerName: 'audit-consumer' }));
  });

  it.each(['consumerName', 'messageId', 'payloadHash'])(
    'inbox_messages_identifiers_not_blank: refuses a blank %s',
    async (field) => {
      await expectViolation(
        insertInbox(inbox({ [field]: ' ' })),
        'inbox_messages_identifiers_not_blank',
      );
    },
  );

  it.each([
    ['uppercase hex', 'A'.repeat(64)],
    ['63 characters', 'a'.repeat(63)],
    ['a non-hex character', `${'a'.repeat(63)}g`],
    ['a newline as the last character', `${'a'.repeat(63)}\n`],
  ])('inbox_messages_payload_hash_format: refuses %s', async (_label, hash) => {
    await expectViolation(
      insertInbox(inbox({ payloadHash: hash })),
      'inbox_messages_payload_hash_format',
    );
  });

  it('inbox_messages_payload_hash_format: accepts 64 lowercase hex characters', async () => {
    await insertInbox(inbox({ payloadHash: payloadHash() }));
    await insertInbox(inbox({ payloadHash: '0123456789abcdef'.repeat(4) }));
  });

  describe('inbox_messages_guard', () => {
    const BY_KEY = 'WHERE consumer_name = ? AND message_id = ?';

    /** A stored message, processed when `processedAt` is given; returns its key. */
    async function stored(processedAt: Date | null = null): Promise<[string, string]> {
      const row = inbox({ processedAt });
      await insertInbox(row);
      return [row.consumerName, row.messageId];
    }

    async function processedOf(key: [string, string]): Promise<boolean[]> {
      const rows = await db.sql<{ processed: boolean }>(
        `SELECT processed_at IS NOT NULL AS processed FROM inbox_messages ${BY_KEY}`,
        key,
      );
      return rows.map((row) => row.processed);
    }

    it('accepts marking a received message processed, as the repository does', async () => {
      const key = await stored();

      await db.sql(
        `UPDATE inbox_messages SET processed_at = ? ${BY_KEY} AND processed_at IS NULL`,
        [new Date(), ...key],
      );

      expect(await processedOf(key)).toEqual([true]);
    });

    it.each([
      ['received', null],
      ['processed', new Date()],
    ] as const)('inbox_messages_no_delete: refuses to delete a %s message', async (_label, at) => {
      const key = await stored(at);

      await expectGuardRefusal(
        db.sql(`DELETE FROM inbox_messages ${BY_KEY}`, key),
        'inbox_messages_no_delete',
      );
      expect(await processedOf(key)).toEqual([at !== null]);
    });

    it('inbox_messages_no_delete: refuses a TRUNCATE', async () => {
      const key = await stored(new Date());

      await expectGuardRefusal(db.sql('TRUNCATE inbox_messages'), 'inbox_messages_no_delete');
      expect(await processedOf(key)).toEqual([true]);
    });

    it.each([
      ['clearing processed_at', 'processed_at = NULL', []],
      ['another processed_at', "processed_at = processed_at + interval '1 second'", []],
      ['a new payload hash', 'payload_hash = ?', [payloadHash()]],
      ['an update that changes nothing', 'processed_at = processed_at', []],
    ] as const)(
      'inbox_messages_processed_immutable: refuses %s on a processed message',
      async (_label, assignment, params) => {
        const key = await stored(new Date());

        await expectGuardRefusal(
          db.sql(`UPDATE inbox_messages SET ${assignment} ${BY_KEY}`, [...params, ...key]),
          'inbox_messages_processed_immutable',
        );
        expect(await processedOf(key)).toEqual([true]);
      },
    );

    it.each([
      ['consumer_name', (): unknown => 'audit-consumer'],
      ['message_id', (): unknown => `message-${newId()}`],
      ['payload_hash', (): unknown => payloadHash()],
      ['received_at', (): unknown => new Date(Date.now() + 1_000)],
    ] as const)(
      'inbox_messages_identity_immutable: refuses a change of %s',
      async (column, value) => {
        const key = await stored();

        await expectGuardRefusal(
          db.sql(`UPDATE inbox_messages SET ${column} = ? ${BY_KEY}`, [value(), ...key]),
          'inbox_messages_identity_immutable',
        );
        // Also when it comes with the one change that is allowed.
        await expectGuardRefusal(
          db.sql(`UPDATE inbox_messages SET ${column} = ?, processed_at = ? ${BY_KEY}`, [
            value(),
            new Date(),
            ...key,
          ]),
          'inbox_messages_identity_immutable',
        );
        expect(await processedOf(key)).toEqual([false]);
      },
    );
  });
});

describe('outbox_messages', () => {
  const outbox = (overrides: Partial<Record<keyof OutboxMessageRow, unknown>> = {}) => ({
    id: newId(),
    aggregateId: newId(),
    eventType: 'WalletBalanceChanged',
    payload: { eventId: 'e-1' },
    occurredAt: new Date(),
    attempts: 0,
    nextAttemptAt: null,
    publishedAt: null,
    ...overrides,
  });
  const insertOutbox = (row: Record<string, unknown>) =>
    insertRow(db.sql, db.orm, OutboxMessageRecord, row);

  it('accepts a pending, a retrying and a published message', async () => {
    await insertOutbox(outbox());
    await insertOutbox(outbox({ attempts: 2, nextAttemptAt: new Date() }));
    await insertOutbox(outbox({ attempts: 1, publishedAt: new Date() }));
  });

  it('outbox_messages_pkey: refuses a second message with the same id', async () => {
    const first = outbox();
    await insertOutbox(first);

    await expectUniqueViolation(insertOutbox(outbox({ id: first.id })), 'outbox_messages_pkey');
  });

  it('outbox_messages_event_type_not_blank: refuses a blank event type', async () => {
    await expectViolation(
      insertOutbox(outbox({ eventType: '  ' })),
      'outbox_messages_event_type_not_blank',
    );
  });

  it.each([
    ['an array', '[]'],
    ['a string', '"text"'],
    ['a number', '1'],
    ['a JSON null', 'null'],
  ])('outbox_messages_payload_is_object: refuses %s', async (_label, payload) => {
    await expectViolation(insertOutbox(outbox({ payload })), 'outbox_messages_payload_is_object');
  });

  it('outbox_messages_attempts_non_negative: refuses negative attempts', async () => {
    await expectViolation(
      insertOutbox(outbox({ attempts: -1 })),
      'outbox_messages_attempts_non_negative',
    );
  });

  it('outbox_messages_published_has_no_retry: refuses a published message with a retry scheduled', async () => {
    await expectViolation(
      insertOutbox(outbox({ publishedAt: new Date(), nextAttemptAt: new Date() })),
      'outbox_messages_published_has_no_retry',
    );
  });

  describe('outbox_messages_guard', () => {
    const PUBLISHED = { attempts: 1, publishedAt: new Date() };
    const REWRITTEN_PAYLOAD = `payload = jsonb_set(payload, '{eventId}', '"e-2"')`;

    /** A stored message, pending unless `overrides` say otherwise; returns its id. */
    async function stored(
      overrides: Partial<Record<keyof OutboxMessageRow, unknown>> = {},
    ): Promise<string> {
      const id = newId();
      await insertOutbox(outbox({ ...overrides, id }));
      return id;
    }

    /** The whole row as text, to prove a refused statement changed nothing. */
    async function rowsOf(id: string): Promise<string[]> {
      const rows = await db.sql<{ row: string }>(
        'SELECT o::text AS row FROM outbox_messages o WHERE id = ?',
        [id],
      );
      return rows.map((row) => row.row);
    }

    it('accepts what the publisher writes: a retry, then the publication', async () => {
      const id = await stored();

      await db.sql(
        'UPDATE outbox_messages SET attempts = attempts + 1, next_attempt_at = ? WHERE id = ? AND published_at IS NULL',
        [new Date(Date.now() + 1_000), id],
      );
      await db.sql(
        'UPDATE outbox_messages SET attempts = attempts + 1, next_attempt_at = NULL, published_at = ? WHERE id = ? AND published_at IS NULL',
        [new Date(), id],
      );

      expect(
        await db.sql(
          'SELECT attempts, next_attempt_at IS NULL AS no_retry, published_at IS NOT NULL AS published FROM outbox_messages WHERE id = ?',
          [id],
        ),
      ).toEqual([{ attempts: 2, no_retry: true, published: true }]);
    });

    it.each([
      ['pending', {}],
      ['published', PUBLISHED],
    ] as const)(
      'outbox_messages_no_delete: refuses to delete a %s message',
      async (_label, state) => {
        const id = await stored(state);
        const before = await rowsOf(id);

        await expectGuardRefusal(
          db.sql('DELETE FROM outbox_messages WHERE id = ?', [id]),
          'outbox_messages_no_delete',
        );
        expect(await rowsOf(id)).toEqual(before);
      },
    );

    it('outbox_messages_no_delete: refuses a TRUNCATE', async () => {
      const id = await stored(PUBLISHED);
      const before = await rowsOf(id);

      await expectGuardRefusal(db.sql('TRUNCATE outbox_messages'), 'outbox_messages_no_delete');
      expect(await rowsOf(id)).toEqual(before);
    });

    it.each([
      ['going back to pending', 'published_at = NULL'],
      ['another publication time', "published_at = published_at + interval '1 second'"],
      ['a retry', 'attempts = attempts + 1'],
      ['a rewritten payload', REWRITTEN_PAYLOAD],
      ['an update that changes nothing', 'attempts = attempts'],
    ])(
      'outbox_messages_published_immutable: refuses %s on a published message',
      async (_label, assignment) => {
        const id = await stored(PUBLISHED);
        const before = await rowsOf(id);

        await expectGuardRefusal(
          db.sql(`UPDATE outbox_messages SET ${assignment} WHERE id = ?`, [id]),
          'outbox_messages_published_immutable',
        );
        expect(await rowsOf(id)).toEqual(before);
      },
    );

    it.each([
      ['id', 'id = ?', (): unknown[] => [newId()]],
      ['aggregate_id', 'aggregate_id = ?', (): unknown[] => [newId()]],
      ['event_type', 'event_type = ?', (): unknown[] => ['WagerTransactionProcessed']],
      ['payload', REWRITTEN_PAYLOAD, (): unknown[] => []],
      ['occurred_at', 'occurred_at = ?', (): unknown[] => [new Date(Date.now() + 1_000)]],
    ] as const)(
      'outbox_messages_event_immutable: refuses a change of %s',
      async (_column, assignment, params) => {
        const id = await stored();
        const before = await rowsOf(id);

        await expectGuardRefusal(
          db.sql(`UPDATE outbox_messages SET ${assignment} WHERE id = ?`, [...params(), id]),
          'outbox_messages_event_immutable',
        );
        // Also when it comes with the publication.
        await expectGuardRefusal(
          db.sql(
            `UPDATE outbox_messages SET ${assignment}, attempts = 1, published_at = ? WHERE id = ?`,
            [...params(), new Date(), id],
          ),
          'outbox_messages_event_immutable',
        );
        expect(await rowsOf(id)).toEqual(before);
      },
    );
  });
});
