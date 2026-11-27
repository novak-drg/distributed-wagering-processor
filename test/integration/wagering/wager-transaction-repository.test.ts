import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  isUniqueViolation,
  TransactionRequiredError,
  violatedConstraint,
} from '../../../src/database/persistence-errors.ts';
import {
  ConcurrentModificationError,
  type DuplicateTransactionConflict,
  DuplicateTransactionError,
  PersistenceError,
} from '../../../src/shared/errors.ts';
import { Money } from '../../../src/shared/money.ts';
import { FailureCode } from '../../../src/wagering/domain/failure-code.ts';
import {
  type CreateWagerTransactionProps,
  WagerTransaction,
} from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import { WagerTransactionStatus } from '../../../src/wagering/domain/wager-transaction-status.ts';
import { MikroOrmWagerTransactionRepository } from '../../../src/wagering/infrastructure/persistence/mikro-orm-wager-transaction.repository.ts';
import { SystemLedgerEntry } from '../../../src/wallet/domain/system-ledger-entry.ts';
import { Wallet } from '../../../src/wallet/domain/wallet.ts';
import { MikroOrmWalletRepository } from '../../../src/wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import {
  appendMovement,
  DEFAULT_PROVIDER_ID,
  newId,
  openWallet,
  payloadHash,
} from '../support/fixtures.ts';

// Millisecond precision on purpose: timestamptz(3) must give back exactly these instants.
const CREATED_AT = new Date('2026-11-26T12:00:00.123Z');
const DECIDED_AT = new Date('2026-11-26T12:00:05.456Z');
const RETRIED_AT = new Date('2026-11-26T12:00:09.789Z');

let db: TestDatabase;
let repository: MikroOrmWagerTransactionRepository;
let wallets: MikroOrmWalletRepository;

beforeAll(async () => {
  db = await createTestDatabase();
  repository = new MikroOrmWagerTransactionRepository(db.runner);
  wallets = new MikroOrmWalletRepository(db.runner);
});

afterAll(async () => {
  await db?.drop();
});

interface Owner {
  id: string;
  playerId: string;
}

function brl(amount: string): Money {
  return Money.from({ amount, currency: 'BRL' });
}

/** A wallet opened with 100.00, so PROCESSED BETs can be committed with their debit. */
async function newOwner(): Promise<Owner> {
  const { wallet } = await openWallet(db, { balance: '100.00' });
  return { id: wallet.id, playerId: wallet.playerId };
}

/** A wallet not stored yet: its OPENING is written together with it (storeOpening). */
function unstoredOwner(): Owner {
  return { id: newId(), playerId: `player-${newId()}` };
}

function openingFor(owner: Owner, amount: string): WagerTransaction {
  return WagerTransaction.createOpening({
    id: newId(),
    walletId: owner.id,
    playerId: owner.playerId,
    money: brl(amount),
    payloadHash: payloadHash(),
    at: CREATED_AT,
  });
}

function newTransaction(
  owner: Owner,
  kind: WagerTransactionKind,
  overrides: Partial<CreateWagerTransactionProps> = {},
): WagerTransaction {
  const providerId = overrides.providerId ?? DEFAULT_PROVIDER_ID;
  const externalTransactionId = overrides.externalTransactionId ?? `ext-${newId()}`;
  const needsReference =
    kind === WagerTransactionKind.Refund || kind === WagerTransactionKind.Rollback;
  return WagerTransaction.create({
    id: newId(),
    providerId,
    externalTransactionId,
    idempotencyKey: `${providerId}:${externalTransactionId}`,
    payloadHash: payloadHash(),
    walletId: owner.id,
    playerId: owner.playerId,
    roundId: 'round-1',
    gameId: 'game-1',
    kind,
    money: brl('10.00'),
    createdAt: CREATED_AT,
    ...(needsReference ? { referenceExternalTransactionId: `ext-${newId()}` } : {}),
    ...overrides,
  });
}

/** A REFUND or ROLLBACK of `reference`, still PENDING. */
function reversalOf(
  reference: WagerTransaction,
  kind: WagerTransactionKind.Refund | WagerTransactionKind.Rollback,
): WagerTransaction {
  return newTransaction({ id: reference.walletId, playerId: reference.playerId }, kind, {
    referenceExternalTransactionId: reference.externalTransactionId,
    money: reference.money,
  });
}

function pendingReference(transaction: WagerTransaction): WagerTransaction {
  transaction.markPendingReference(DECIDED_AT);
  return transaction;
}

/**
 * Marks the transaction PROCESSED observing `observed`: the balance its movement leaves. The
 * default fits a BET of 10.00 on a wallet of 100.00; a credit right after that BET leaves 100.00.
 */
function processed(
  transaction: WagerTransaction,
  reference?: WagerTransaction,
  observed = '90.00',
): WagerTransaction {
  transaction.markProcessed(reference?.id, brl(observed), DECIDED_AT);
  return transaction;
}

/**
 * Inside the current run, the wallet movement and ledger entry that a transaction which is now
 * PROCESSED and moves the balance needs before it can be committed. Its observed balance must be
 * the balance the movement leaves, as the application would record it.
 */
