import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { isUniqueViolation } from '../../../src/database/persistence-errors.ts';
import { OutboxMessage } from '../../../src/messaging/domain/outbox-message.ts';
import type { OutboxRepository } from '../../../src/messaging/domain/outbox-repository.ts';
import { outboxMessageFromRow } from '../../../src/messaging/infrastructure/persistence/outbox-message.mapper.ts';
import { OutboxMessageRecord } from '../../../src/messaging/infrastructure/persistence/outbox-message.record.ts';
import { InvalidCommandError, PersistenceError } from '../../../src/shared/errors.ts';
import { Money } from '../../../src/shared/money.ts';
import { computePayloadHash } from '../../../src/wagering/application/payload-hash.ts';
import { INTERNAL_PROVIDER_ID } from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import { WagerTransactionStatus } from '../../../src/wagering/domain/wager-transaction-status.ts';
import type { OpenWalletOutcome } from '../../../src/wallet/application/wallet.contract.ts';
import { LedgerDirection } from '../../../src/wallet/domain/ledger-direction.ts';
import type { Wallet } from '../../../src/wallet/domain/wallet.ts';
import type { WalletRepository } from '../../../src/wallet/domain/wallet-repository.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId, walletBalances } from '../support/fixtures.ts';
import { markSensitiveAmount, markSensitiveText } from '../support/log-hygiene.ts';
import {
  brl,
  CURRENCY,
  type DatabaseState,
  databaseState,
  deferred,
  failureOf,
  intercept,
  plus,
  rowCounts,
  stateInsideTransaction,
  walletApplication,
} from './support.ts';

// Balances and amounts these tests expect: no log line may hold them.
markSensitiveAmount('20.00');

// OpenWalletUseCase over the real repositories: what each opening leaves in the six tables.

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db?.drop();
});

class WorkFailed extends Error {
  override readonly name = 'WorkFailed';
}

function newPlayerId(): string {
  const playerId = `player-${newId()}`;
  markSensitiveText(playerId);
  return playerId;
}

function opened(outcome: OpenWalletOutcome): Wallet {
  if (outcome.type !== 'OPENED') {
    throw new Error(`expected OPENED, got ${outcome.type}`);
  }
  return outcome.wallet;
}

async function walletsOf(playerId: string): Promise<{ id: string; currency: string }[]> {
  return db.sql<{ id: string; currency: string }>(
    'SELECT id, currency FROM wallets WHERE player_id = ? ORDER BY currency',
    [playerId],
  );
}

/** Outbox rows of the given aggregates, in publication order. */
async function storedOutbox(aggregateIds: readonly string[]): Promise<OutboxMessage[]> {
  const rows = await db.orm.em
    .fork()
    .find(
      OutboxMessageRecord,
      { aggregateId: { $in: [...aggregateIds] } },
      { orderBy: { occurredAt: 'asc', id: 'asc' }, disableIdentityMap: true },
    );
  return rows.map(outboxMessageFromRow);
}

async function expectConsistent(walletId: string): Promise<void> {
  const balances = await walletBalances(db, walletId);
  expect(balances.stored).toBe(balances.reconstructed);
}

