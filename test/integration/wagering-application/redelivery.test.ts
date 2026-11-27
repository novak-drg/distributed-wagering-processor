import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { ApplyContext } from '../../../src/wagering/application/apply-wager-transaction.contract.ts';
import type { WalletRepository } from '../../../src/wallet/domain/wallet-repository.ts';
import { MikroOrmWalletRepository } from '../../../src/wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId, openWallet } from '../support/fixtures.ts';
import {
  bound,
  CONSUMER,
  command,
  createHarness,
  expectEveryWalletIntact,
  expectWalletIntact,
  gate,
  inboxRow,
  ledgerOf,
  transactionsOf,
} from './support.ts';

// Copies of one message delivered together, after an earlier delivery of it left its inbox row
// unprocessed (the wallet did not exist yet). Every copy finds the row unprocessed and goes on to
// evaluate; a gate holds each one right before the wallet lock until all have passed the inbox
// check, so they all queue on the lock. Only the first may apply; the others, under the lock, find
// the row processed by it and answer as duplicates, never as a failure to retry.

const COPIES = 5;
const ROUNDS = 5;
const TIMEOUT_MS = 30_000;

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db?.drop();
});

describe('copies of a message evaluated again, delivered together', () => {
  it(
    `apply once and answer the other ${COPIES - 1} as duplicates, with no transient failure`,
    async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const wallet = { id: newId(), playerId: `player-${newId()}` };
        const messageId = `msg-${newId()}`;
        const cmd = command(wallet);
        const context: ApplyContext = {
          correlationId: `correlation-${messageId}`,
          inbox: { consumerName: CONSUMER, messageId },
        };
        // The first delivery: no wallet, so nothing is recorded and the row stays unprocessed.
        expect((await createHarness(db).useCase.execute(cmd, context)).type).toBe(
          'WALLET_NOT_FOUND',
        );
        expect((await inboxRow(db, messageId))?.processedAt).toBeNull();
        await openWallet(db, { id: wallet.id, playerId: wallet.playerId, balance: '100.00' });

        const allPastTheInbox = gate(COPIES);
        const copies = Array.from({ length: COPIES }, () => {
          const real = new MikroOrmWalletRepository(db.runner);
          const wallets: WalletRepository = {
            ...bound(real),
            lockById: async (id) => {
              await allPastTheInbox();
              return real.lockById(id);
            },
          };
          return createHarness(db, { wallets }).useCase.execute(cmd, context);
        });
        const settled = await Promise.allSettled(copies);

        const outcomes = settled.map((result) =>
          result.status === 'fulfilled'
            ? result.value.type === 'RESULT'
              ? `RESULT:${result.value.idempotentReplay}`
              : result.value.type
            : `THROWN:${(result.reason as Error).name}`,
        );
        expect(outcomes.sort()).toEqual([
          ...Array(COPIES - 1).fill('DUPLICATE_DELIVERY'),
          'RESULT:false',
        ]);
        const transactions = await transactionsOf(db, wallet.id);
        expect(transactions.map((tx) => [tx.idempotencyKey, tx.status])).toEqual([
          [cmd.idempotencyKey, 'PROCESSED'],
        ]);
        const debits = (await ledgerOf(db, wallet.id)).filter(
          (entry) => entry.transactionId === transactions[0]?.id,
        );
        expect(debits).toHaveLength(1);
        expect((await inboxRow(db, messageId))?.processedAt).not.toBeNull();
        await expectWalletIntact(db, wallet.id);
      }
    },
    TIMEOUT_MS,
  );

  it('keeps balance equal to the sum of the ledger on every wallet of the file', async () => {
    expect(await expectEveryWalletIntact(db)).toBe(ROUNDS);
  });
});