async function moveFor(transaction: WagerTransaction): Promise<void> {
  if (transaction.status !== WagerTransactionStatus.Processed || !transaction.affectsBalance()) {
    return;
  }
  const { wallet } = await appendMovement(
    db.runner.transactionalEntityManager(),
    {
      id: transaction.id,
      walletId: transaction.walletId,
      kind: transaction.kind,
      amount: transaction.money.toJSON().amount,
      currency: transaction.money.currency,
      referenceTransactionId: transaction.referenceTransactionId ?? null,
    },
    transaction.processedAt,
  );
  if (wallet.balance !== transaction.observedBalance?.toJSON().amount) {
    throw new Error(`the observed balance is not the ${wallet.balance} the movement leaves`);
  }
}

/** Inserts every transaction in one committed run, each with the movement it needs (moveFor). */
async function store(...transactions: WagerTransaction[]): Promise<void> {
  await db.runner.run(async () => {
    for (const transaction of transactions) {
      await repository.insert(transaction);
      await moveFor(transaction);
    }
  });
}

/** Updates the transaction in one committed run, with the movement it needs once PROCESSED. */
async function save(transaction: WagerTransaction): Promise<void> {
  await db.runner.run(async () => {
    await repository.update(transaction);
    await moveFor(transaction);
  });
}

/**
 * Stores an OPENING the only way the schema accepts it: in one run with its new wallet, which
 * holds the opening amount at version 1, and the opening entry.
 */
async function storeOpening(opening: WagerTransaction): Promise<void> {
  const { wallet, openingEntry } = Wallet.open({
    id: opening.walletId,
    playerId: opening.playerId,
    initialBalance: opening.money,
    at: opening.createdAt,
    openingTransactionId: opening.id,
    openingEntryId: newId(),
  });
  if (openingEntry === undefined) {
    throw new Error('an OPENING needs a positive amount');
  }
  await db.runner.run(async () => {
    await wallets.insert(wallet);
    await repository.insert(opening);
    await wallets.appendOpeningEntry(
      openingEntry,
      SystemLedgerEntry.counterpartOf(openingEntry, opening.systemAccountFor()),
    );
  });
}

async function storedBet(owner: Owner): Promise<WagerTransaction> {
  const bet = processed(newTransaction(owner, WagerTransactionKind.Bet));
  await store(bet);
  return bet;
}

/** Every observable field of a transaction, in plain values (dates as ISO strings with ms). */
function snapshot(transaction: WagerTransaction | undefined) {
  return transaction === undefined ? undefined : fieldsOf(transaction);
}

function fieldsOf(transaction: WagerTransaction) {
  return {
    id: transaction.id,
    providerId: transaction.providerId,
    externalTransactionId: transaction.externalTransactionId,
    idempotencyKey: transaction.idempotencyKey,
    payloadHash: transaction.payloadHash,
    walletId: transaction.walletId,
    playerId: transaction.playerId,
    roundId: transaction.roundId,
    gameId: transaction.gameId,
    kind: transaction.kind,
    money: transaction.money.toJSON(),
    referenceExternalTransactionId: transaction.referenceExternalTransactionId,
    createdAt: transaction.createdAt.toISOString(),
    status: transaction.status,
    referenceTransactionId: transaction.referenceTransactionId,
    failureCode: transaction.failureCode,
    processedAt: transaction.processedAt?.toISOString(),
    observedBalance: transaction.observedBalance?.toJSON(),
    attempts: transaction.attempts,
    nextAttemptAt: transaction.nextAttemptAt?.toISOString(),
  };
}

async function read(id: string): Promise<WagerTransaction> {
  const found = await repository.findById(id);
  if (found === undefined) {
    throw new Error(`wager transaction ${id} is not stored`);
  }
  return found;
}

/** The error `work` rejects with. Fails the test when it resolves. */
async function failureOf(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  throw new Error('expected this to fail');
}

async function expectDuplicate(
  work: Promise<unknown>,
  conflict: DuplicateTransactionConflict,
): Promise<DuplicateTransactionError> {
  const error = await failureOf(work);
  expect(error).toBeInstanceOf(DuplicateTransactionError);
  expect((error as DuplicateTransactionError).conflict).toBe(conflict);
  return error as DuplicateTransactionError;
}

/**
 * The translated error keeps, as its cause, the unique violation of `constraint` reduced to a
 * PersistenceError: never the driver error, whose detail repeats the duplicate key.
 */
function expectPersistenceCause(error: DuplicateTransactionError, constraint: string): void {
  expect(error.cause).toBeInstanceOf(PersistenceError);
  expect(error.cause).toMatchObject({ code: '23505', constraint, table: 'wager_transactions' });
  expect(isUniqueViolation(error.cause, constraint)).toBe(true);
}

async function isStored(id: string): Promise<boolean> {
  return (await db.sql('SELECT 1 FROM wager_transactions WHERE id = ?', [id])).length === 1;
}

