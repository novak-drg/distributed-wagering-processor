import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import type { InboxRepository } from '../../../src/messaging/domain/inbox-repository.ts';
import { OutboxMessage } from '../../../src/messaging/domain/outbox-message.ts';
import { MikroOrmInboxRepository } from '../../../src/messaging/infrastructure/persistence/mikro-orm-inbox.repository.ts';
import { MikroOrmOutboxRepository } from '../../../src/messaging/infrastructure/persistence/mikro-orm-outbox.repository.ts';
import { PersistenceError } from '../../../src/shared/errors.ts';
import type {
  ApplyContext,
  ApplyWagerTransactionOutcome,
  SubmitWagerTransactionCommand,
} from '../../../src/wagering/application/apply-wager-transaction.contract.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import { WagerTransactionStatus } from '../../../src/wagering/domain/wager-transaction-status.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId, openWallet } from '../support/fixtures.ts';
import { markSensitiveAmount } from '../support/log-hygiene.ts';
import {
  backendPid,
  bound,
  brl,
  CONSUMER,
  command,
  createHarness,
  createObserver,
  eventsOf,
  expectEveryWalletIntact,
  expectWalletIntact,
  FixedClock,
  inboxRow,
  ledgerOf,
  newKey,
  newWallet,
  tablesSnapshot,
  transactionsOf,
  type WalletRef,
  waitForLockWaiters,
  walletState,
} from './support.ts';

// Balances and amounts these tests expect: no log line may hold them.
markSensitiveAmount('75.00');

// Section 11: inbox, transaction, balance, ledger entry and outbox are one SQL transaction. And the
// queue entry of section 10: the inbox row comes first and stops a redelivery.

const T0 = new Date('2026-11-27T15:00:00.000Z');
const SIMULTANEOUS = 5;
const TIMEOUT_MS = 30_000;

let db: TestDatabase;
let observer: MikroORM;

beforeAll(async () => {
  db = await createTestDatabase();
  observer = await createObserver(db);
});

afterAll(async () => {
  await observer?.close(true);
  await db?.drop();
});

function queueContext(messageId: string): ApplyContext {
  return {
    correlationId: `correlation-${messageId}`,
    causationId: messageId,
    inbox: { consumerName: CONSUMER, messageId },
  };
}

function typeOf(outcome: ApplyWagerTransactionOutcome): string {
  return outcome.type === 'RESULT'
    ? `RESULT:${outcome.transaction.status}:${outcome.idempotentReplay}`
    : outcome.type;
}

/** Stores an outbox row with a known id, so an event reusing that id fails on the primary key. */
async function occupyOutboxId(): Promise<string> {
  const id = newId();
  const outbox = new MikroOrmOutboxRepository(db.runner);
  await db.runner.run(() =>
    outbox.insertAll([
      OutboxMessage.rehydrate({
        id,
        aggregateId: newId(),
        eventType: 'OccupiedId',
        payload: {},
        occurredAt: T0,
        attempts: 0,
      }),
    ]),
  );
  return id;
}

describe('atomicity: a database failure after the writes leaves nothing', () => {
  const cases: [
    string,
    (wallet: WalletRef) => SubmitWagerTransactionCommand,
    string,
    /** Ids the use case asks for before the first event id. */
    number,
  ][] = [
    ['a processed bet', (wallet) => command(wallet), 'RESULT:PROCESSED:false', 2],
    [
      'a rejected bet',
      (wallet) => command(wallet, { money: brl('500.00') }),
      'RESULT:REJECTED:false',
      2,
    ],
    [
      'a pending refund',
      (wallet) =>
        command(wallet, {
          kind: WagerTransactionKind.Refund,
          referenceExternalTransactionId: `ext-${newId()}`,
        }),
      'RESULT:PENDING_REFERENCE:false',
      1,
    ],
  ];

  it.each(cases)(
    '%s whose first event reuses an outbox id, then a redelivery applies once',
    async (_label, build, applied, idsBeforeEvent) => {
      const wallet = await newWallet(db, '100.00');
      const cmd = build(wallet);
      const messageId = `msg-${newId()}`;
      const occupied = await occupyOutboxId();
      const harness = createHarness(db, { clock: new FixedClock(T0) });
      harness.ids.enqueue(...Array.from({ length: idsBeforeEvent }, () => newId()), occupied);
      const before = await tablesSnapshot(db);

      const error = await harness.useCase
        .execute(cmd, queueContext(messageId))
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(PersistenceError);
      expect(error).toMatchObject({ code: '23505', constraint: 'outbox_messages_pkey' });
      // Inbox, transaction, wallet, ledger and outbox all as they were.
      expect(await tablesSnapshot(db)).toEqual(before);
      expect(await inboxRow(db, messageId)).toBeUndefined();
      // An error, not an outcome: its failure line only.
      expect(harness.logger.lines.map(({ level, message }) => [level, message])).toEqual([
        ['warn', 'wager transaction failed'],
      ]);

      const redelivery = await harness.useCase.execute(cmd, queueContext(messageId));

      expect(typeOf(redelivery)).toBe(applied);
      expect(await transactionsOf(db, wallet.id)).toHaveLength(1);
      expect((await inboxRow(db, messageId))?.processedAt).toBe(T0.toISOString());
      await expectWalletIntact(db, wallet.id);
    },
  );
});