describe('opening a wallet with a positive balance', () => {
  it('writes the wallet at version 1, a PROCESSED OPENING, the version 1 CREDIT entry and two events', async () => {
    const app = walletApplication(db);
    const playerId = newPlayerId();
    const now = app.clock.now();
    const before = await databaseState(db);

    const wallet = opened(
      await app.open.execute(
        { playerId, initialBalance: brl('250.00') },
        { correlationId: 'corr-open-1' },
      ),
    );

    expect(app.runner.runs).toBe(1);
    expect(rowCounts(await databaseState(db))).toEqual(
      plus(rowCounts(before), {
        wallets: 1,
        wager_transactions: 1,
        wallet_ledger_entries: 1,
        system_ledger_entries: 1,
        outbox_messages: 2,
      }),
    );
    expect({
      playerId: wallet.playerId,
      currency: wallet.currency,
      version: wallet.version,
    }).toEqual({ playerId, currency: CURRENCY, version: 1 });

    const stored = await app.wallets.findById(wallet.id);
    expect(stored?.balance.toJSON()).toEqual({ amount: '250.00', currency: CURRENCY });
    expect(stored?.version).toBe(1);
    expect(stored?.playerId).toBe(playerId);
    expect(stored?.createdAt.toISOString()).toBe(now.toISOString());

    const opening = await app.transactions.findByProviderAndExternalId(
      INTERNAL_PROVIDER_ID,
      `opening:${wallet.id}`,
    );
    if (opening === undefined) {
      throw new Error('the OPENING transaction is not stored');
    }
    expect(opening.kind).toBe(WagerTransactionKind.Opening);
    expect(opening.status).toBe(WagerTransactionStatus.Processed);
    expect(opening.walletId).toBe(wallet.id);
    expect(opening.playerId).toBe(playerId);
    expect(opening.idempotencyKey).toBe(`${INTERNAL_PROVIDER_ID}:opening:${wallet.id}`);
    expect(opening.money.toJSON()).toEqual({ amount: '250.00', currency: CURRENCY });
    expect(opening.observedBalance?.toJSON()).toEqual({ amount: '250.00', currency: CURRENCY });
    expect(opening.processedAt?.toISOString()).toBe(now.toISOString());
    expect(opening.payloadHash).toBe(
      computePayloadHash({
        providerId: INTERNAL_PROVIDER_ID,
        externalTransactionId: `opening:${wallet.id}`,
        playerId,
        walletId: wallet.id,
        roundId: 'opening',
        gameId: 'opening',
        kind: WagerTransactionKind.Opening,
        money: brl('250.00'),
      }),
    );

    const entries = await app.ledger.listEntries(wallet.id, { limit: 10 });
    expect(
      entries.map((entry) => ({
        transactionId: entry.transactionId,
        direction: entry.direction,
        money: entry.money.toJSON().amount,
        balanceBefore: entry.balanceBefore.toJSON().amount,
        balanceAfter: entry.balanceAfter.toJSON().amount,
        walletVersion: entry.walletVersion,
      })),
    ).toEqual([
      {
        transactionId: opening.id,
        direction: LedgerDirection.Credit,
        money: '250.00',
        balanceBefore: '0.00',
        balanceAfter: '250.00',
        walletVersion: 1,
      },
    ]);
    // The house side: the money that opened the wallet came in through FUNDING.
    expect(
      await db.sql(
        `SELECT s.account, s.direction, s.amount::text AS amount, s.currency
           FROM system_ledger_entries s
           JOIN wallet_ledger_entries e ON e.id = s.wallet_entry_id
          WHERE s.transaction_id = ? AND e.wallet_id = ?`,
        [opening.id, wallet.id],
      ),
    ).toEqual([{ account: 'FUNDING', direction: 'DEBIT', amount: '250.00', currency: CURRENCY }]);

    const events = await storedOutbox([opening.id, wallet.id]);
    expect(events.map((event) => [event.eventType, event.aggregateId])).toEqual([
      ['WagerTransactionProcessed', opening.id],
      ['WalletBalanceChanged', wallet.id],
    ]);
    const [processed, changed] = events;
    expect(processed?.payload).toMatchObject({
      eventType: 'WagerTransactionProcessed',
      correlationId: 'corr-open-1',
      occurredAt: now.toISOString(),
      data: {
        transactionId: opening.id,
        providerId: INTERNAL_PROVIDER_ID,
        walletId: wallet.id,
        kind: WagerTransactionKind.Opening,
        money: { amount: '250.00', currency: CURRENCY },
        balance: { amount: '250.00', currency: CURRENCY },
        processedAt: now.toISOString(),
      },
    });
    expect(changed?.payload).toMatchObject({
      eventType: 'WalletBalanceChanged',
      correlationId: 'corr-open-1',
      occurredAt: now.toISOString(),
      data: {
        walletId: wallet.id,
        transactionId: opening.id,
        direction: LedgerDirection.Credit,
        money: { amount: '250.00', currency: CURRENCY },
        balanceBefore: { amount: '0.00', currency: CURRENCY },
        balanceAfter: { amount: '250.00', currency: CURRENCY },
        walletVersion: 1,
      },
    });
    // The HTTP entry has no cause to record.
    expect(processed?.payload).not.toHaveProperty('causationId');
    expect(changed?.payload).not.toHaveProperty('causationId');
    await expectConsistent(wallet.id);
  });

  it('keeps nothing when the run fails after its last write: all five writes share one SQL transaction', async () => {
    const playerId = newPlayerId();
    const real = walletApplication(db).outbox;
    const seen: { inside?: DatabaseState } = {};
    const failingOutbox = intercept<OutboxRepository>(real, {
      insertAll: async (messages) => {
        await real.insertAll(messages);
        seen.inside = await stateInsideTransaction(db);
        throw new WorkFailed('fails after every write');
      },
    });
    const app = walletApplication(db, { outbox: failingOutbox });
    const before = await databaseState(db);

    const error = await failureOf(
      app.open.execute({ playerId, initialBalance: brl('80.00') }, { correlationId: 'corr' }),
    );

    expect(error).toBeInstanceOf(WorkFailed);
    if (seen.inside === undefined) {
      throw new Error('the run did not reach the outbox');
    }
    expect(rowCounts(seen.inside)).toEqual(
      plus(rowCounts(before), {
        wallets: 1,
        wager_transactions: 1,
        wallet_ledger_entries: 1,
        system_ledger_entries: 1,
        outbox_messages: 2,
      }),
    );
    expect(await databaseState(db)).toEqual(before);
    expect(await walletsOf(playerId)).toEqual([]);
    expect(app.logger.lines).toEqual([]);

    // Had the wallet row survived, (playerId, currency) would now be taken.
    const reopened = opened(
      await walletApplication(db).open.execute(
        { playerId, initialBalance: brl('80.00') },
        { correlationId: 'corr' },
      ),
    );
    await expectConsistent(reopened.id);
  });

  it('keeps nothing when the database refuses the outbox INSERT (an event id already stored)', async () => {
    const app = walletApplication(db);
    const earlier = opened(
      await app.open.execute(
        { playerId: newPlayerId(), initialBalance: brl('10.00') },
        { correlationId: 'corr' },
      ),
    );
    const [taken] = await storedOutbox([earlier.id]);
    if (taken === undefined) {
      throw new Error('the earlier opening stored no WalletBalanceChanged');
    }
    const real = app.outbox;
    const collidingOutbox = intercept<OutboxRepository>(real, {
      insertAll: (messages) =>
        real.insertAll([
          ...messages,
          OutboxMessage.rehydrate({
            id: taken.id,
            aggregateId: taken.aggregateId,
            eventType: taken.eventType,
            payload: { eventId: taken.id },
            occurredAt: new Date(),
            attempts: 0,
          }),
        ]),
    });
    const playerId = newPlayerId();
    const before = await databaseState(db);

    const error = await failureOf(
      walletApplication(db, { outbox: collidingOutbox }).open.execute(
        { playerId, initialBalance: brl('60.00') },
        { correlationId: 'corr' },
      ),
    );

    expect(error).toBeInstanceOf(PersistenceError);
    expect(isUniqueViolation(error, 'outbox_messages_pkey')).toBe(true);
    expect(await databaseState(db)).toEqual(before);
    expect(await walletsOf(playerId)).toEqual([]);
  });
});