describe('insert and read back', () => {
  const STATES: ReadonlyArray<readonly [string, (owner: Owner) => Promise<WagerTransaction>]> = [
    ['PENDING BET', async (owner) => newTransaction(owner, WagerTransactionKind.Bet)],
    [
      'PENDING LOSS with a reference',
      async (owner) =>
        newTransaction(owner, WagerTransactionKind.Loss, {
          referenceExternalTransactionId: `ext-${newId()}`,
        }),
    ],
    [
      'PENDING_REFERENCE REFUND',
      async (owner) => pendingReference(newTransaction(owner, WagerTransactionKind.Refund)),
    ],
    [
      'PENDING_REFERENCE ROLLBACK after a scheduled retry',
      async (owner) => {
        const rollback = pendingReference(newTransaction(owner, WagerTransactionKind.Rollback));
        rollback.scheduleReferenceRetry(RETRIED_AT);
        return rollback;
      },
    ],
    ['PROCESSED BET', async (owner) => processed(newTransaction(owner, WagerTransactionKind.Bet))],
    [
      'PROCESSED REFUND linked to its BET',
      async (owner) => {
        const bet = await storedBet(owner);
        return processed(reversalOf(bet, WagerTransactionKind.Refund), bet, '100.00');
      },
    ],
    [
      'PROCESSED WIN linked to its BET',
      async (owner) => {
        const bet = await storedBet(owner);
        const win = newTransaction(owner, WagerTransactionKind.Win, {
          referenceExternalTransactionId: bet.externalTransactionId,
        });
        return processed(win, bet, '100.00');
      },
    ],
    [
      'REJECTED BET with an observed balance',
      async (owner) => {
        const bet = newTransaction(owner, WagerTransactionKind.Bet);
        bet.reject(FailureCode.InsufficientFunds, brl('5.00'), DECIDED_AT);
        return bet;
      },
    ],
    [
      'REJECTED BET observing a balance in another currency',
      async (owner) => {
        const bet = newTransaction(owner, WagerTransactionKind.Bet);
        bet.reject(
          FailureCode.CurrencyMismatch,
          Money.from({ amount: '50.00', currency: 'USD' }),
          DECIDED_AT,
        );
        return bet;
      },
    ],
    [
      'REJECTED REFUND without an observed balance',
      async (owner) => {
        const refund = pendingReference(newTransaction(owner, WagerTransactionKind.Refund));
        refund.reject(FailureCode.ReferenceNotFound, undefined, RETRIED_AT);
        return refund;
      },
    ],
    [
      'FAILED BET',
      async (owner) => {
        const bet = newTransaction(owner, WagerTransactionKind.Bet);
        bet.fail(FailureCode.InfrastructureFailure, DECIDED_AT);
        return bet;
      },
    ],
    // Its own new wallet: an OPENING is only ever stored together with the wallet it opens.
    ['OPENING from createOpening', async () => openingFor(unstoredOwner(), '100.00')],
  ];

  it('covers each of the five statuses', async () => {
    const statuses = new Set<string>();
    // One wallet per state, as the test below uses: each observed balance assumes a fresh 100.00.
    for (const [, build] of STATES) {
      statuses.add((await build(await newOwner())).status);
    }

    expect([...statuses].sort()).toEqual([...Object.values(WagerTransactionStatus)].sort());
  });

  it.each(STATES)('stores a %s and reads it back field by field', async (_, build) => {
    const transaction = await build(await newOwner());

    if (transaction.kind === WagerTransactionKind.Opening) {
      await storeOpening(transaction);
    } else {
      await store(transaction);
    }

    const expected = snapshot(transaction);
    expect(snapshot(await repository.findById(transaction.id))).toStrictEqual(expected);
    expect(
      snapshot(await repository.findByIdempotencyKey(transaction.idempotencyKey)),
    ).toStrictEqual(expected);
    expect(
      snapshot(
        await repository.findByProviderAndExternalId(
          transaction.providerId,
          transaction.externalTransactionId,
        ),
      ),
    ).toStrictEqual(expected);
  });

  it('writes NULL to every optional column of a PENDING transaction', async () => {
    const bet = newTransaction(await newOwner(), WagerTransactionKind.Bet);
    await store(bet);

    const [row] = await db.sql(
      `SELECT reference_external_transaction_id, reference_transaction_id, failure_code,
              observed_balance_amount, observed_balance_currency, next_attempt_at, processed_at,
              attempts, amount::text AS amount
         FROM wager_transactions WHERE id = ?`,
      [bet.id],
    );

    expect(row).toEqual({
      reference_external_transaction_id: null,
      reference_transaction_id: null,
      failure_code: null,
      observed_balance_amount: null,
      observed_balance_currency: null,
      next_attempt_at: null,
      processed_at: null,
      attempts: 0,
      amount: '10.00',
    });
  });

  it('stores the observed balance of a CURRENCY_MISMATCH rejection in its own currency', async () => {
    const bet = newTransaction(await newOwner(), WagerTransactionKind.Bet);
    bet.reject(
      FailureCode.CurrencyMismatch,
      Money.from({ amount: '50.00', currency: 'USD' }),
      DECIDED_AT,
    );
    await store(bet);

    const [row] = await db.sql(
      `SELECT currency, observed_balance_amount::text AS observed_amount, observed_balance_currency
         FROM wager_transactions WHERE id = ?`,
      [bet.id],
    );

    expect(row).toEqual({
      currency: 'BRL',
      observed_amount: '50.00',
      observed_balance_currency: 'USD',
    });
  });

  it('refuses to insert outside a transaction with TransactionRequiredError', async () => {
    const bet = newTransaction(await newOwner(), WagerTransactionKind.Bet);

    expect(await failureOf(repository.insert(bet))).toBeInstanceOf(TransactionRequiredError);
    expect(await isStored(bet.id)).toBe(false);
  });

  it('lets any other database error out as a PersistenceError, not as a duplicate', async () => {
    const orphan = newTransaction({ id: newId(), playerId: 'player-x' }, WagerTransactionKind.Bet);

    const error = await failureOf(store(orphan));

    expect(error).not.toBeInstanceOf(DuplicateTransactionError);
    expect(error).toBeInstanceOf(PersistenceError);
    expect(error).toMatchObject({ code: '23503', table: 'wager_transactions' });
    expect(violatedConstraint(error)).toBe('wager_transactions_wallet_fkey');
  });
});

