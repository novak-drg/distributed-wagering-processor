import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { OutboxRepository } from '../../../src/messaging/domain/outbox-repository.ts';
import { MikroOrmOutboxRepository } from '../../../src/messaging/infrastructure/persistence/mikro-orm-outbox.repository.ts';
import { PersistenceError } from '../../../src/shared/errors.ts';
import type { ApplyContext } from '../../../src/wagering/application/apply-wager-transaction.contract.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import { WagerTransactionStatus } from '../../../src/wagering/domain/wager-transaction-status.ts';
import { SystemAccount } from '../../../src/wallet/domain/system-account.ts';
import { SystemLedgerEntry } from '../../../src/wallet/domain/system-ledger-entry.ts';
import type { WalletRepository } from '../../../src/wallet/domain/wallet-repository.ts';
import { MikroOrmWalletRepository } from '../../../src/wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts';
import { arrive, at, createWorker, report } from '../pending-references/support.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId } from '../support/fixtures.ts';
import {
  bound,
  brl,
  CONSUMER,
  command,
  createHarness,
  eventsOf,
  expectWalletIntact,
  FixedClock,
  newWallet,
  storedTransaction,
  tablesSnapshot,
  walletState,
} from '../wagering-application/support.ts';
import { intercept, walletApplication } from '../wallet-application/support.ts';
import {
  failureOf,
  locksAndWrites,
  rowsOfTransaction,
  type StatementRecorder,
  statementRecorder,
} from './support.ts';

// The counterpart is one more statement of the SQL transaction that moves the balance: when the
// work fails after it, or the database refuses it, the balance, the entry and every other row of
// that run are discarded with it. The repository already refuses a counterpart that does not
// mirror its entry, so a counterpart on the wrong account is the one the database has to stop.

const ACCOUNT_MATCHES_KIND = 'system_ledger_entries_account_matches_kind';

class WorkFailed extends Error {
  override readonly name = 'WorkFailed';
}

let db: TestDatabase;
let recorder: StatementRecorder;

beforeAll(async () => {
  db = await createTestDatabase();
  recorder = await statementRecorder(db);
});

afterAll(async () => {
  await recorder?.close();
  await db?.drop();
});

/** The test database as seen through the recording runner. */
function recorded(): TestDatabase {
  return { ...db, runner: recorder.runner };
}

function queueContext(): ApplyContext {
  return {
    correlationId: 'correlation-atomicity',
    inbox: { consumerName: CONSUMER, messageId: `message-${newId()}` },
  };
}

function failingOutbox(real: OutboxRepository): OutboxRepository {
  return {
    ...bound(real),
    insertAll: async () => {
      throw new WorkFailed('the events could not be written');
    },
  };
}

/** The real repository, except that every movement is countered on `account`. */
function counteringOn(real: WalletRepository, account: SystemAccount): WalletRepository {
  return {
    ...bound(real),
    applyMovement: (wallet, entry) =>
      real.applyMovement(wallet, entry, SystemLedgerEntry.counterpartOf(entry, account)),
  };
}

function expectRefusedCounterpart(error: unknown): void {
  expect(error).toBeInstanceOf(PersistenceError);
  expect(error).toMatchObject({
    code: '23000',
    constraint: ACCOUNT_MATCHES_KIND,
    table: 'system_ledger_entries',
  });
}

describe('applying a transaction', () => {
  it('rolls the six tables back when the work fails after the counterpart was written', async () => {
    const wallet = await newWallet(db, '100.00');
    const real = new MikroOrmWalletRepository(db.runner);
    let counterpartInside: unknown;
    const wallets: WalletRepository = {
      ...bound(real),
      applyMovement: async (moved, entry, counterpart) => {
        await real.applyMovement(moved, entry, counterpart);
        counterpartInside = await db.runner.transactionalEntityManager().execute(
          `SELECT account, direction, amount::text AS amount
               FROM system_ledger_entries WHERE wallet_entry_id = ?`,
          [entry.id],
        );
      },
    };
    const harness = createHarness(db, {
      wallets,
      outbox: failingOutbox(new MikroOrmOutboxRepository(db.runner)),
    });
    const before = await tablesSnapshot(db);

    const error = await failureOf(harness.useCase.execute(command(wallet), queueContext()));

    expect(error).toBeInstanceOf(WorkFailed);
    expect(counterpartInside).toEqual([
      { account: 'STAKES', direction: 'CREDIT', amount: '25.00' },
    ]);
    expect(await tablesSnapshot(db)).toEqual(before);
  });

  it('discards the balance and the entry when the database refuses the counterpart, and names the rule', async () => {
    const wallet = await newWallet(db, '100.00');
    const harness = createHarness(recorded(), {
      wallets: counteringOn(new MikroOrmWalletRepository(recorder.runner), SystemAccount.Payouts),
    });
    const before = await tablesSnapshot(db);
    recorder.clear();

    const error = await failureOf(harness.useCase.execute(command(wallet), queueContext()));

    expectRefusedCounterpart(error);
    const [run] = recorder.transactions();
    expect(locksAndWrites(run ?? [])).toEqual([
      'insert inbox_messages',
      'lock wallets',
      'insert wager_transactions',
      'update wallets',
      'insert wallet_ledger_entries',
      'insert system_ledger_entries refused',
    ]);
    expect(run?.at(-1)).toBe('rollback');
    expect(await tablesSnapshot(db)).toEqual(before);
    expect(await walletState(db, wallet.id)).toEqual({ balance: '100.00', version: 1 });
  });
});

