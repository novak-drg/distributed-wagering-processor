import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { ApplyContext } from '../../../src/wagering/application/apply-wager-transaction.contract.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId } from '../support/fixtures.ts';
import {
  CONSUMER,
  command,
  createHarness,
  expectEveryWalletIntact,
  inboxRow,
  newKey,
  newWallet,
  tablesSnapshot,
  transactionsOf,
} from './support.ts';

// Sections 6.3 and 9: the same Idempotency-Key with another payload is a conflict. A queue message
// reuses a stored key with another payload, for a wallet that does not exist: it is answered
// IDEMPOTENCY_CONFLICT and its inbox row stays unprocessed. Delivered again, the copy is evaluated
// again and skips the key read before the wallet lock, so only the read under the lock still finds
// the stored key; without that read the same delivery would end as WALLET_NOT_FOUND.

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db?.drop();
});

describe('a queue message that reuses a stored key with another payload, for a missing wallet', () => {
  it('is IDEMPOTENCY_CONFLICT when delivered again too, and records nothing', async () => {
    const wallet = await newWallet(db, '100.00');
    const key = newKey('reused');
    const stored = await createHarness(db).useCase.execute(
      command(wallet, { idempotencyKey: key }),
      { correlationId: `correlation-${newId()}` },
    );
    expect(stored.type).toBe('RESULT');

    // Another external id and a wallet that was never opened, under the same key.
    const missing = { id: newId(), playerId: `player-${newId()}` };
    const conflicting = command(missing, { idempotencyKey: key });
    const messageId = `msg-${newId()}`;
    const context: ApplyContext = {
      correlationId: `correlation-${messageId}`,
      inbox: { consumerName: CONSUMER, messageId },
    };

    expect(await createHarness(db).useCase.execute(conflicting, context)).toEqual({
      type: 'IDEMPOTENCY_CONFLICT',
    });
    // Left unprocessed, so the next delivery finds the row and evaluates the message again.
    expect((await inboxRow(db, messageId))?.processedAt).toBeNull();
    const afterFirst = await tablesSnapshot(db);

    expect(await createHarness(db).useCase.execute(conflicting, context)).toEqual({
      type: 'IDEMPOTENCY_CONFLICT',
    });
    expect((await inboxRow(db, messageId))?.processedAt).toBeNull();
    expect(await tablesSnapshot(db)).toEqual(afterFirst);
    expect((await transactionsOf(db, wallet.id)).map((tx) => tx.idempotencyKey)).toEqual([key]);
    expect(await transactionsOf(db, missing.id)).toEqual([]);
    expect(await expectEveryWalletIntact(db)).toBe(1);
  });
});