describe('update', () => {
  async function storedPendingReference(owner: Owner): Promise<WagerTransaction> {
    const bet = await storedBet(owner);
    const refund = pendingReference(reversalOf(bet, WagerTransactionKind.Refund));
    await store(refund);
    return refund;
  }

  const DESTINATIONS: ReadonlyArray<
    readonly [string, (copy: WagerTransaction, bet: WagerTransaction) => void]
  > = [
    ['PROCESSED', (copy, bet) => copy.markProcessed(bet.id, brl('100.00'), RETRIED_AT)],
    ['REJECTED', (copy) => copy.reject(FailureCode.ReferenceNotFound, undefined, RETRIED_AT)],
    ['FAILED', (copy) => copy.fail(FailureCode.InfrastructureFailure, RETRIED_AT)],
    ['PENDING_REFERENCE again', (copy) => copy.scheduleReferenceRetry(RETRIED_AT)],
  ];

  it.each(DESTINATIONS)(
    'moves a stored PENDING_REFERENCE to %s and reads it back field by field',
    async (_, transition) => {
      const owner = await newOwner();
      const bet = await storedBet(owner);
      const refund = pendingReference(reversalOf(bet, WagerTransactionKind.Refund));
      await store(refund);

      const copy = await read(refund.id);
      transition(copy, bet);
      await save(copy);

      const stored = await read(refund.id);
      expect(snapshot(stored)).toStrictEqual(snapshot(copy));
      expect(snapshot(stored)).not.toStrictEqual(snapshot(refund));
    },
  );

  it('moves a stored PENDING to PROCESSED', async () => {
    const bet = newTransaction(await newOwner(), WagerTransactionKind.Bet);
    await store(bet);

    const copy = processed(await read(bet.id));
    await save(copy);

    expect(snapshot(await read(bet.id))).toStrictEqual(snapshot(copy));
  });

  it('never writes the identity columns', async () => {
    const refund = await storedPendingReference(await newOwner());
    const original = fieldsOf(refund);
    // Same id, every identity field different: writing any of them would trip the guard trigger.
    const divergent = WagerTransaction.rehydrate({
      id: refund.id,
      providerId: 'provider-other',
      externalTransactionId: 'ext-other',
      idempotencyKey: 'provider-other:ext-other',
      payloadHash: payloadHash(),
      walletId: newId(),
      playerId: 'player-other',
      roundId: 'round-other',
      gameId: 'game-other',
      kind: WagerTransactionKind.Rollback,
      money: brl('99.00'),
      referenceExternalTransactionId: 'ext-other-reference',
      createdAt: RETRIED_AT,
      status: WagerTransactionStatus.PendingReference,
      attempts: 3,
      nextAttemptAt: RETRIED_AT,
    });

    await db.runner.run(() => repository.update(divergent));

    expect(snapshot(await read(refund.id))).toStrictEqual({
      ...original,
      attempts: 3,
      nextAttemptAt: RETRIED_AT.toISOString(),
    });
  });

  it('refuses a stale copy once the row is terminal, leaving the row as it was', async () => {
    const refund = await storedPendingReference(await newOwner());
    const winner = await read(refund.id);
    const stale = await read(refund.id);
    winner.reject(FailureCode.ReferenceNotFound, undefined, DECIDED_AT);
    await db.runner.run(() => repository.update(winner));

    stale.fail(FailureCode.InfrastructureFailure, RETRIED_AT);
    const error = await failureOf(db.runner.run(() => repository.update(stale)));

    expect(error).toBeInstanceOf(ConcurrentModificationError);
    expect(snapshot(await read(refund.id))).toStrictEqual(snapshot(winner));
  });

  it.each([
    ['PROCESSED', (bet: WagerTransaction) => processed(bet)],
    [
      'REJECTED',
      (bet: WagerTransaction) => {
        bet.reject(FailureCode.InsufficientFunds, brl('1.00'), DECIDED_AT);
        return bet;
      },
    ],
    [
      'FAILED',
      (bet: WagerTransaction) => {
        bet.fail(FailureCode.InfrastructureFailure, DECIDED_AT);
        return bet;
      },
    ],
  ] as const)(
    'refuses to update a %s row with ConcurrentModificationError',
    async (_, terminal) => {
      const bet = terminal(newTransaction(await newOwner(), WagerTransactionKind.Bet));
      await store(bet);

      const error = await failureOf(db.runner.run(() => repository.update(bet)));

      expect(error).toBeInstanceOf(ConcurrentModificationError);
      expect(snapshot(await read(bet.id))).toStrictEqual(snapshot(bet));
    },
  );

  it('refuses to update an id that was never stored with ConcurrentModificationError', async () => {
    const bet = processed(newTransaction(await newOwner(), WagerTransactionKind.Bet));

    const error = await failureOf(db.runner.run(() => repository.update(bet)));

    expect(error).toBeInstanceOf(ConcurrentModificationError);
    expect(await isStored(bet.id)).toBe(false);
  });

  it('refuses to update outside a transaction with TransactionRequiredError', async () => {
    const refund = await storedPendingReference(await newOwner());
    const copy = await read(refund.id);
    copy.reject(FailureCode.ReferenceNotFound, undefined, DECIDED_AT);

    expect(await failureOf(repository.update(copy))).toBeInstanceOf(TransactionRequiredError);
    expect(snapshot(await read(refund.id))).toStrictEqual(snapshot(refund));
  });
});

