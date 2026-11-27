import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Money } from '../../../src/shared/money.ts';
import { FailureCode } from '../../../src/wagering/domain/failure-code.ts';
import { WagerTransaction } from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import { WagerTransactionStatus } from '../../../src/wagering/domain/wager-transaction-status.ts';
import { MikroOrmWagerTransactionRepository } from '../../../src/wagering/infrastructure/persistence/mikro-orm-wager-transaction.repository.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import {
  appendMovement,
  DEFAULT_PROVIDER_ID,
  newId,
  openWallet,
  payloadHash,
} from '../support/fixtures.ts';

// findDuePendingReferences reads the whole table, so this file owns its database and builds one
// fixed data set; every test only reads it.

const T = Date.parse('2026-11-26T12:00:00.000Z');
const at = (offsetMs: number) => new Date(T + offsetMs);

let db: TestDatabase;
let repository: MikroOrmWagerTransactionRepository;

/** PENDING_REFERENCE rows by name, as the domain built them. */
const waiting = new Map<string, WagerTransaction>();
const others: WagerTransaction[] = [];

function brl(amount: string): Money {
  return Money.from({ amount, currency: 'BRL' });
}

beforeAll(async () => {
  db = await createTestDatabase();
  repository = new MikroOrmWagerTransactionRepository(db.runner);
  // 100.00, so the PROCESSED BET below is committed with its debit (100.00 to 90.00).
  const { wallet } = await openWallet(db, { balance: '100.00' });

  const create = (kind: WagerTransactionKind) => {
    const externalTransactionId = `ext-${newId()}`;
    return WagerTransaction.create({
      id: newId(),
      providerId: DEFAULT_PROVIDER_ID,
      externalTransactionId,
      idempotencyKey: `${DEFAULT_PROVIDER_ID}:${externalTransactionId}`,
      payloadHash: payloadHash(),
      walletId: wallet.id,
      playerId: wallet.playerId,
      roundId: 'round-1',
      gameId: 'game-1',
      kind,
      money: brl('10.00'),
      createdAt: at(0),
      ...(kind === WagerTransactionKind.Bet
        ? {}
        : { referenceExternalTransactionId: `ext-${newId()}` }),
    });
  };
  const waitingFrom = (name: string, startedAt: number) => {
    const transaction = create(WagerTransactionKind.Refund);
    transaction.markPendingReference(at(startedAt));
    waiting.set(name, transaction);
    return transaction;
  };

  // The first wait is 1 s, the wait after one retry is 2 s; the rows are stored out of order.
  waitingFrom('late', 30); // due at T+1030
  waitingFrom('first', 0); // due at T+1000
  waitingFrom('tieA', 10); // due at T+1010
  waitingFrom('tieB', 10); // due at T+1010
  waitingFrom('retried', 0).scheduleReferenceRetry(at(500)); // due at T+2500
  waitingFrom('notYet', 5_000); // due at T+6000

  const pending = create(WagerTransactionKind.Bet);
  const processed = create(WagerTransactionKind.Bet);
  processed.markProcessed(undefined, brl('90.00'), at(1));
  const rejected = create(WagerTransactionKind.Rollback);
  rejected.markPendingReference(at(0));
  rejected.reject(FailureCode.ReferenceNotFound, undefined, at(2));
  const failed = create(WagerTransactionKind.Win);
  failed.fail(FailureCode.InfrastructureFailure, at(3));
  others.push(pending, processed, rejected, failed);

  await db.runner.run(async () => {
    for (const transaction of [...waiting.values(), ...others]) {
      await repository.insert(transaction);
    }
    await appendMovement(db.runner.transactionalEntityManager(), {
      id: processed.id,
      walletId: processed.walletId,
      kind: processed.kind,
      amount: processed.money.toJSON().amount,
      currency: processed.money.currency,
      referenceTransactionId: null,
    });
  });
});

afterAll(async () => {
  await db?.drop();
});

