import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { isUniqueViolation, violatedConstraint } from '../../../src/database/persistence-errors.ts';
import { InboxMessage } from '../../../src/messaging/domain/inbox-message.ts';
import { OutboxMessage } from '../../../src/messaging/domain/outbox-message.ts';
import { MikroOrmInboxRepository } from '../../../src/messaging/infrastructure/persistence/mikro-orm-inbox.repository.ts';
import { MikroOrmOutboxRepository } from '../../../src/messaging/infrastructure/persistence/mikro-orm-outbox.repository.ts';
import { outboxMessageFromRow } from '../../../src/messaging/infrastructure/persistence/outbox-message.mapper.ts';
import { OutboxMessageRecord } from '../../../src/messaging/infrastructure/persistence/outbox-message.record.ts';
import { InsufficientFundsError } from '../../../src/shared/errors.ts';
import type { IntegrationEvent } from '../../../src/shared/integration-event.ts';
import { Money } from '../../../src/shared/money.ts';
import {
  computePayloadHash,
  type PayloadHashFields,
} from '../../../src/wagering/application/payload-hash.ts';
import { WagerTransactionProcessed } from '../../../src/wagering/domain/events/wager-transaction-processed.ts';
import { WagerTransactionRejected } from '../../../src/wagering/domain/events/wager-transaction-rejected.ts';
import { FailureCode } from '../../../src/wagering/domain/failure-code.ts';
import {
  INTERNAL_PROVIDER_ID,
  WagerTransaction,
} from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import { WagerTransactionStatus } from '../../../src/wagering/domain/wager-transaction-status.ts';
import { MikroOrmWagerTransactionRepository } from '../../../src/wagering/infrastructure/persistence/mikro-orm-wager-transaction.repository.ts';
import { WalletBalanceChanged } from '../../../src/wallet/domain/events/wallet-balance-changed.ts';
import { LedgerDirection } from '../../../src/wallet/domain/ledger-direction.ts';
import { SystemLedgerEntry } from '../../../src/wallet/domain/system-ledger-entry.ts';
import { Wallet } from '../../../src/wallet/domain/wallet.ts';
import type { WalletLedgerEntry } from '../../../src/wallet/domain/wallet-ledger-entry.ts';
import { MikroOrmLedgerReader } from '../../../src/wallet/infrastructure/persistence/mikro-orm-ledger-reader.ts';
import { MikroOrmWalletRepository } from '../../../src/wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId, walletBalances } from '../support/fixtures.ts';
import { pollUntil } from '../support/poll.ts';

// Sections 6.5 and 11: inbox, transaction, balance, ledger entry, its house counterpart and outbox
// share one SQL transaction, so they are kept or discarded together. The flow below is the smallest one that
// drives every repository in the order the triggers demand (the wallet locked first, the
// transaction stored before the movement that writes its entry); it is not the use case.

const CONSUMER = 'wager-transactions-consumer';
const PROVIDER = 'provider-a';
const CURRENCY = 'BRL';
const ROUND_ID = 'round-987';
const GAME_ID = 'fortune-chimp';

const TABLES = [
  'inbox_messages',
  'wager_transactions',
  'wallets',
  'wallet_ledger_entries',
  'system_ledger_entries',
  'outbox_messages',
] as const;
type Table = (typeof TABLES)[number];

let db: TestDatabase;
let wallets: MikroOrmWalletRepository;
let ledger: MikroOrmLedgerReader;
let transactions: MikroOrmWagerTransactionRepository;
let inbox: MikroOrmInboxRepository;
let outbox: MikroOrmOutboxRepository;

beforeAll(async () => {
  db = await createTestDatabase();
  wallets = new MikroOrmWalletRepository(db.runner);
  ledger = new MikroOrmLedgerReader(db.runner);
  transactions = new MikroOrmWagerTransactionRepository(db.runner);
  inbox = new MikroOrmInboxRepository(db.runner);
  outbox = new MikroOrmOutboxRepository(db.runner);
});