describe('DuplicateTransactionError', () => {
  it('reports IDEMPOTENCY_KEY for the same key under another external id, writing nothing of that run', async () => {
    const owner = await newOwner();
    const first = newTransaction(owner, WagerTransactionKind.Bet);
    await store(first);
    const unrelated = newTransaction(owner, WagerTransactionKind.Bet);
    const duplicate = newTransaction(owner, WagerTransactionKind.Bet, {
      idempotencyKey: first.idempotencyKey,
    });

    const error = await expectDuplicate(store(unrelated, duplicate), 'IDEMPOTENCY_KEY');

    expectPersistenceCause(error, 'wager_transactions_idempotency_key_key');
    expect(await isStored(unrelated.id)).toBe(false);
    expect(await isStored(duplicate.id)).toBe(false);
    expect(snapshot(await repository.findByIdempotencyKey(first.idempotencyKey))).toStrictEqual(
      snapshot(first),
    );
  });

  it('reports EXTERNAL_TRANSACTION_ID for the same provider and external id under another key', async () => {
    const owner = await newOwner();
    const first = newTransaction(owner, WagerTransactionKind.Bet);
    await store(first);
    const duplicate = newTransaction(owner, WagerTransactionKind.Bet, {
      externalTransactionId: first.externalTransactionId,
      idempotencyKey: `another-key-${newId()}`,
    });

    await expectDuplicate(store(duplicate), 'EXTERNAL_TRANSACTION_ID');

    expect(await isStored(duplicate.id)).toBe(false);
  });

  it('reports a conflict on one of the two keys when the whole request repeats', async () => {
    const owner = await newOwner();
    const first = newTransaction(owner, WagerTransactionKind.Bet);
    await store(first);
    const replay = newTransaction(owner, WagerTransactionKind.Bet, {
      externalTransactionId: first.externalTransactionId,
    });
    expect(replay.idempotencyKey).toBe(first.idempotencyKey);

    const error = await failureOf(store(replay));

    expect(error).toBeInstanceOf(DuplicateTransactionError);
    // Both unique keys collide; PostgreSQL reports whichever index it checks first.
    expect(['IDEMPOTENCY_KEY', 'EXTERNAL_TRANSACTION_ID']).toContain(
      (error as DuplicateTransactionError).conflict,
    );
    expect(await isStored(replay.id)).toBe(false);
  });

  it.each([
    [WagerTransactionKind.Refund, WagerTransactionKind.Refund],
    [WagerTransactionKind.Refund, WagerTransactionKind.Rollback],
    [WagerTransactionKind.Rollback, WagerTransactionKind.Refund],
    [WagerTransactionKind.Rollback, WagerTransactionKind.Rollback],
  ] as const)(
    'reports REVERSAL when inserting a PROCESSED %s and then a PROCESSED %s of the same BET',
    async (firstKind, secondKind) => {
      const bet = await storedBet(await newOwner());
      const first = processed(reversalOf(bet, firstKind), bet, '100.00');
      await store(first);
      const second = processed(reversalOf(bet, secondKind), bet, '110.00');

      await expectDuplicate(store(second), 'REVERSAL');

      expect(await isStored(second.id)).toBe(false);
      expect(await repository.findReversalState(bet.id)).toBe('STANDING');
    },
  );

  it('reports REVERSAL when an update would process a second reversal of the same BET', async () => {
    const bet = await storedBet(await newOwner());
    const refund = processed(reversalOf(bet, WagerTransactionKind.Refund), bet, '100.00');
    const rollback = pendingReference(reversalOf(bet, WagerTransactionKind.Rollback));
    await store(refund, rollback);

    const copy = await read(rollback.id);
    copy.markProcessed(bet.id, brl('110.00'), RETRIED_AT);

    const error = await expectDuplicate(
      db.runner.run(() => repository.update(copy)),
      'REVERSAL',
    );

    expectPersistenceCause(error, 'wager_transactions_single_reversal_key');
    expect(snapshot(await read(rollback.id))).toStrictEqual(snapshot(rollback));
  });

  it('leaves the reversal slot free while the other reversals are REJECTED or PENDING_REFERENCE', async () => {
    const bet = await storedBet(await newOwner());
    const rejected = reversalOf(bet, WagerTransactionKind.Refund);
    rejected.reject(FailureCode.ReferenceAmountMismatch, brl('90.00'), DECIDED_AT);
    const waiting = pendingReference(reversalOf(bet, WagerTransactionKind.Rollback));
    await store(rejected, waiting);

    const refund = processed(reversalOf(bet, WagerTransactionKind.Refund), bet, '100.00');
    await store(refund);

    expect(snapshot(await read(refund.id))).toStrictEqual(snapshot(refund));
  });

  it('reports a duplicate when createOpening runs twice for the same wallet', async () => {
    const { wallet, openingTransaction } = await openWallet(db);
    const second = WagerTransaction.createOpening({
      id: newId(),
      walletId: wallet.id,
      playerId: wallet.playerId,
      money: brl('100.00'),
      payloadHash: payloadHash(),
      at: CREATED_AT,
    });
    // createOpening derives both unique keys from the wallet id, so they collide as well.
    expect(second.idempotencyKey).toBe(openingTransaction?.idempotencyKey ?? '');

    const error = await failureOf(store(second));

    expect(error).toBeInstanceOf(DuplicateTransactionError);
    expect(['IDEMPOTENCY_KEY', 'EXTERNAL_TRANSACTION_ID', 'OPENING']).toContain(
      (error as DuplicateTransactionError).conflict,
    );
    expect(await isStored(second.id)).toBe(false);
  });

  it('reports OPENING for a second opening of the same wallet under other keys', async () => {
    const first = openingFor(unstoredOwner(), '100.00');
    await storeOpening(first);
    const owner = { id: first.walletId, playerId: first.playerId };
    const externalTransactionId = `opening:${newId()}`;
    const second = WagerTransaction.rehydrate({
      id: newId(),
      providerId: first.providerId,
      externalTransactionId,
      idempotencyKey: `${first.providerId}:${externalTransactionId}`,
      payloadHash: payloadHash(),
      walletId: owner.id,
      playerId: owner.playerId,
      roundId: first.roundId,
      gameId: first.gameId,
      kind: WagerTransactionKind.Opening,
      money: brl('50.00'),
      createdAt: DECIDED_AT,
      status: WagerTransactionStatus.Processed,
      processedAt: DECIDED_AT,
      observedBalance: brl('50.00'),
      attempts: 0,
    });

    await expectDuplicate(store(second), 'OPENING');

    expect(await isStored(second.id)).toBe(false);
  });
});