function idOf(name: string): string {
  const transaction = waiting.get(name);
  if (transaction === undefined) {
    throw new Error(`no fixture named ${name}`);
  }
  return transaction.id;
}

/** The two tied rows in the order the query must break the tie: by id. */
function tie(): string[] {
  return [idOf('tieA'), idOf('tieB')].sort();
}

async function dueIds(now: Date, limit = 100): Promise<string[]> {
  return (await repository.findDuePendingReferences(now, limit)).map(({ id }) => id);
}

describe('findDuePendingReferences', () => {
  it('builds the expected schedule from the domain', () => {
    expect(waiting.get('first')?.nextAttemptAt).toEqual(at(1_000));
    expect(waiting.get('tieA')?.nextAttemptAt).toEqual(at(1_010));
    expect(waiting.get('late')?.nextAttemptAt).toEqual(at(1_030));
    expect(waiting.get('retried')?.nextAttemptAt).toEqual(at(2_500));
    expect(waiting.get('notYet')?.nextAttemptAt).toEqual(at(6_000));
  });

  it('returns the due rows oldest first, breaking ties by id', async () => {
    expect(await dueIds(at(3_000))).toEqual([
      idOf('first'),
      ...tie(),
      idOf('late'),
      idOf('retried'),
    ]);
  });

  it('includes a row due exactly at now and leaves out the ones due after it', async () => {
    expect(await dueIds(at(1_030))).toEqual([idOf('first'), ...tie(), idOf('late')]);
    expect(await dueIds(at(1_029))).toEqual([idOf('first'), ...tie()]);
    expect(await dueIds(at(1_009))).toEqual([idOf('first')]);
    expect(await dueIds(at(999))).toEqual([]);
  });

  it('returns at most limit rows, from the oldest', async () => {
    expect(await dueIds(at(3_000), 1)).toEqual([idOf('first')]);
    expect(await dueIds(at(3_000), 2)).toEqual([idOf('first'), ...tie().slice(0, 1)]);
    expect(await dueIds(at(3_000), 4)).toEqual([idOf('first'), ...tie(), idOf('late')]);
  });

  it('only ever returns PENDING_REFERENCE rows', async () => {
    const due = await repository.findDuePendingReferences(at(365 * 24 * 3_600_000), 100);

    expect(due.map(({ id }) => id).sort()).toEqual(
      [...waiting.values()].map(({ id }) => id).sort(),
    );
    expect(due.every(({ status }) => status === WagerTransactionStatus.PendingReference)).toBe(
      true,
    );
    for (const other of others) {
      expect(due.map(({ id }) => id)).not.toContain(other.id);
    }
  });

  it('rehydrates each row with all of its fields', async () => {
    const retried = waiting.get('retried');
    const [read] = (await repository.findDuePendingReferences(at(3_000), 100)).filter(
      ({ id }) => id === retried?.id,
    );

    expect(read?.attempts).toBe(1);
    expect(read?.nextAttemptAt).toEqual(at(2_500));
    expect(read?.referenceExternalTransactionId).toBe(retried?.referenceExternalTransactionId);
    expect(read?.money.toJSON()).toEqual({ amount: '10.00', currency: 'BRL' });
    expect(read?.createdAt).toEqual(at(0));
    expect(read?.isReferenceRetryDue(at(3_000))).toBe(true);
  });

  it('reads the same rows inside a transaction', async () => {
    const inside = await db.runner.run(async () =>
      (await repository.findDuePendingReferences(at(3_000), 100)).map(({ id }) => id),
    );

    expect(inside).toEqual(await dueIds(at(3_000)));
  });

  // 2^53 is an integer, but not a safe one: the next integers round to it.
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    'rejects the limit %p with RangeError',
    async (limit) => {
      await expect(repository.findDuePendingReferences(at(3_000), limit)).rejects.toThrow(
        RangeError,
      );
    },
  );
});