describe('inbox', () => {
  it('the first delivery applies and records the message as processed, with the payload hash', async () => {
    const wallet = await newWallet(db, '100.00');
    const messageId = `msg-${newId()}`;
    const harness = createHarness(db, { clock: new FixedClock(T0) });

    const outcome = await harness.useCase.execute(command(wallet), queueContext(messageId));

    expect(typeOf(outcome)).toBe('RESULT:PROCESSED:false');
    const tx = outcome.type === 'RESULT' ? outcome.transaction : undefined;
    expect(await inboxRow(db, messageId)).toEqual({
      payloadHash: tx?.payloadHash ?? '',
      processedAt: T0.toISOString(),
    });
    const events = await eventsOf(db, tx?.id ?? '');
    expect(events.map((event) => [event.payload.correlationId, event.payload.causationId])).toEqual(
      [
        [`correlation-${messageId}`, messageId],
        [`correlation-${messageId}`, messageId],
      ],
    );
    expect(await walletState(db, wallet.id)).toEqual({ balance: '75.00', version: 2 });
  });

  it('a second delivery of the same message is DUPLICATE_DELIVERY and changes no table', async () => {
    const wallet = await newWallet(db, '100.00');
    const messageId = `msg-${newId()}`;
    const cmd = command(wallet);
    const harness = createHarness(db);
    await harness.useCase.execute(cmd, queueContext(messageId));
    const before = await tablesSnapshot(db);

    const outcome = await harness.useCase.execute(cmd, queueContext(messageId));

    expect(outcome).toEqual({ type: 'DUPLICATE_DELIVERY' });
    expect(await tablesSnapshot(db)).toEqual(before);
    expect(harness.metrics.snapshot().counters.duplicate_deliveries_total).toBe(1);
  });

  it('a new message replaying a key already applied marks its inbox row processed', async () => {
    const wallet = await newWallet(db, '100.00');
    const cmd = command(wallet);
    const harness = createHarness(db, { clock: new FixedClock(T0) });
    const first = await harness.useCase.execute(cmd, { correlationId: 'over-http' });
    const messageId = `msg-${newId()}`;

    const replay = await harness.useCase.execute(cmd, queueContext(messageId));

    expect(typeOf(replay)).toBe('RESULT:PROCESSED:true');
    expect(replay.type === 'RESULT' && first.type === 'RESULT').toBe(true);
    if (replay.type === 'RESULT' && first.type === 'RESULT') {
      expect(replay.transaction.id).toBe(first.transaction.id);
    }
    expect((await inboxRow(db, messageId))?.processedAt).toBe(T0.toISOString());
    expect(await ledgerOf(db, wallet.id)).toHaveLength(2);
  });

  it.each([
    [
      'IDEMPOTENCY_CONFLICT',
      (cmd: SubmitWagerTransactionCommand) => ({ ...cmd, money: brl('1.00') }),
    ],
    [
      'EXTERNAL_TRANSACTION_CONFLICT',
      (cmd: SubmitWagerTransactionCommand) => ({ ...cmd, idempotencyKey: newKey('other') }),
    ],
  ])(
    '%s through the queue leaves its inbox row unprocessed and writes nothing else, on every delivery',
    async (type, change) => {
      const wallet = await newWallet(db, '100.00');
      const cmd = command(wallet);
      const harness = createHarness(db, { clock: new FixedClock(T0) });
      await harness.useCase.execute(cmd, { correlationId: 'over-http' });
      const messageId = `msg-${newId()}`;
      const changed = change(cmd);
      const before = await tablesSnapshot(db);

      const outcome = await harness.useCase.execute(changed, queueContext(messageId));

      expect(outcome).toEqual({ type } as ApplyWagerTransactionOutcome);
      expect(await inboxRow(db, messageId)).toEqual({
        payloadHash: expect.any(String),
        processedAt: null,
      });
      const after = await tablesSnapshot(db);
      expect({ ...after, inbox_messages: undefined }).toEqual({
        ...before,
        inbox_messages: undefined,
      });
      expect(after.inbox_messages?.count).toBe((before.inbox_messages?.count ?? 0) + 1);

      // A redelivery is evaluated again, not taken for a duplicate, and changes nothing.
      const redelivery = await harness.useCase.execute(changed, queueContext(messageId));

      expect(redelivery).toEqual({ type } as ApplyWagerTransactionOutcome);
      expect(await tablesSnapshot(db)).toEqual(after);
      expect(harness.metrics.snapshot().counters).not.toContainKey('duplicate_deliveries_total');
    },
  );

  it('WALLET_NOT_FOUND through the queue leaves its inbox row unprocessed; a redelivery evaluates again', async () => {
    const messageId = `msg-${newId()}`;
    const missing = { id: newId(), playerId: `player-${newId()}` };
    const cmd = command(missing);
    const harness = createHarness(db, { clock: new FixedClock(T0) });

    const outcome = await harness.useCase.execute(cmd, queueContext(messageId));

    expect(outcome).toEqual({ type: 'WALLET_NOT_FOUND' });
    expect((await inboxRow(db, messageId))?.processedAt).toBeNull();
    expect(await transactionsOf(db, missing.id)).toEqual([]);

    // Proof that the redelivery decides again instead of replaying a stored outcome: once the
    // wallet exists, the same message applies and only then is its inbox row processed.
    await openWallet(db, { id: missing.id, playerId: missing.playerId, balance: '100.00' });
    const redelivery = await harness.useCase.execute(cmd, queueContext(messageId));

    expect(typeOf(redelivery)).toBe('RESULT:PROCESSED:false');
    expect((await inboxRow(db, messageId))?.processedAt).toBe(T0.toISOString());
    expect(await transactionsOf(db, missing.id)).toHaveLength(1);
    await expectWalletIntact(db, missing.id);
  });

  it.each([
    ['processed', (wallet: WalletRef) => command(wallet)],
    [
      'unprocessed (its first delivery found no wallet)',
      (_wallet: WalletRef) => command({ id: newId(), playerId: `player-${newId()}` }),
    ],
  ])(
    'the same messageId with another payload is MESSAGE_ID_CONFLICT when the stored row is %s',
    async (_label, first) => {
      const wallet = await newWallet(db, '100.00');
      const messageId = `msg-${newId()}`;
      const harness = createHarness(db, { clock: new FixedClock(T0) });
      await harness.useCase.execute(first(wallet), queueContext(messageId));
      const stored = await inboxRow(db, messageId);
      const before = await tablesSnapshot(db);

      const outcome = await harness.useCase.execute(
        command(wallet, { money: brl('1.00') }),
        queueContext(messageId),
      );

      expect(outcome).toEqual({ type: 'MESSAGE_ID_CONFLICT' });
      expect(await tablesSnapshot(db)).toEqual(before);
      expect(await inboxRow(db, messageId)).toEqual(stored);
      expect(harness.logger.lines.at(-1)?.fields).toMatchObject({
        outcome: 'MESSAGE_ID_CONFLICT',
        messageId,
      });
    },
  );

  it('the same messageId and business fields under another key is the same message', async () => {
    const wallet = await newWallet(db, '100.00');
    const messageId = `msg-${newId()}`;
    const cmd = command(wallet);
    const harness = createHarness(db);
    await harness.useCase.execute(cmd, queueContext(messageId));
    const before = await tablesSnapshot(db);

    const outcome = await harness.useCase.execute(
      { ...cmd, idempotencyKey: newKey('other') },
      queueContext(messageId),
    );

    expect(outcome).toEqual({ type: 'DUPLICATE_DELIVERY' });
    expect(await tablesSnapshot(db)).toEqual(before);
  });

  it(
    `${SIMULTANEOUS} simultaneous deliveries of one message apply it once`,
    async () => {
      const wallet = await newWallet(db, '100.00');
      const messageId = `msg-${newId()}`;
      const cmd = command(wallet);
      const real = new MikroOrmInboxRepository(db.runner);
      const waitersSeen: number[] = [];
      // The delivery that inserted the row keeps its transaction open until the others are seen
      // waiting on that row, so they provably ran at the same time.
      const inbox: InboxRepository = {
        ...bound(real),
        insertIfAbsent: async (message) => {
          const inserted = await real.insertIfAbsent(message);
          if (inserted && waitersSeen.length === 0) {
            waitersSeen.push(
              await waitForLockWaiters(observer, SIMULTANEOUS - 1, await backendPid(db)),
            );
          }
          return inserted;
        },
      };
      // Every delivery runs at once: the one holding the inbox row and the others blocked on it.
      const harness = createHarness(db, { inbox, walletSlots: SIMULTANEOUS });

      const outcomes = await Promise.all(
        Array.from({ length: SIMULTANEOUS }, () =>
          harness.useCase.execute(cmd, queueContext(messageId)),
        ),
      );

      expect(waitersSeen[0]).toBeGreaterThanOrEqual(SIMULTANEOUS - 1);
      expect(outcomes.map(typeOf).sort()).toEqual([
        ...Array(SIMULTANEOUS - 1).fill('DUPLICATE_DELIVERY'),
        `RESULT:${WagerTransactionStatus.Processed}:false`,
      ]);
      expect(await transactionsOf(db, wallet.id)).toHaveLength(1);
      expect(
        (await ledgerOf(db, wallet.id)).filter((entry) => entry.direction === 'DEBIT'),
      ).toHaveLength(1);
      await expectWalletIntact(db, wallet.id);
    },
    TIMEOUT_MS,
  );
});

describe('every wallet this file touched', () => {
  it('keeps balance equal to the sum of its ledger, with no gap in the chain', async () => {
    expect(await expectEveryWalletIntact(db)).toBeGreaterThan(0);
  });
});