describe('findReversalState', () => {
  /** A BET of 10.00 over 100.00 and its PROCESSED REFUND, which brings the wallet back to 100.00. */
  async function refundedBet(): Promise<{ bet: WagerTransaction; refund: WagerTransaction }> {
    const bet = await storedBet(await newOwner());
    const refund = processed(reversalOf(bet, WagerTransactionKind.Refund), bet, '100.00');
    await store(refund);
    return { bet, refund };
  }

  it('is NONE while the BET has no reversal', async () => {
    const bet = await storedBet(await newOwner());

    expect(await repository.findReversalState(bet.id)).toBe('NONE');
  });

  it('is NONE while its reversals are only REJECTED or PENDING_REFERENCE', async () => {
    const bet = await storedBet(await newOwner());
    const rejected = reversalOf(bet, WagerTransactionKind.Rollback);
    rejected.reject(FailureCode.ReferenceAmountMismatch, brl('90.00'), DECIDED_AT);
    const waiting = pendingReference(reversalOf(bet, WagerTransactionKind.Refund));
    await store(rejected, waiting);

    expect(await repository.findReversalState(bet.id)).toBe('NONE');
  });

  it.each([WagerTransactionKind.Refund, WagerTransactionKind.Rollback] as const)(
    'is STANDING once a %s of the BET is PROCESSED',
    async (kind) => {
      const bet = await storedBet(await newOwner());
      await store(processed(reversalOf(bet, kind), bet, '100.00'));

      expect(await repository.findReversalState(bet.id)).toBe('STANDING');
    },
  );

  it('is UNDONE once a PROCESSED ROLLBACK points at the PROCESSED REFUND of the BET', async () => {
    const { bet, refund } = await refundedBet();
    await store(processed(reversalOf(refund, WagerTransactionKind.Rollback), refund, '90.00'));

    expect(await repository.findReversalState(bet.id)).toBe('UNDONE');
    // The ROLLBACK is the reversal of the REFUND, and nothing can undo a ROLLBACK.
    expect(await repository.findReversalState(refund.id)).toBe('STANDING');
  });

  it('stays STANDING while the ROLLBACK of the REFUND is only REJECTED or PENDING_REFERENCE', async () => {
    const { bet, refund } = await refundedBet();
    const rejected = reversalOf(refund, WagerTransactionKind.Rollback);
    rejected.reject(FailureCode.ReversalInsufficientFunds, brl('100.00'), DECIDED_AT);
    const waiting = pendingReference(reversalOf(refund, WagerTransactionKind.Rollback));
    await store(rejected, waiting);

    expect(await repository.findReversalState(bet.id)).toBe('STANDING');
    expect(await repository.findReversalState(refund.id)).toBe('NONE');
  });

  it('is STANDING for a WIN its PROCESSED ROLLBACK reversed, and NONE for its BET', async () => {
    const owner = await newOwner();
    const bet = await storedBet(owner);
    const win = processed(
      newTransaction(owner, WagerTransactionKind.Win, {
        referenceExternalTransactionId: bet.externalTransactionId,
      }),
      bet,
      '100.00',
    );
    await store(win);
    await store(processed(reversalOf(win, WagerTransactionKind.Rollback), win, '90.00'));

    expect(await repository.findReversalState(win.id)).toBe('STANDING');
    expect(await repository.findReversalState(bet.id)).toBe('NONE');
  });

  it('is NONE for a PROCESSED WIN that references the same BET', async () => {
    const owner = await newOwner();
    const bet = await storedBet(owner);
    const win = newTransaction(owner, WagerTransactionKind.Win, {
      referenceExternalTransactionId: bet.externalTransactionId,
    });
    await store(processed(win, bet, '100.00'));

    expect(await repository.findReversalState(bet.id)).toBe('NONE');
  });

  it('is NONE for an id that was never stored', async () => {
    expect(await repository.findReversalState(newId())).toBe('NONE');
  });

  // A malformed id reaching the uuid column would fail with 22P02; NONE proves no query ran.
  it.each(['not-a-uuid', '', '1234', '0192f298345e7e38af88e43f851a819d'])(
    'is NONE for the malformed id %p',
    async (id) => {
      expect(await repository.findReversalState(id)).toBe('NONE');
    },
  );

  it('sees a reversal and the ROLLBACK that undoes it written earlier in the same transaction', async () => {
    const bet = await storedBet(await newOwner());
    const refund = processed(reversalOf(bet, WagerTransactionKind.Refund), bet, '100.00');
    const rollback = processed(reversalOf(refund, WagerTransactionKind.Rollback), refund, '90.00');

    const seen = await db.runner.run(async () => {
      const before = await repository.findReversalState(bet.id);
      await repository.insert(refund);
      await moveFor(refund);
      const reversed = await repository.findReversalState(bet.id);
      await repository.insert(rollback);
      await moveFor(rollback);
      const undone = await repository.findReversalState(bet.id);
      return [before, reversed, undone];
    });

    expect(seen).toEqual(['NONE', 'STANDING', 'UNDONE']);
  });
});