afterAll(async () => {
  await db?.drop();
});

class WorkFailed extends Error {
  override readonly name = 'WorkFailed';
}

interface Signal<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function signal<T = void>(): Signal<T> {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function brl(amount: string): Money {
  return Money.from({ amount, currency: CURRENCY });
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

// ---- database state ------------------------------------------------------------------------

interface TableState {
  rows: number;
  /** md5 of every row as text, in a fixed order: equal digests mean identical content. */
  digest: string;
}

type DatabaseState = Record<Table, TableState>;

type Query = (sql: string) => Promise<TableState[]>;

async function stateWith(query: Query): Promise<DatabaseState> {
  const state = {} as DatabaseState;
  // One statement at a time: inside a transaction they share one connection.
  for (const table of TABLES) {
    const [row] = await query(
      `SELECT count(*)::integer AS rows,
              md5(COALESCE(string_agg(t::text, '|' ORDER BY t::text), '')) AS digest
         FROM ${table} t`,
    );
    if (row === undefined) {
      throw new Error(`no state row for ${table}`);
    }
    state[table] = row;
  }
  return state;
}

/** The six tables as committed, seen from outside any transaction. */
function databaseState(): Promise<DatabaseState> {
  return stateWith((sql) => db.sql<TableState>(sql));
}

/** The six tables as the current runner transaction sees them, uncommitted writes included. */
function stateInsideTransaction(): Promise<DatabaseState> {
  return stateWith((sql) => db.runner.transactionalEntityManager().execute<TableState[]>(sql));
}

function rowCounts(state: DatabaseState): Record<Table, number> {
  const counts = {} as Record<Table, number>;
  for (const table of TABLES) {
    counts[table] = state[table].rows;
  }
  return counts;
}

function plus(
  counts: Record<Table, number>,
  added: Partial<Record<Table, number>>,
): Record<Table, number> {
  const result = { ...counts };
  for (const table of TABLES) {
    result[table] += added[table] ?? 0;
  }
  return result;
}

// ---- domain objects and the flow over the repositories -------------------------------------

function openingTransaction(wallet: Wallet, money: Money, id: string): WagerTransaction {
  return WagerTransaction.createOpening({
    id,
    walletId: wallet.id,
    playerId: wallet.playerId,
    money,
    at: wallet.createdAt,
    payloadHash: computePayloadHash({
      providerId: INTERNAL_PROVIDER_ID,
      externalTransactionId: `opening:${wallet.id}`,
      playerId: wallet.playerId,
      walletId: wallet.id,
      roundId: 'opening',
      gameId: 'opening',
      kind: WagerTransactionKind.Opening,
      money,
    }),
  });
}

/** Opens a wallet with a positive balance: wallet, OPENING transaction and entry in one run. */
async function openWallet(balance: string, playerId = `player-${newId()}`): Promise<Wallet> {
  const money = brl(balance);
  const openingTransactionId = newId();
  const { wallet, openingEntry } = Wallet.open({
    id: newId(),
    playerId,
    initialBalance: money,
    at: new Date(),
    openingTransactionId,
    openingEntryId: newId(),
  });
  if (openingEntry === undefined) {
    throw new Error('openWallet needs a positive balance');
  }
  const opening = openingTransaction(wallet, money, openingTransactionId);
  await db.runner.run(async () => {
    await wallets.insert(wallet);
    await transactions.insert(opening);
    await wallets.appendOpeningEntry(
      openingEntry,
      SystemLedgerEntry.counterpartOf(openingEntry, opening.systemAccountFor()),
    );
  });
  return wallet;
}

/** An SQS delivery of a BET (section 10). */
interface Delivery {
  messageId: string;
  walletId: string;
  playerId: string;
  externalTransactionId: string;
  amount: string;
}

function deliveryFor(wallet: Wallet, amount: string): Delivery {
  return {
    messageId: `msg-${newId()}`,
    walletId: wallet.id,
    playerId: wallet.playerId,
    externalTransactionId: `bet-${newId()}`,
    amount,
  };
}

function keyOf(delivery: Delivery): string {
  return `${PROVIDER}:${delivery.externalTransactionId}`;
}

function betFields(delivery: Delivery): PayloadHashFields {
  return {
    providerId: PROVIDER,
    externalTransactionId: delivery.externalTransactionId,
    playerId: delivery.playerId,
    walletId: delivery.walletId,
    roundId: ROUND_ID,
    gameId: GAME_ID,
    kind: WagerTransactionKind.Bet,
    money: brl(delivery.amount),
  };
}

function betTransaction(delivery: Delivery, at: Date): WagerTransaction {
  const fields = betFields(delivery);
  return WagerTransaction.create({
    id: newId(),
    ...fields,
    idempotencyKey: keyOf(delivery),
    payloadHash: computePayloadHash(fields),
    createdAt: at,
  });
}

function received(delivery: Delivery): InboxMessage {
  return InboxMessage.receive({
    consumerName: CONSUMER,
    messageId: delivery.messageId,
    payloadHash: computePayloadHash(betFields(delivery)),
    receivedAt: new Date(),
  });
}

async function lock(walletId: string): Promise<Wallet> {
  const wallet = await wallets.lockById(walletId);
  if (wallet === undefined) {
    throw new Error('the wallet to lock does not exist');
  }
  return wallet;
}

/** Debits the wallet and marks the transaction PROCESSED, or rejects it for lack of funds. */
function debitOrReject(
  wallet: Wallet,
  transaction: WagerTransaction,
  at: Date,
): WalletLedgerEntry | undefined {
  try {
    const entry = wallet.debit({
      money: transaction.money,
      transactionId: transaction.id,
      entryId: newId(),
      at,
    });
    transaction.markProcessed(undefined, wallet.balance, at);
    return entry;
  } catch (error) {
    if (!(error instanceof InsufficientFundsError)) {
      throw error;
    }
    transaction.reject(transaction.insufficientFundsFailureCode(), wallet.balance, at);
    return undefined;
  }
}

function eventsOf(
  wallet: Wallet,
  transaction: WagerTransaction,
  entry: WalletLedgerEntry | undefined,
  messageId: string,
  at: Date,
): IntegrationEvent<unknown>[] {
  const context = () => ({
    eventId: newId(),
    correlationId: messageId,
    causationId: messageId,
    occurredAt: at,
  });
  if (entry === undefined) {
    return [WagerTransactionRejected.from(transaction, context())];
  }
  return [
    WagerTransactionProcessed.from(transaction, context()),
    WalletBalanceChanged.from(wallet, entry, context()),
  ];
}

interface Applied {
  wallet: Wallet;
  transaction: WagerTransaction;
  entry: WalletLedgerEntry | undefined;
  messages: OutboxMessage[];
  inboxMessage: InboxMessage;
}

interface ConsumeOptions {
  /** Sent in the same outbox INSERT as the real events, to make that statement fail on purpose. */
  extraOutboxMessages?: readonly OutboxMessage[];
}

/**
 * One delivery inside the current runner transaction: inbox, wallet lock, transaction already in
 * its final state, balance and entry, outbox, inbox marked processed. 'duplicate' when the inbox
 * already holds the message.
 */
async function consumeInTransaction(
  delivery: Delivery,
  options: ConsumeOptions = {},
): Promise<Applied | 'duplicate'> {
  const inboxMessage = received(delivery);
  if (!(await inbox.insertIfAbsent(inboxMessage))) {
    return 'duplicate';
  }
  const wallet = await lock(delivery.walletId);
  const at = new Date();
  const transaction = betTransaction(delivery, at);
  const entry = debitOrReject(wallet, transaction, at);
  await transactions.insert(transaction);
  if (entry !== undefined) {
    await wallets.applyMovement(
      wallet,
      entry,
      SystemLedgerEntry.counterpartOf(entry, transaction.systemAccountFor()),
    );
  }
  const messages = eventsOf(wallet, transaction, entry, delivery.messageId, at).map((event) =>
    OutboxMessage.enqueue(event),
  );
  await outbox.insertAll([...messages, ...(options.extraOutboxMessages ?? [])]);
  inboxMessage.markProcessed(at);
  await inbox.markProcessed(inboxMessage);
  return { wallet, transaction, entry, messages, inboxMessage };
}

function consume(delivery: Delivery): Promise<Applied | 'duplicate'> {
  return db.runner.run(() => consumeInTransaction(delivery));
}

function applied(result: Applied | 'duplicate'): Applied {
  if (result === 'duplicate') {
    throw new Error('expected the delivery to be applied');
  }
  return result;
}

// ---- assertions ----------------------------------------------------------------------------

async function expectWallet(walletId: string, amount: string, version: number): Promise<void> {
  const wallet = await wallets.findById(walletId);
  expect({ balance: wallet?.balance.toJSON(), version: wallet?.version }).toEqual({
    balance: { amount, currency: CURRENCY },
    version,
  });
}

/** Section 13: the stored balance equals the balance rebuilt from the ledger. */
async function expectConsistent(walletId: string): Promise<void> {
  const balances = await walletBalances(db, walletId);
  expect(balances.stored).toBe(balances.reconstructed);
}

function entryState(entry: WalletLedgerEntry | undefined) {
  return entry === undefined
    ? undefined
    : {
        transactionId: entry.transactionId,
        direction: entry.direction,
        money: entry.money.toJSON().amount,
        balanceBefore: entry.balanceBefore.toJSON().amount,
        balanceAfter: entry.balanceAfter.toJSON().amount,
        walletVersion: entry.walletVersion,
      };
}

function inboxState(message: InboxMessage | undefined) {
  return message === undefined
    ? undefined
    : {
        consumerName: message.consumerName,
        messageId: message.messageId,
        payloadHash: message.payloadHash,
        receivedAt: message.receivedAt.toISOString(),
        processedAt: message.processedAt?.toISOString(),
      };
}

/** Outbox rows read through the record, independent of the repository. */
async function storedOutbox(ids: readonly string[]): Promise<OutboxMessage[]> {
  const rows = await db.orm.em.fork().find(OutboxMessageRecord, { id: { $in: [...ids] } });
  return rows.map(outboxMessageFromRow);
}

async function backendPid(): Promise<number> {
  const [row] = await db.runner
    .transactionalEntityManager()
    .execute<{ pid: number }[]>('SELECT pg_backend_pid() AS pid');
  if (row === undefined) {
    throw new Error('pg_backend_pid() returned no row');
  }
  return row.pid;
}

async function isBlockedBy(waiting: number, holder: number): Promise<boolean> {
  const [row] = await db.sql<{ blocked: boolean }>(
    'SELECT ?::integer = ANY(pg_blocking_pids(?::integer)) AS blocked',
    [holder, waiting],
  );
  return row?.blocked === true;
}

// ---- tests ---------------------------------------------------------------------------------

describe('one delivery across the six tables', () => {
  it('discards the inbox, transaction, balance, entry and outbox rows when the work throws after writing them', async () => {
    const wallet = await openWallet('100.00');
    const delivery = deliveryFor(wallet, '30.00');
    const before = await databaseState();
    const seen: { inside?: DatabaseState; balanceInside?: string } = {};

    const error = await failureOf(
      db.runner.run(async () => {
        applied(await consumeInTransaction(delivery));
        seen.inside = await stateInsideTransaction();
        seen.balanceInside = (await wallets.findById(wallet.id))?.balance.toJSON().amount;
        throw new WorkFailed('fails after every write');
      }),
    );

    expect(error).toBeInstanceOf(WorkFailed);
    // Every write happened inside the transaction...
    if (seen.inside === undefined) {
      throw new Error('the work did not reach its last step');
    }
    expect(rowCounts(seen.inside)).toEqual(
      plus(rowCounts(before), {
        inbox_messages: 1,
        wager_transactions: 1,
        wallet_ledger_entries: 1,
        system_ledger_entries: 1,
        outbox_messages: 2,
      }),
    );
    expect(seen.inside.wallets.digest).not.toBe(before.wallets.digest);
    expect(seen.balanceInside).toBe('70.00');
    // ...and none of them outlived the rollback.
    expect(await databaseState()).toEqual(before);
    await expectWallet(wallet.id, '100.00', 1);
    expect(await inbox.find(CONSUMER, delivery.messageId)).toBeUndefined();
    expect(await transactions.findByIdempotencyKey(keyOf(delivery))).toBeUndefined();
    await expectConsistent(wallet.id);
  });

  it('commits the six together, and what they hold agrees', async () => {
    const wallet = await openWallet('100.00');
    const delivery = deliveryFor(wallet, '30.00');
    const before = await databaseState();

    const result = applied(await consume(delivery));

    const after = await databaseState();
    expect(rowCounts(after)).toEqual(
      plus(rowCounts(before), {
        inbox_messages: 1,
        wager_transactions: 1,
        wallet_ledger_entries: 1,
        system_ledger_entries: 1,
        outbox_messages: 2,
      }),
    );
    expect(after.wallets.digest).not.toBe(before.wallets.digest);

    await expectWallet(wallet.id, '70.00', 2);

    const transaction = await transactions.findByIdempotencyKey(keyOf(delivery));
    expect(transaction?.id).toBe(result.transaction.id);
    expect(transaction?.status).toBe(WagerTransactionStatus.Processed);
    expect(transaction?.observedBalance?.toJSON()).toEqual({ amount: '70.00', currency: CURRENCY });
    expect(transaction?.payloadHash).toBe(computePayloadHash(betFields(delivery)));
    const processedAt = transaction?.processedAt?.toISOString();
    expect(processedAt).toBeDefined();

    const entries = await ledger.listEntries(wallet.id, { afterWalletVersion: 1, limit: 10 });
    expect(entries.map(entryState)).toEqual([
      {
        transactionId: result.transaction.id,
        direction: LedgerDirection.Debit,
        money: '30.00',
        balanceBefore: '100.00',
        balanceAfter: '70.00',
        walletVersion: 2,
      },
    ]);

    const stored = await storedOutbox(result.messages.map((message) => message.id));
    expect(stored).toHaveLength(2);
    for (const message of result.messages) {
      expect(stored.find((row) => row.id === message.id)?.payload).toStrictEqual(message.payload);
    }
    const processed = stored.find((row) => row.eventType === 'WagerTransactionProcessed');
    expect(processed?.aggregateId).toBe(result.transaction.id);
    expect(processed?.payload).toMatchObject({
      correlationId: delivery.messageId,
      data: {
        transactionId: result.transaction.id,
        walletId: wallet.id,
        kind: WagerTransactionKind.Bet,
        money: { amount: '30.00', currency: CURRENCY },
        balance: { amount: '70.00', currency: CURRENCY },
        processedAt,
      },
    });
    const changed = stored.find((row) => row.eventType === 'WalletBalanceChanged');
    expect(changed?.aggregateId).toBe(wallet.id);
    expect(changed?.payload).toMatchObject({
      correlationId: delivery.messageId,
      data: {
        walletId: wallet.id,
        transactionId: result.transaction.id,
        direction: LedgerDirection.Debit,
        money: { amount: '30.00', currency: CURRENCY },
        balanceBefore: { amount: '100.00', currency: CURRENCY },
        balanceAfter: { amount: '70.00', currency: CURRENCY },
        walletVersion: 2,
      },
    });

    const message = await inbox.find(CONSUMER, delivery.messageId);
    expect(message?.payloadHash).toBe(transaction?.payloadHash);
    expect(message?.processedAt?.toISOString()).toBe(processedAt);
    await expectConsistent(wallet.id);
  });

  it('commits a REJECTED bet with its inbox and event, and nothing in the ledger', async () => {
    const wallet = await openWallet('20.00');
    const delivery = deliveryFor(wallet, '80.00');
    const before = await databaseState();

    const result = applied(await consume(delivery));

    expect(rowCounts(await databaseState())).toEqual(
      plus(rowCounts(before), { inbox_messages: 1, wager_transactions: 1, outbox_messages: 1 }),
    );
    expect(result.transaction.status).toBe(WagerTransactionStatus.Rejected);
    const transaction = await transactions.findById(result.transaction.id);
    expect(transaction?.failureCode).toBe(FailureCode.InsufficientFunds);
    expect(transaction?.observedBalance?.toJSON().amount).toBe('20.00');
    const [event] = await storedOutbox(result.messages.map((message) => message.id));
    expect(event?.eventType).toBe('WagerTransactionRejected');
    expect(event?.payload).toMatchObject({
      data: { transactionId: result.transaction.id, failureCode: FailureCode.InsufficientFunds },
    });
    expect((await inbox.find(CONSUMER, delivery.messageId))?.isProcessed()).toBe(true);
    await expectWallet(wallet.id, '20.00', 1);
    await expectConsistent(wallet.id);
  });
});

describe('a database failure in the middle of the run', () => {
  it('keeps nothing when the outbox INSERT hits an id that is already stored, and the retry applies once', async () => {
    const wallet = await openWallet('100.00');
    const earlier = applied(await consume(deliveryFor(wallet, '10.00')));
    const takenId = earlier.messages[0]?.id ?? '';
    const delivery = deliveryFor(wallet, '30.00');
    const before = await databaseState();

    const error = await failureOf(
      db.runner.run(() =>
        consumeInTransaction(delivery, {
          extraOutboxMessages: [
            OutboxMessage.rehydrate({
              id: takenId,
              aggregateId: wallet.id,
              eventType: 'WalletBalanceChanged',
              payload: { eventId: takenId },
              occurredAt: new Date(),
              attempts: 0,
            }),
          ],
        }),
      ),
    );

    expect(isUniqueViolation(error, 'outbox_messages_pkey')).toBe(true);
    // Inbox, transaction, wallet UPDATE and entry were written before the failing INSERT.
    expect(await databaseState()).toEqual(before);
    await expectWallet(wallet.id, '90.00', 2);
    expect(await inbox.find(CONSUMER, delivery.messageId)).toBeUndefined();
    expect(await transactions.findByIdempotencyKey(keyOf(delivery))).toBeUndefined();

    // The failed attempt left no inbox row behind, so the redelivery is applied, once.
    const retried = applied(await consume(delivery));
    expect(retried.transaction.status).toBe(WagerTransactionStatus.Processed);
    await expectWallet(wallet.id, '60.00', 3);
    await expectConsistent(wallet.id);
  });

  it('keeps nothing when the ledger trigger refuses the entry, not even the wallet UPDATE that preceded it', async () => {
    const wallet = await openWallet('100.00');
    const delivery = deliveryFor(wallet, '30.00');
    const before = await databaseState();

    const error = await failureOf(
      db.runner.run(async () => {
        await inbox.insertIfAbsent(received(delivery));
        const locked = await lock(wallet.id);
        const at = new Date();
        const transaction = betTransaction(delivery, at);
        const entry = locked.debit({
          money: transaction.money,
          transactionId: transaction.id,
          entryId: newId(),
          at,
        });
        // A caller bug: the transaction is stored REJECTED and the balance moves anyway (6.4).
        transaction.reject(FailureCode.InsufficientFunds, locked.balance, at);
        await transactions.insert(transaction);
        // applyMovement runs its guarded UPDATE first; the trigger fires on the INSERT after it.
        await wallets.applyMovement(
          locked,
          entry,
          SystemLedgerEntry.counterpartOf(entry, transaction.systemAccountFor()),
        );
      }),
    );

    expect(violatedConstraint(error)).toBe('wallet_ledger_entries_matches_transaction');
    expect(await databaseState()).toEqual(before);
    await expectWallet(wallet.id, '100.00', 1);
    expect(await inbox.find(CONSUMER, delivery.messageId)).toBeUndefined();
    await expectConsistent(wallet.id);
  });

  it('keeps nothing when the failure only shows up at COMMIT', async () => {
    const wallet = await openWallet('100.00');
    const delivery = deliveryFor(wallet, '30.00');
    const before = await databaseState();

    const error = await failureOf(
      db.runner.run(async () => {
        await inbox.insertIfAbsent(received(delivery));
        const locked = await lock(wallet.id);
        const at = new Date();
        const transaction = betTransaction(delivery, at);
        transaction.markProcessed(undefined, brl('70.00'), at);
        await transactions.insert(transaction);
        // The balance moves and the transaction is PROCESSED, both without the ledger entry; only
        // the deferred triggers notice, at COMMIT.
        await db.runner
          .transactionalEntityManager()
          .execute(
            'UPDATE wallets SET balance = balance - 30, version = version + 1 WHERE id = ?',
            [locked.id],
          );
        await outbox.insertAll([
          OutboxMessage.enqueue(
            WagerTransactionProcessed.from(transaction, {
              eventId: newId(),
              correlationId: delivery.messageId,
              occurredAt: at,
            }),
          ),
        ]);
      }),
    );

    // The deferred checks run in the order their rows were written: the transaction came first.
    expect(violatedConstraint(error)).toBe('wager_transactions_processed_has_ledger_entry');
    expect(await databaseState()).toEqual(before);
    await expectWallet(wallet.id, '100.00', 1);
    await expectConsistent(wallet.id);
  });
});

describe('opening a wallet with a balance', () => {
  it('writes the wallet, its OPENING transaction and the opening entry together', async () => {
    const before = await databaseState();

    const wallet = await openWallet('250.00');

    expect(rowCounts(await databaseState())).toEqual(
      plus(rowCounts(before), {
        wallets: 1,
        wager_transactions: 1,
        wallet_ledger_entries: 1,
        system_ledger_entries: 1,
      }),
    );
    await expectWallet(wallet.id, '250.00', 1);
    const opening = await transactions.findByProviderAndExternalId(
      INTERNAL_PROVIDER_ID,
      `opening:${wallet.id}`,
    );
    if (opening === undefined) {
      throw new Error('the OPENING transaction is not stored');
    }
    expect(opening.kind).toBe(WagerTransactionKind.Opening);
    expect(opening.status).toBe(WagerTransactionStatus.Processed);
    expect(opening.observedBalance?.toJSON().amount).toBe('250.00');
    const entries = await ledger.listEntries(wallet.id, { limit: 10 });
    expect(entries.map(entryState)).toEqual([
      {
        transactionId: opening.id,
        direction: LedgerDirection.Credit,
        money: '250.00',
        balanceBefore: '0.00',
        balanceAfter: '250.00',
        walletVersion: 1,
      },
    ]);
    await expectConsistent(wallet.id);
  });

  it('leaves no wallet behind when the last insert, the opening entry, fails; the player can open it again', async () => {
    const playerId = `player-${newId()}`;
    const money = brl('250.00');
    const { wallet, openingEntry } = Wallet.open({
      id: newId(),
      playerId,
      initialBalance: money,
      at: new Date(),
      openingTransactionId: newId(),
      openingEntryId: newId(),
    });
    // The entry points at another id than the OPENING stored before it: the ledger trigger refuses.
    const opening = openingTransaction(wallet, money, newId());
    const before = await databaseState();

    const error = await failureOf(
      db.runner.run(async () => {
        await wallets.insert(wallet);
        await transactions.insert(opening);
        if (openingEntry !== undefined) {
          await wallets.appendOpeningEntry(
            openingEntry,
            SystemLedgerEntry.counterpartOf(openingEntry, opening.systemAccountFor()),
          );
        }
      }),
    );

    expect(violatedConstraint(error)).toBe('wallet_ledger_entries_matches_transaction');
    expect(await databaseState()).toEqual(before);
    expect(await wallets.findById(wallet.id)).toBeUndefined();
    expect(await transactions.findById(opening.id)).toBeUndefined();

    // Had the wallet row survived, (playerId, currency) would now be taken.
    const reopened = await openWallet('250.00', playerId);
    await expectWallet(reopened.id, '250.00', 1);
    await expectConsistent(reopened.id);
  });

  it('leaves no wallet behind when the opening entry is never written', async () => {
    const money = brl('40.00');
    const openingTransactionId = newId();
    const { wallet } = Wallet.open({
      id: newId(),
      playerId: `player-${newId()}`,
      initialBalance: money,
      at: new Date(),
      openingTransactionId,
      openingEntryId: newId(),
    });
    const before = await databaseState();

    const error = await failureOf(
      db.runner.run(async () => {
        await wallets.insert(wallet);
        await transactions.insert(openingTransaction(wallet, money, openingTransactionId));
      }),
    );

    expect(violatedConstraint(error)).toBe('wallets_balance_has_ledger_entry');
    expect(await databaseState()).toEqual(before);
    expect(await wallets.findById(wallet.id)).toBeUndefined();
  });
});

describe('redelivery of the same message (section 10)', () => {
  it('stops at the inbox once the first delivery is committed, and no table changes', async () => {
    const wallet = await openWallet('100.00');
    const delivery = deliveryFor(wallet, '30.00');
    applied(await consume(delivery));
    const firstInbox = inboxState(await inbox.find(CONSUMER, delivery.messageId));
    const before = await databaseState();

    const second = await consume(delivery);

    expect(second).toBe('duplicate');
    expect(await databaseState()).toEqual(before);
    expect(inboxState(await inbox.find(CONSUMER, delivery.messageId))).toEqual(firstInbox);
    await expectWallet(wallet.id, '70.00', 2);
    await expectConsistent(wallet.id);
  });

  it('makes a redelivery racing the first one wait on the inbox row, then apply nothing', async () => {
    const wallet = await openWallet('100.00');
    const delivery = deliveryFor(wallet, '30.00');
    const firstHolds = signal<number>();
    const releaseFirst = signal();
    const secondStarted = signal<number>();

    const first = db.runner.run(async () => {
      const result = await consumeInTransaction(delivery);
      firstHolds.resolve(await backendPid());
      await releaseFirst.promise;
      return result;
    });
    const firstPid = await firstHolds.promise;

    const second = db.runner.run(async () => {
      secondStarted.resolve(await backendPid());
      return consumeInTransaction(delivery);
    });
    const secondPid = await secondStarted.promise;

    try {
      await pollUntil(
        'the redelivery to wait for the first delivery on the inbox row',
        async () => ((await isBlockedBy(secondPid, firstPid)) ? true : undefined),
        { timeoutMs: 5_000, intervalMs: 10 },
      );
    } finally {
      releaseFirst.resolve();
    }

    expect(applied(await first).transaction.status).toBe(WagerTransactionStatus.Processed);
    expect(await second).toBe('duplicate');
    const stored = await db.sql<{ id: string }>(
      'SELECT id FROM wager_transactions WHERE idempotency_key = ?',
      [keyOf(delivery)],
    );
    expect(stored).toHaveLength(1);
    await expectWallet(wallet.id, '70.00', 2);
    expect(await ledger.listEntries(wallet.id, { afterWalletVersion: 1, limit: 10 })).toHaveLength(
      1,
    );
    await expectConsistent(wallet.id);
  }, 15_000);
});

describe('section 13 invariant', () => {
  it('holds for every wallet this file touched, and no ledger entry is negative', async () => {
    const rows = await db.sql<{ id: string }>('SELECT id FROM wallets');

    expect(rows.length).toBeGreaterThan(0);
    for (const { id } of rows) {
      await expectConsistent(id);
    }
    const [negative] = await db.sql<{ count: number }>(
      'SELECT count(*)::integer AS count FROM wallet_ledger_entries WHERE balance_before < 0 OR balance_after < 0',
    );
    expect(negative?.count).toBe(0);
  });
});