describe('opening a wallet with a zero balance', () => {
  it('writes only the wallet, at version 1: no transaction, no entry, no event', async () => {
    const app = walletApplication(db);
    const before = await databaseState(db);

    const wallet = opened(
      await app.open.execute(
        { playerId: newPlayerId(), initialBalance: brl('0.00') },
        { correlationId: 'corr' },
      ),
    );

    expect(rowCounts(await databaseState(db))).toEqual(plus(rowCounts(before), { wallets: 1 }));
    const stored = await app.wallets.findById(wallet.id);
    expect(stored?.balance.toJSON()).toEqual({ amount: '0.00', currency: CURRENCY });
    expect(stored?.version).toBe(1);
    expect(
      await app.transactions.findByProviderAndExternalId(
        INTERNAL_PROVIDER_ID,
        `opening:${wallet.id}`,
      ),
    ).toBeUndefined();
    expect(await storedOutbox([wallet.id])).toEqual([]);
    expect(await walletBalances(db, wallet.id)).toEqual({
      stored: '0.00',
      reconstructed: '0.00',
      entryCount: 0,
    });
  });
});

describe('a wallet that already exists', () => {
  it('answers ALREADY_EXISTS for the same player and currency and writes nothing, with or without a balance', async () => {
    const playerId = newPlayerId();
    const first = opened(
      await walletApplication(db).open.execute(
        { playerId, initialBalance: brl('100.00') },
        { correlationId: 'corr' },
      ),
    );
    const before = await databaseState(db);
    const app = walletApplication(db);

    const withBalance = await app.open.execute(
      { playerId, initialBalance: brl('70.00') },
      { correlationId: 'corr' },
    );
    const withZero = await app.open.execute(
      { playerId, initialBalance: brl('0.00') },
      { correlationId: 'corr' },
    );

    expect(withBalance).toEqual({ type: 'ALREADY_EXISTS' });
    expect(withZero).toEqual({ type: 'ALREADY_EXISTS' });
    expect(await databaseState(db)).toEqual(before);
    expect(await walletsOf(playerId)).toEqual([{ id: first.id, currency: CURRENCY }]);
    expect(app.logger.lines).toEqual([
      { level: 'info', fields: { outcome: 'ALREADY_EXISTS' }, message: 'wallet opened' },
      { level: 'info', fields: { outcome: 'ALREADY_EXISTS' }, message: 'wallet opened' },
    ]);
  });

  it('opens a second wallet for the same player in another currency', async () => {
    const playerId = newPlayerId();
    const app = walletApplication(db);

    const inBrl = opened(
      await app.open.execute({ playerId, initialBalance: brl('10.00') }, { correlationId: 'c' }),
    );
    const inUsd = opened(
      await app.open.execute(
        { playerId, initialBalance: Money.from({ amount: '20.00', currency: 'USD' }) },
        { correlationId: 'c' },
      ),
    );

    expect(inUsd.id).not.toBe(inBrl.id);
    expect(await walletsOf(playerId)).toEqual([
      { id: inBrl.id, currency: 'BRL' },
      { id: inUsd.id, currency: 'USD' },
    ]);
    await expectConsistent(inBrl.id);
    await expectConsistent(inUsd.id);
  });

  it('opens exactly one wallet out of 10 simultaneous openings of the same player and currency', async () => {
    const attempts = 10;
    const playerId = newPlayerId();
    const real = walletApplication(db).wallets;
    // A gate: no INSERT is sent before all ten runs are open, so they really overlap.
    const allInside = deferred();
    let inside = 0;
    const gatedWallets = intercept<WalletRepository>(real, {
      insert: async (wallet) => {
        inside += 1;
        if (inside === attempts) {
          allInside.resolve();
        }
        await allInside.promise;
        return real.insert(wallet);
      },
    });
    const app = walletApplication(db, { wallets: gatedWallets });
    const before = await databaseState(db);

    const outcomes = await Promise.all(
      Array.from({ length: attempts }, () =>
        app.open.execute({ playerId, initialBalance: brl('50.00') }, { correlationId: 'corr' }),
      ),
    );

    expect(app.runner.runs).toBe(attempts);
    const winners = outcomes.filter((outcome) => outcome.type === 'OPENED');
    expect(winners).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.type === 'ALREADY_EXISTS')).toHaveLength(
      attempts - 1,
    );
    const wallet = opened(winners[0] ?? { type: 'ALREADY_EXISTS' });
    expect(await walletsOf(playerId)).toEqual([{ id: wallet.id, currency: CURRENCY }]);
    expect(rowCounts(await databaseState(db))).toEqual(
      plus(rowCounts(before), {
        wallets: 1,
        wager_transactions: 1,
        wallet_ledger_entries: 1,
        system_ledger_entries: 1,
        outbox_messages: 2,
      }),
    );
    expect(await walletBalances(db, wallet.id)).toEqual({
      stored: '50.00',
      reconstructed: '50.00',
      entryCount: 1,
    });
  }, 15_000);
});