describe('findUnreversedSettlements', () => {
  const NONE = { win: false, loss: false };

  /** A WIN or LOSS of `bet`, still PENDING, 10.00 like the BET. */
  function settlementOf(
    bet: WagerTransaction,
    kind: WagerTransactionKind.Win | WagerTransactionKind.Loss,
  ): WagerTransaction {
    return newTransaction({ id: bet.walletId, playerId: bet.playerId }, kind, {
      referenceExternalTransactionId: bet.externalTransactionId,
    });
  }

  it('finds nothing while the BET has no settlement', async () => {
    const bet = await storedBet(await newOwner());

    expect(await repository.findUnreversedSettlements(bet.id)).toEqual(NONE);
  });

  it.each([
    [WagerTransactionKind.Win, '100.00', { win: true, loss: false }],
    [WagerTransactionKind.Loss, '90.00', { win: false, loss: true }],
  ] as const)('finds a PROCESSED %s of the BET by its kind', async (kind, observed, expected) => {
    const bet = await storedBet(await newOwner());
    await store(processed(settlementOf(bet, kind), bet, observed));

    expect(await repository.findUnreversedSettlements(bet.id)).toEqual(expected);
  });

  it('finds a WIN and a LOSS of the same BET together', async () => {
    const bet = await storedBet(await newOwner());
    await store(
      processed(settlementOf(bet, WagerTransactionKind.Win), bet, '100.00'),
      processed(settlementOf(bet, WagerTransactionKind.Loss), bet, '100.00'),
    );

    expect(await repository.findUnreversedSettlements(bet.id)).toEqual({ win: true, loss: true });
  });

  it('finds nothing while its settlements are only REJECTED or PENDING_REFERENCE', async () => {
    const bet = await storedBet(await newOwner());
    const rejected = settlementOf(bet, WagerTransactionKind.Win);
    rejected.reject(FailureCode.ReferenceAlreadyReversed, brl('90.00'), DECIDED_AT);
    const waiting = pendingReference(settlementOf(bet, WagerTransactionKind.Loss));
    await store(rejected, waiting);

    expect(await repository.findUnreversedSettlements(bet.id)).toEqual(NONE);
  });

  it('finds nothing once a PROCESSED ROLLBACK undid the only WIN', async () => {
    const bet = await storedBet(await newOwner());
    const win = processed(settlementOf(bet, WagerTransactionKind.Win), bet, '100.00');
    await store(win);
    await store(processed(reversalOf(win, WagerTransactionKind.Rollback), win, '90.00'));

    expect(await repository.findUnreversedSettlements(bet.id)).toEqual(NONE);
  });

  it('still finds the WIN while its ROLLBACK is not PROCESSED', async () => {
    const bet = await storedBet(await newOwner());
    const win = processed(settlementOf(bet, WagerTransactionKind.Win), bet, '100.00');
    await store(win);
    const rollback = reversalOf(win, WagerTransactionKind.Rollback);
    rollback.reject(FailureCode.ReversalInsufficientFunds, brl('100.00'), DECIDED_AT);
    await store(rollback);

    expect(await repository.findUnreversedSettlements(bet.id)).toEqual({
      win: true,
      loss: false,
    });
  });

  it('still finds a WIN while one of two WINs was not rolled back', async () => {
    const bet = await storedBet(await newOwner());
    const first = processed(settlementOf(bet, WagerTransactionKind.Win), bet, '100.00');
    const second = processed(settlementOf(bet, WagerTransactionKind.Win), bet, '110.00');
    await store(first, second);
    await store(processed(reversalOf(first, WagerTransactionKind.Rollback), first, '100.00'));

    expect(await repository.findUnreversedSettlements(bet.id)).toEqual({
      win: true,
      loss: false,
    });
  });

  it('finds nothing when only a reversal of the BET points at it', async () => {
    const bet = await storedBet(await newOwner());
    await store(processed(reversalOf(bet, WagerTransactionKind.Rollback), bet, '100.00'));

    expect(await repository.findUnreversedSettlements(bet.id)).toEqual(NONE);
  });

  it('finds nothing for an id that was never stored', async () => {
    expect(await repository.findUnreversedSettlements(newId())).toEqual(NONE);
  });

  // A malformed id reaching the uuid column would fail with 22P02; nothing found proves no query ran.
  it.each(['not-a-uuid', '', '1234', '0192f298345e7e38af88e43f851a819d'])(
    'finds nothing for the malformed id %p',
    async (id) => {
      expect(await repository.findUnreversedSettlements(id)).toEqual(NONE);
    },
  );

  it('sees a settlement written earlier in the same transaction', async () => {
    const bet = await storedBet(await newOwner());
    const win = processed(settlementOf(bet, WagerTransactionKind.Win), bet, '100.00');

    const seen = await db.runner.run(async () => {
      const before = await repository.findUnreversedSettlements(bet.id);
      await repository.insert(win);
      const after = await repository.findUnreversedSettlements(bet.id);
      await moveFor(win);
      return [before, after];
    });

    expect(seen).toEqual([NONE, { win: true, loss: false }]);
  });
});