describe('resolving a waiting transaction', () => {
  it('rolls the settlement back as a whole when the database refuses the counterpart, and keeps only the reschedule', async () => {
    const start = new Date();
    const clock = new FixedClock(start);
    const arrivals = createHarness(db, { clock });
    const wallet = await newWallet(db, '100.00');
    const refund = await arrive(
      arrivals,
      command(wallet, {
        kind: WagerTransactionKind.Refund,
        money: brl('25.00'),
        referenceExternalTransactionId: 'ext-refunded-bet',
      }),
    );
    await arrive(
      arrivals,
      command(wallet, { externalTransactionId: 'ext-refunded-bet', money: brl('25.00') }),
    );
    const balanceBefore = await walletState(db, wallet.id);
    const refusing = createWorker(db, {
      clock,
      runner: recorder.runner,
      wallets: (real) => counteringOn(real, SystemAccount.Payouts),
    });
    clock.set(at(start, 1_000));
    recorder.clear();

    expect(await refusing.worker.runOnce()).toEqual(report({ examined: 1, rescheduled: 1 }));

    const [, settle, recovery] = recorder.transactions();
    expect(locksAndWrites(settle ?? [])).toEqual([
      'lock wallets',
      'update wager_transactions',
      'update wallets',
      'insert wallet_ledger_entries',
      'insert system_ledger_entries refused',
    ]);
    expect(settle?.at(-1)).toBe('rollback');
    expect(locksAndWrites(recovery ?? [])).toEqual(['lock wallets', 'update wager_transactions']);
    expect(recovery?.at(-1)).toBe('commit');
    const waiting = await storedTransaction(db, refund.id);
    expect(waiting).toMatchObject({ status: 'PENDING_REFERENCE', attempts: 1 });
    expect(await rowsOfTransaction(db, refund.id)).toEqual({ entries: 0, counterparts: 0 });
    expect(await walletState(db, wallet.id)).toEqual(balanceBefore);
    expect((await eventsOf(db, refund.id)).map((event) => event.eventType)).toEqual([
      'WagerTransactionPendingReference',
    ]);

    // The next retry, with the real repository, settles it with its counterpart.
    clock.set(new Date(waiting?.nextAttemptAt ?? start));
    expect(await createWorker(db, { clock }).worker.runOnce()).toEqual(
      report({ examined: 1, processed: 1 }),
    );
    expect((await storedTransaction(db, refund.id))?.status).toBe(WagerTransactionStatus.Processed);
    expect(await rowsOfTransaction(db, refund.id)).toEqual({ entries: 1, counterparts: 1 });
    await expectWalletIntact(db, wallet.id);
  });
});

describe('opening a wallet', () => {
  it('leaves no wallet when the work fails after the opening counterpart was written', async () => {
    const real = new MikroOrmOutboxRepository(db.runner);
    const app = walletApplication(db, { outbox: failingOutbox(real) });
    const playerId = `player-${newId()}`;
    const before = await tablesSnapshot(db);

    const error = await failureOf(
      app.open.execute(
        { playerId, initialBalance: brl('100.00') },
        { correlationId: 'correlation-atomicity' },
      ),
    );

    expect(error).toBeInstanceOf(WorkFailed);
    expect(await tablesSnapshot(db)).toEqual(before);
    expect(await db.sql('SELECT 1 FROM wallets WHERE player_id = ?', [playerId])).toEqual([]);
  });

  it('leaves no wallet when the database refuses the opening counterpart', async () => {
    const real = new MikroOrmWalletRepository(recorder.runner);
    const wallets = intercept<WalletRepository>(real, {
      appendOpeningEntry: (entry) =>
        real.appendOpeningEntry(
          entry,
          SystemLedgerEntry.counterpartOf(entry, SystemAccount.Stakes),
        ),
    });
    const app = walletApplication(recorded(), { wallets });
    const playerId = `player-${newId()}`;
    const before = await tablesSnapshot(db);
    recorder.clear();

    const error = await failureOf(
      app.open.execute(
        { playerId, initialBalance: brl('100.00') },
        { correlationId: 'correlation-atomicity' },
      ),
    );

    expectRefusedCounterpart(error);
    const [run] = recorder.transactions();
    expect(locksAndWrites(run ?? [])).toEqual([
      'insert wallets',
      'insert wager_transactions',
      'insert wallet_ledger_entries',
      'insert system_ledger_entries refused',
    ]);
    expect(run?.at(-1)).toBe('rollback');
    expect(await tablesSnapshot(db)).toEqual(before);
    expect(await db.sql('SELECT 1 FROM wallets WHERE player_id = ?', [playerId])).toEqual([]);
  });
});