describe('invalid input', () => {
  it('refuses a blank playerId as InvalidCommandError before any I/O', async () => {
    const app = walletApplication(db);
    const before = await databaseState(db);

    const error = await failureOf(
      app.open.execute({ playerId: '   ', initialBalance: brl('10.00') }, { correlationId: 'c' }),
    );

    expect(error).toBeInstanceOf(InvalidCommandError);
    expect((error as Error).message).toBe('id and playerId must not be blank');
    expect(app.runner.runs).toBe(0);
    expect(app.logger.lines).toEqual([]);
    expect(await databaseState(db)).toEqual(before);
  });

  it('refuses a negative initial balance as InvalidCommandError before any I/O', async () => {
    const app = walletApplication(db);
    const negative = Money.zero(CURRENCY).subtract(brl('1.00'));
    const before = await databaseState(db);

    const error = await failureOf(
      app.open.execute(
        { playerId: newPlayerId(), initialBalance: negative },
        { correlationId: 'c' },
      ),
    );

    expect(error).toBeInstanceOf(InvalidCommandError);
    expect((error as Error).message).toBe('initial balance must not be negative');
    expect(app.runner.runs).toBe(0);
    expect(await databaseState(db)).toEqual(before);
  });
});

describe('log', () => {
  it('logs the walletId and the outcome, never the playerId or the amount', async () => {
    const app = walletApplication(db);
    const playerId = `secret-player-${newId()}`;
    markSensitiveText(playerId);

    const wallet = opened(
      await app.open.execute({ playerId, initialBalance: brl('123.45') }, { correlationId: 'c' }),
    );

    expect(app.logger.lines).toEqual([
      {
        level: 'info',
        fields: { walletId: wallet.id, outcome: 'OPENED' },
        message: 'wallet opened',
      },
    ]);
    const logged = app.logger.serialized();
    expect(logged).not.toContain(playerId);
    expect(logged).not.toContain('123.45');
  });
});

describe('section 13 invariant', () => {
  it('holds for every wallet this file opened', async () => {
    const rows = await db.sql<{ id: string }>('SELECT id FROM wallets');

    expect(rows.length).toBeGreaterThan(0);
    for (const { id } of rows) {
      await expectConsistent(id);
    }
  });
});