describe('reads inside the transaction that wrote', () => {
  it('returns a transaction inserted earlier in the same run', async () => {
    const bet = newTransaction(await newOwner(), WagerTransactionKind.Bet);

    const seen = await db.runner.run(async () => {
      await repository.insert(bet);
      return [
        snapshot(await repository.findById(bet.id)),
        snapshot(await repository.findByIdempotencyKey(bet.idempotencyKey)),
        snapshot(
          await repository.findByProviderAndExternalId(bet.providerId, bet.externalTransactionId),
        ),
      ];
    });

    expect(seen).toStrictEqual([snapshot(bet), snapshot(bet), snapshot(bet)]);
  });

  it('returns the new state after an update in the same run, not the one read before it', async () => {
    const owner = await newOwner();
    const bet = await storedBet(owner);
    const refund = pendingReference(reversalOf(bet, WagerTransactionKind.Refund));
    await store(refund);

    const seen = await db.runner.run(async () => {
      const before = await read(refund.id);
      const copy = await read(refund.id);
      copy.markProcessed(bet.id, brl('100.00'), RETRIED_AT);
      await repository.update(copy);
      const result = {
        before: snapshot(before),
        expected: snapshot(copy),
        byId: snapshot(await repository.findById(refund.id)),
        byKey: snapshot(await repository.findByIdempotencyKey(refund.idempotencyKey)),
        byExternalId: snapshot(
          await repository.findByProviderAndExternalId(
            refund.providerId,
            refund.externalTransactionId,
          ),
        ),
      };
      await moveFor(copy);
      return result;
    });

    expect(seen.before?.status).toBe(WagerTransactionStatus.PendingReference);
    expect(seen.byId).toStrictEqual(seen.expected);
    expect(seen.byKey).toStrictEqual(seen.expected);
    expect(seen.byExternalId).toStrictEqual(seen.expected);
    expect(seen.byId?.status).toBe(WagerTransactionStatus.Processed);
  });
});

describe('lookups that find nothing', () => {
  // A malformed id reaching the uuid column would fail with 22P02; undefined proves no query ran.
  it.each([
    'not-a-uuid',
    '',
    '1234',
    '0192f298345e7e38af88e43f851a819d',
    '{0192f298-345e-7e38-af88-e43f851a819d}',
    '0192f298-345e-7e38-af88-e43f851a819d0',
  ])('findById returns undefined for the malformed id %p', async (id) => {
    expect(await repository.findById(id)).toBeUndefined();
  });

  it('returns undefined for ids and keys that were never stored', async () => {
    const bet = newTransaction(await newOwner(), WagerTransactionKind.Bet);
    await store(bet);

    expect(await repository.findById(newId())).toBeUndefined();
    expect(await repository.findByIdempotencyKey(`${bet.idempotencyKey}-other`)).toBeUndefined();
    expect(
      await repository.findByProviderAndExternalId('provider-other', bet.externalTransactionId),
    ).toBeUndefined();
    expect(
      await repository.findByProviderAndExternalId(
        bet.providerId,
        `${bet.externalTransactionId}-x`,
      ),
    ).toBeUndefined();
  });
});
