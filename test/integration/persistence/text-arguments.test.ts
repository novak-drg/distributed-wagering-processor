import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { InboxMessage } from '../../../src/messaging/domain/inbox-message.ts';
import { MikroOrmInboxRepository } from '../../../src/messaging/infrastructure/persistence/mikro-orm-inbox.repository.ts';
import { Money } from '../../../src/shared/money.ts';
import { WagerTransaction } from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import { MikroOrmWagerTransactionRepository } from '../../../src/wagering/infrastructure/persistence/mikro-orm-wager-transaction.repository.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId, openWallet, payloadHash } from '../support/fixtures.ts';

// The lookups take text from outside (a header, a message attribute). An object or an array in
// its place would reach the ORM as a query operator ({ $ne: null } matches every row, an array
// becomes IN), so each lookup refuses anything that is not a string with TypeError. A victim row
// that such an operator would match is stored first, and must never come back.

const CONSUMER = 'wager-transactions-consumer';

let db: TestDatabase;
let transactions: MikroOrmWagerTransactionRepository;
let inbox: MikroOrmInboxRepository;
let victim: WagerTransaction;
let victimMessage: InboxMessage;

beforeAll(async () => {
  db = await createTestDatabase();
  transactions = new MikroOrmWagerTransactionRepository(db.runner);
  inbox = new MikroOrmInboxRepository(db.runner);
  const { wallet } = await openWallet(db, { balance: '100.00' });
  const externalTransactionId = `victim-${newId()}`;
  victim = WagerTransaction.create({
    id: newId(),
    providerId: 'provider-a',
    externalTransactionId,
    idempotencyKey: `provider-a:${externalTransactionId}`,
    payloadHash: payloadHash(),
    walletId: wallet.id,
    playerId: wallet.playerId,
    roundId: 'round-1',
    gameId: 'game-1',
    kind: WagerTransactionKind.Bet,
    money: Money.from({ amount: '10.00', currency: 'BRL' }),
    createdAt: new Date(),
  });
  victimMessage = InboxMessage.receive({
    consumerName: CONSUMER,
    messageId: `victim-${newId()}`,
    payloadHash: payloadHash(),
    receivedAt: new Date(),
  });
  await db.runner.run(async () => {
    await transactions.insert(victim);
    await inbox.insertIfAbsent(victimMessage);
  });
});

afterAll(async () => {
  await db?.drop();
});

/** Values that are not text; the array one is built around the victim's real key. */
const NOT_TEXT: ReadonlyArray<readonly [label: string, build: (key: string) => unknown]> = [
  ['{ $ne: null }', () => ({ $ne: null })],
  ["{ $gt: '' }", () => ({ $gt: '' })],
  ["{ $like: '%' }", () => ({ $like: '%' })],
  ['an array with the right key', (key) => [key]],
  ['null', () => null],
  ['undefined', () => undefined],
  ['a number', () => 42],
  ['a boolean', () => true],
];

/**
 * What `lookup` settles with, outside a run and inside one. A lookup that resolves comes back as
 * `{ resolved }`, so it can never pass for an error.
 */
async function outcomes(lookup: () => Promise<unknown>): Promise<unknown[]> {
  const settle = () =>
    lookup().then(
      (found) => ({ resolved: found }),
      (error: unknown) => error,
    );
  return [await settle(), await db.runner.run(settle)];
}

function expectTypeErrors(errors: unknown[], argument: string): void {
  for (const error of errors) {
    expect(error).toBeInstanceOf(TypeError);
    expect((error as TypeError).message).toBe(`${argument} must be a string`);
  }
}

describe('findByIdempotencyKey with a value that is not text', () => {
  it.each(NOT_TEXT)('refuses %s', async (_label, build) => {
    const value = build(victim.idempotencyKey) as string;

    expectTypeErrors(
      await outcomes(() => transactions.findByIdempotencyKey(value)),
      'idempotencyKey',
    );
  });
});

describe('findByProviderAndExternalId with a value that is not text', () => {
  it.each(NOT_TEXT)('refuses %s as either argument', async (_label, build) => {
    const provider = build(victim.providerId) as string;
    const external = build(victim.externalTransactionId) as string;

    expectTypeErrors(
      await outcomes(() =>
        transactions.findByProviderAndExternalId(provider, victim.externalTransactionId),
      ),
      'providerId',
    );
    expectTypeErrors(
      await outcomes(() => transactions.findByProviderAndExternalId(victim.providerId, external)),
      'externalTransactionId',
    );
  });
});

describe('InboxRepository.find with a value that is not text', () => {
  it.each(NOT_TEXT)('refuses %s as either argument', async (_label, build) => {
    const consumer = build(CONSUMER) as string;
    const messageId = build(victimMessage.messageId) as string;

    expectTypeErrors(
      await outcomes(() => inbox.find(consumer, victimMessage.messageId)),
      'consumerName',
    );
    expectTypeErrors(await outcomes(() => inbox.find(CONSUMER, messageId)), 'messageId');
  });
});

describe('the victim rows', () => {
  it('are still stored and found by their real keys', async () => {
    expect((await transactions.findByIdempotencyKey(victim.idempotencyKey))?.id).toBe(victim.id);
    expect(
      (
        await transactions.findByProviderAndExternalId(
          victim.providerId,
          victim.externalTransactionId,
        )
      )?.id,
    ).toBe(victim.id);
    expect((await inbox.find(CONSUMER, victimMessage.messageId))?.payloadHash).toBe(
      victimMessage.payloadHash,
    );
  });
});
