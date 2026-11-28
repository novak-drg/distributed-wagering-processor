import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { InvalidCommandError } from '../../../src/shared/errors.ts';
import { Money } from '../../../src/shared/money.ts';
import type {
  ApplyWagerTransactionOutcome,
  SubmitWagerTransactionCommand,
} from '../../../src/wagering/application/apply-wager-transaction.contract.ts';
import { FailureCode } from '../../../src/wagering/domain/failure-code.ts';
import type { WagerTransaction } from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import { WagerTransactionStatus } from '../../../src/wagering/domain/wager-transaction-status.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId } from '../support/fixtures.ts';
import { markSensitiveAmount } from '../support/log-hygiene.ts';
import {
  brl,
  command,
  createHarness,
  eventsOf,
  expectEveryWalletIntact,
  expectWalletIntact,
  FixedClock,
  type Harness,
  ledgerOf,
  newKey,
  newWallet,
  ROUND,
  storedTransaction,
  tablesSnapshot,
  type WalletRef,
  walletState,
} from './support.ts';

// Balances and amounts these tests expect: no log line may hold them.
markSensitiveAmount(
  '5.00',
  '15.00',
  '75.00',
  '110.00',
  '130.00',
  '135.00',
  '150.00',
  '975.00',
  '99999999999999999.99',
);

// Section 7 through the use case, one rule at a time, with what the database holds afterwards.

const T0 = new Date('2026-11-27T12:00:00.000Z');
const CORRELATION_ID = 'correlation-rules';

let db: TestDatabase;
let harness: Harness;

beforeAll(async () => {
  db = await createTestDatabase();
});

beforeEach(() => {
  harness = createHarness(db, { clock: new FixedClock(T0) });
});

afterAll(async () => {
  await db?.drop();
});

function execute(cmd: SubmitWagerTransactionCommand): Promise<ApplyWagerTransactionOutcome> {
  return harness.useCase.execute(cmd, { correlationId: CORRELATION_ID });
}

/** Executes and returns the new (not replayed) transaction of the RESULT. */
async function apply(cmd: SubmitWagerTransactionCommand): Promise<WagerTransaction> {
  const outcome = await execute(cmd);
  if (outcome.type !== 'RESULT') {
    throw new Error(`expected a RESULT, got ${outcome.type}`);
  }
  expect(outcome.idempotentReplay).toBe(false);
  return outcome.transaction;
}

async function eventTypesOf(transactionId: string): Promise<string[]> {
  return (await eventsOf(db, transactionId)).map((event) => event.eventType);
}

function usd(amount: string): Money {
  return Money.from({ amount, currency: 'USD' });
}

describe('BET', () => {
  it('debits the wallet and answers the balance after the movement', async () => {
    const wallet = await newWallet(db, '1000.00');

    const tx = await apply(command(wallet));

    expect(tx.status).toBe(WagerTransactionStatus.Processed);
    expect(tx.observedBalance?.toJSON()).toEqual({ amount: '975.00', currency: 'BRL' });
    expect(await storedTransaction(db, tx.id)).toMatchObject({
      kind: 'BET',
      status: 'PROCESSED',
      amount: '25.00',
      observedBalance: '975.00',
      observedCurrency: 'BRL',
      failureCode: null,
      referenceTransactionId: null,
      createdAt: T0.toISOString(),
      processedAt: T0.toISOString(),
    });
    expect(await walletState(db, wallet.id)).toEqual({ balance: '975.00', version: 2 });
    expect((await ledgerOf(db, wallet.id)).at(-1)).toEqual({
      transactionId: tx.id,
      direction: 'DEBIT',
      amount: '25.00',
      balanceBefore: '1000.00',
      balanceAfter: '975.00',
      walletVersion: 2,
    });

    const events = await eventsOf(db, tx.id);
    expect(events.map((event) => [event.eventType, event.aggregateId])).toEqual([
      ['WagerTransactionProcessed', tx.id],
      ['WalletBalanceChanged', wallet.id],
    ]);
    for (const event of events) {
      expect(event.id).toBe(event.payload.eventId);
      expect(event.payload.correlationId).toBe(CORRELATION_ID);
      expect('causationId' in event.payload).toBe(false);
      expect(event.payload.occurredAt).toBe(T0.toISOString());
      expect(event.occurredAt).toBe(T0.toISOString());
    }
    expect(events[0]?.payload.data).toMatchObject({
      transactionId: tx.id,
      walletId: wallet.id,
      kind: 'BET',
      money: { amount: '25.00', currency: 'BRL' },
      balance: { amount: '975.00', currency: 'BRL' },
      processedAt: T0.toISOString(),
    });
    expect(events[1]?.payload.data).toEqual({
      walletId: wallet.id,
      transactionId: tx.id,
      direction: 'DEBIT',
      money: { amount: '25.00', currency: 'BRL' },
      balanceBefore: { amount: '1000.00', currency: 'BRL' },
      balanceAfter: { amount: '975.00', currency: 'BRL' },
      walletVersion: 2,
    });
    await expectWalletIntact(db, wallet.id);
  });

  it('rejects a bet above the balance with INSUFFICIENT_FUNDS and the balance it saw', async () => {
    const wallet = await newWallet(db, '10.00');

    const tx = await apply(command(wallet));

    expect(await storedTransaction(db, tx.id)).toMatchObject({
      status: 'REJECTED',
      failureCode: 'INSUFFICIENT_FUNDS',
      observedBalance: '10.00',
      observedCurrency: 'BRL',
      processedAt: T0.toISOString(),
    });
    expect(await walletState(db, wallet.id)).toEqual({ balance: '10.00', version: 1 });
    expect(await ledgerOf(db, wallet.id)).toHaveLength(1);
    const events = await eventsOf(db, tx.id);
    expect(events.map((event) => event.eventType)).toEqual(['WagerTransactionRejected']);
    expect(events[0]?.payload.data).toMatchObject({
      failureCode: 'INSUFFICIENT_FUNDS',
      balance: { amount: '10.00', currency: 'BRL' },
      rejectedAt: T0.toISOString(),
    });
    await expectWalletIntact(db, wallet.id);
  });

  it('debits an empty-opened wallet only after a credit, from version 2', async () => {
    const wallet = await newWallet(db, '0.00');
    const rejected = await apply(command(wallet));
    expect(rejected.failureCode).toBe(FailureCode.InsufficientFunds);
    expect(rejected.observedBalance?.toJSON().amount).toBe('0.00');

    await apply(command(wallet, { kind: WagerTransactionKind.Win, money: brl('40.00') }));
    const bet = await apply(command(wallet));

    expect(bet.observedBalance?.toJSON().amount).toBe('15.00');
    expect((await ledgerOf(db, wallet.id)).map((entry) => entry.walletVersion)).toEqual([2, 3]);
    await expectWalletIntact(db, wallet.id);
  });
});

describe('WIN', () => {
  it('credits without a reference', async () => {
    const wallet = await newWallet(db, '100.00');

    const tx = await apply(
      command(wallet, { kind: WagerTransactionKind.Win, money: brl('50.00') }),
    );

    expect(await storedTransaction(db, tx.id)).toMatchObject({
      status: 'PROCESSED',
      observedBalance: '150.00',
      referenceExternalTransactionId: null,
      referenceTransactionId: null,
    });
    expect((await ledgerOf(db, wallet.id)).at(-1)).toMatchObject({
      direction: 'CREDIT',
      balanceAfter: '150.00',
    });
    expect(await eventTypesOf(tx.id)).toEqual([
      'WagerTransactionProcessed',
      'WalletBalanceChanged',
    ]);
    await expectWalletIntact(db, wallet.id);
  });

  it('credits with a reference to the processed bet and links it', async () => {
    const wallet = await newWallet(db, '100.00');
    const bet = await apply(command(wallet));

    const win = await apply(
      command(wallet, {
        kind: WagerTransactionKind.Win,
        money: brl('60.00'),
        referenceExternalTransactionId: bet.externalTransactionId,
      }),
    );

    expect(await storedTransaction(db, win.id)).toMatchObject({
      status: 'PROCESSED',
      observedBalance: '135.00',
      referenceTransactionId: bet.id,
    });
    const [processed] = await eventsOf(db, win.id);
    expect(processed?.payload.data.referenceTransactionId).toBe(bet.id);
    await expectWalletIntact(db, wallet.id);
  });
});

describe('LOSS', () => {
  it('records the result over its bet without moving the balance', async () => {
    const wallet = await newWallet(db, '100.00');
    const bet = await apply(command(wallet));
    const before = await walletState(db, wallet.id);
    const entriesBefore = await ledgerOf(db, wallet.id);

    const loss = await apply(
      command(wallet, {
        kind: WagerTransactionKind.Loss,
        referenceExternalTransactionId: bet.externalTransactionId,
      }),
    );

    expect(await storedTransaction(db, loss.id)).toMatchObject({
      status: 'PROCESSED',
      observedBalance: '75.00',
      referenceTransactionId: bet.id,
    });
    expect(await walletState(db, wallet.id)).toEqual(before);
    expect(await ledgerOf(db, wallet.id)).toEqual(entriesBefore);
    expect(await eventTypesOf(loss.id)).toEqual(['WagerTransactionProcessed']);
    await expectWalletIntact(db, wallet.id);
  });

  it('is processed without a reference too', async () => {
    const wallet = await newWallet(db, '100.00');

    const loss = await apply(command(wallet, { kind: WagerTransactionKind.Loss }));

    expect(loss.status).toBe(WagerTransactionStatus.Processed);
    expect(loss.observedBalance?.toJSON().amount).toBe('100.00');
    expect(await walletState(db, wallet.id)).toEqual({ balance: '100.00', version: 1 });
    expect(await eventTypesOf(loss.id)).toEqual(['WagerTransactionProcessed']);
  });
});

describe('REFUND', () => {
  it('credits back a processed bet and links it', async () => {
    const wallet = await newWallet(db, '100.00');
    const bet = await apply(command(wallet));

    const refund = await apply(
      command(wallet, {
        kind: WagerTransactionKind.Refund,
        referenceExternalTransactionId: bet.externalTransactionId,
      }),
    );

    expect(await storedTransaction(db, refund.id)).toMatchObject({
      status: 'PROCESSED',
      observedBalance: '100.00',
      referenceTransactionId: bet.id,
    });
    expect((await ledgerOf(db, wallet.id)).at(-1)).toMatchObject({
      transactionId: refund.id,
      direction: 'CREDIT',
      balanceBefore: '75.00',
      balanceAfter: '100.00',
      walletVersion: 3,
    });
    expect(await eventTypesOf(refund.id)).toEqual([
      'WagerTransactionProcessed',
      'WalletBalanceChanged',
    ]);
    await expectWalletIntact(db, wallet.id);
  });
});

describe('ROLLBACK', () => {
  async function rollbackOf(
    wallet: WalletRef,
    reference: WagerTransaction,
  ): Promise<WagerTransaction> {
    return apply(
      command(wallet, {
        kind: WagerTransactionKind.Rollback,
        money: reference.money,
        referenceExternalTransactionId: reference.externalTransactionId,
      }),
    );
  }

  it('of a BET credits it back', async () => {
    const wallet = await newWallet(db, '100.00');
    const bet = await apply(command(wallet));

    const rollback = await rollbackOf(wallet, bet);

    expect(rollback.status).toBe(WagerTransactionStatus.Processed);
    expect(rollback.referenceTransactionId).toBe(bet.id);
    expect((await ledgerOf(db, wallet.id)).at(-1)).toMatchObject({
      direction: 'CREDIT',
      balanceAfter: '100.00',
    });
    await expectWalletIntact(db, wallet.id);
  });

  it('of a WIN debits it', async () => {
    const wallet = await newWallet(db, '100.00');
    const win = await apply(
      command(wallet, { kind: WagerTransactionKind.Win, money: brl('30.00') }),
    );

    const rollback = await rollbackOf(wallet, win);

    expect(rollback.observedBalance?.toJSON().amount).toBe('100.00');
    expect((await ledgerOf(db, wallet.id)).at(-1)).toMatchObject({
      transactionId: rollback.id,
      direction: 'DEBIT',
      balanceBefore: '130.00',
      balanceAfter: '100.00',
    });
    expect(await eventTypesOf(rollback.id)).toEqual([
      'WagerTransactionProcessed',
      'WalletBalanceChanged',
    ]);
    await expectWalletIntact(db, wallet.id);
  });

  it('of a REFUND debits it', async () => {
    const wallet = await newWallet(db, '100.00');
    const bet = await apply(command(wallet));
    const refund = await apply(
      command(wallet, {
        kind: WagerTransactionKind.Refund,
        referenceExternalTransactionId: bet.externalTransactionId,
      }),
    );

    const rollback = await rollbackOf(wallet, refund);

    expect(rollback.referenceTransactionId).toBe(refund.id);
    expect((await ledgerOf(db, wallet.id)).at(-1)).toMatchObject({
      direction: 'DEBIT',
      balanceBefore: '100.00',
      balanceAfter: '75.00',
    });
    await expectWalletIntact(db, wallet.id);
  });

  it('that would take the balance below zero is rejected with REVERSAL_INSUFFICIENT_FUNDS', async () => {
    const wallet = await newWallet(db, '0.00');
    const win = await apply(
      command(wallet, { kind: WagerTransactionKind.Win, money: brl('50.00') }),
    );
    await apply(command(wallet, { money: brl('45.00') }));
    const before = await walletState(db, wallet.id);

    const rollback = await rollbackOf(wallet, win);

    expect(await storedTransaction(db, rollback.id)).toMatchObject({
      status: 'REJECTED',
      failureCode: 'REVERSAL_INSUFFICIENT_FUNDS',
      observedBalance: '5.00',
      referenceTransactionId: null,
    });
    expect(await walletState(db, wallet.id)).toEqual(before);
    expect(await eventTypesOf(rollback.id)).toEqual(['WagerTransactionRejected']);
    // A bet without balance on the same wallet keeps its own code (section 7, rule 9).
    const bet = await apply(command(wallet, { money: brl('6.00') }));
    expect(bet.failureCode).toBe(FailureCode.InsufficientFunds);
    await expectWalletIntact(db, wallet.id);
  });
});

describe('BALANCE_LIMIT_EXCEEDED', () => {
  const MAX = '99999999999999999.99';

  /** A wallet at the Money maximum after a BET of 25.00 and a WIN of 25.00 (no reference). */
  async function walletAtLimit(): Promise<{ wallet: WalletRef; bet: WagerTransaction }> {
    const wallet = await newWallet(db, MAX);
    const bet = await apply(command(wallet));
    const win = await apply(command(wallet, { kind: WagerTransactionKind.Win }));
    // A credit that lands exactly on the maximum is applied.
    expect(win.status).toBe(WagerTransactionStatus.Processed);
    expect(await walletState(db, wallet.id)).toEqual({ balance: MAX, version: 3 });
    return { wallet, bet };
  }

  it.each([
    ['a WIN', (_bet: WagerTransaction) => ({ kind: WagerTransactionKind.Win })],
    [
      'a REFUND of a BET',
      (bet: WagerTransaction) => ({
        kind: WagerTransactionKind.Refund,
        referenceExternalTransactionId: bet.externalTransactionId,
      }),
    ],
    [
      'a ROLLBACK of a BET',
      (bet: WagerTransaction) => ({
        kind: WagerTransactionKind.Rollback,
        referenceExternalTransactionId: bet.externalTransactionId,
      }),
    ],
  ] as const)(
    '%s past the maximum is rejected and recorded, moving nothing',
    async (_label, build) => {
      const { wallet, bet } = await walletAtLimit();
      const entriesBefore = await ledgerOf(db, wallet.id);

      const tx = await apply(command(wallet, build(bet)));

      expect(tx.status).toBe(WagerTransactionStatus.Rejected);
      expect(await storedTransaction(db, tx.id)).toMatchObject({
        status: 'REJECTED',
        failureCode: 'BALANCE_LIMIT_EXCEEDED',
        observedBalance: MAX,
        observedCurrency: 'BRL',
        referenceTransactionId: null,
        processedAt: T0.toISOString(),
      });
      expect(await walletState(db, wallet.id)).toEqual({ balance: MAX, version: 3 });
      expect(await ledgerOf(db, wallet.id)).toEqual(entriesBefore);
      const events = await eventsOf(db, tx.id);
      expect(events.map((event) => event.eventType)).toEqual(['WagerTransactionRejected']);
      expect(events[0]?.payload.data).toMatchObject({
        failureCode: 'BALANCE_LIMIT_EXCEEDED',
        balance: { amount: MAX, currency: 'BRL' },
      });
      await expectWalletIntact(db, wallet.id);
    },
  );

  it('is replayed with the same result', async () => {
    const { wallet } = await walletAtLimit();
    const win = command(wallet, { kind: WagerTransactionKind.Win, money: brl('0.01') });
    const first = await apply(win);

    const again = await execute(win);

    expect(again).toEqual({
      type: 'RESULT',
      transaction: expect.anything(),
      idempotentReplay: true,
    });
    if (again.type === 'RESULT') {
      expect(again.transaction.id).toBe(first.id);
      expect(again.transaction.failureCode).toBe(FailureCode.BalanceLimitExceeded);
    }
  });
});

describe('a reference that is not there yet', () => {
  const NEXT_ATTEMPT = new Date(T0.getTime() + 1_000).toISOString();

  it.each([WagerTransactionKind.Refund, WagerTransactionKind.Rollback])(
    'a %s before its BET waits as PENDING_REFERENCE',
    async (kind) => {
      const wallet = await newWallet(db, '100.00');
      const missing = `ext-${newId()}`;

      const tx = await apply(command(wallet, { kind, referenceExternalTransactionId: missing }));

      expect(await storedTransaction(db, tx.id)).toMatchObject({
        status: 'PENDING_REFERENCE',
        attempts: 0,
        nextAttemptAt: NEXT_ATTEMPT,
        processedAt: null,
        observedBalance: null,
        failureCode: null,
        referenceTransactionId: null,
        referenceExternalTransactionId: missing,
      });
      expect(await walletState(db, wallet.id)).toEqual({ balance: '100.00', version: 1 });
      const events = await eventsOf(db, tx.id);
      expect(events.map((event) => [event.eventType, event.aggregateId])).toEqual([
        ['WagerTransactionPendingReference', tx.id],
      ]);
      expect(events[0]?.payload.data).toMatchObject({
        referenceExternalTransactionId: missing,
        nextAttemptAt: NEXT_ATTEMPT,
      });
    },
  );

  it('a ROLLBACK of a REFUND that is itself waiting waits too', async () => {
    const wallet = await newWallet(db, '100.00');
    const refund = await apply(
      command(wallet, {
        kind: WagerTransactionKind.Refund,
        referenceExternalTransactionId: `ext-${newId()}`,
      }),
    );

    const rollback = await apply(
      command(wallet, {
        kind: WagerTransactionKind.Rollback,
        referenceExternalTransactionId: refund.externalTransactionId,
      }),
    );

    expect(rollback.status).toBe(WagerTransactionStatus.PendingReference);
    expect(await eventTypesOf(rollback.id)).toEqual(['WagerTransactionPendingReference']);
  });
});

describe('reference policy rejections keep the balance and record the code', () => {
  async function expectRejected(
    wallet: WalletRef,
    tx: WagerTransaction,
    failureCode: string,
  ): Promise<void> {
    const balance = await walletState(db, wallet.id);
    expect(await storedTransaction(db, tx.id)).toMatchObject({
      status: 'REJECTED',
      failureCode,
      observedBalance: balance.balance,
      observedCurrency: 'BRL',
      referenceTransactionId: null,
      processedAt: T0.toISOString(),
    });
    const entries = await ledgerOf(db, wallet.id);
    expect(entries.filter((entry) => entry.transactionId === tx.id)).toEqual([]);
    expect(await eventTypesOf(tx.id)).toEqual(['WagerTransactionRejected']);
    await expectWalletIntact(db, wallet.id);
  }

  it('REFERENCE_MISMATCH: the bet belongs to another round', async () => {
    const wallet = await newWallet(db, '100.00');
    const bet = await apply(command(wallet, { roundId: 'round-other' }));
    expect(bet.roundId).not.toBe(ROUND);

    const refund = await apply(
      command(wallet, {
        kind: WagerTransactionKind.Refund,
        referenceExternalTransactionId: bet.externalTransactionId,
      }),
    );

    await expectRejected(wallet, refund, 'REFERENCE_MISMATCH');
  });

  it('CURRENCY_MISMATCH: the reference is in another currency than the request', async () => {
    const wallet = await newWallet(db, '100.00');
    const foreignBet = await apply(command(wallet, { money: usd('25.00') }));
    expect(foreignBet.failureCode).toBe(FailureCode.CurrencyMismatch);

    // In the wallet currency, so only the reference check can refuse it.
    const refund = await apply(
      command(wallet, {
        kind: WagerTransactionKind.Refund,
        referenceExternalTransactionId: foreignBet.externalTransactionId,
      }),
    );

    await expectRejected(wallet, refund, 'CURRENCY_MISMATCH');
  });

  it('REFERENCE_KIND_NOT_ALLOWED: a REFUND of a WIN', async () => {
    const wallet = await newWallet(db, '100.00');
    const win = await apply(command(wallet, { kind: WagerTransactionKind.Win }));

    const refund = await apply(
      command(wallet, {
        kind: WagerTransactionKind.Refund,
        referenceExternalTransactionId: win.externalTransactionId,
      }),
    );

    await expectRejected(wallet, refund, 'REFERENCE_KIND_NOT_ALLOWED');
  });

  it('REFERENCE_AMOUNT_MISMATCH: a partial refund', async () => {
    const wallet = await newWallet(db, '100.00');
    const bet = await apply(command(wallet));

    const refund = await apply(
      command(wallet, {
        kind: WagerTransactionKind.Refund,
        money: brl('10.00'),
        referenceExternalTransactionId: bet.externalTransactionId,
      }),
    );

    await expectRejected(wallet, refund, 'REFERENCE_AMOUNT_MISMATCH');
  });

  it('REFERENCE_NOT_PROCESSED: a refund of a rejected bet', async () => {
    const wallet = await newWallet(db, '10.00');
    const bet = await apply(command(wallet));
    expect(bet.failureCode).toBe(FailureCode.InsufficientFunds);

    const refund = await apply(
      command(wallet, {
        kind: WagerTransactionKind.Refund,
        referenceExternalTransactionId: bet.externalTransactionId,
      }),
    );

    await expectRejected(wallet, refund, 'REFERENCE_NOT_PROCESSED');
  });

  describe('REFERENCE_ALREADY_REVERSED', () => {
    async function refundedBet(wallet: WalletRef): Promise<WagerTransaction> {
      const bet = await apply(command(wallet));
      await apply(
        command(wallet, {
          kind: WagerTransactionKind.Refund,
          referenceExternalTransactionId: bet.externalTransactionId,
        }),
      );
      return bet;
    }

    it.each([WagerTransactionKind.Refund, WagerTransactionKind.Rollback])(
      'a %s of a bet already refunded',
      async (kind) => {
        const wallet = await newWallet(db, '100.00');
        const bet = await refundedBet(wallet);

        const second = await apply(
          command(wallet, { kind, referenceExternalTransactionId: bet.externalTransactionId }),
        );

        await expectRejected(wallet, second, 'REFERENCE_ALREADY_REVERSED');
        expect(await walletState(db, wallet.id)).toEqual({ balance: '100.00', version: 3 });
      },
    );

    it.each([WagerTransactionKind.Win, WagerTransactionKind.Loss])(
      'a %s that settles a bet already refunded',
      async (kind) => {
        const wallet = await newWallet(db, '100.00');
        const bet = await refundedBet(wallet);

        const settlement = await apply(
          command(wallet, {
            kind,
            money: brl('70.00'),
            referenceExternalTransactionId: bet.externalTransactionId,
          }),
        );

        await expectRejected(wallet, settlement, 'REFERENCE_ALREADY_REVERSED');
      },
    );
  });

  describe('REFERENCE_ALREADY_SETTLED', () => {
    function reversalOf(
      wallet: WalletRef,
      kind: WagerTransactionKind,
      reference: WagerTransaction,
    ): SubmitWagerTransactionCommand {
      return command(wallet, {
        kind,
        referenceExternalTransactionId: reference.externalTransactionId,
      });
    }

    /** A BET of 25.00 over 100.00 and a 25.00 settlement of `kind` of it, both processed. */
    async function settledBet(
      wallet: WalletRef,
      kind: WagerTransactionKind,
    ): Promise<{ bet: WagerTransaction; settlement: WagerTransaction }> {
      const bet = await apply(command(wallet));
      const settlement = await apply(reversalOf(wallet, kind, bet));
      expect(settlement.status).toBe(WagerTransactionStatus.Processed);
      return { bet, settlement };
    }

    it.each([
      [WagerTransactionKind.Refund, WagerTransactionKind.Win],
      [WagerTransactionKind.Refund, WagerTransactionKind.Loss],
    ])('a %s of a bet a %s already settled', async (kind, settledBy) => {
      const wallet = await newWallet(db, '100.00');
      const { bet } = await settledBet(wallet, settledBy);
      const before = await walletState(db, wallet.id);

      const reversal = await apply(reversalOf(wallet, kind, bet));

      await expectRejected(wallet, reversal, 'REFERENCE_ALREADY_SETTLED');
      expect(await walletState(db, wallet.id)).toEqual(before);
    });

    it.each([WagerTransactionKind.Refund, WagerTransactionKind.Rollback])(
      'a %s of a bet whose WIN was rolled back is processed',
      async (kind) => {
        const wallet = await newWallet(db, '100.00');
        const { bet, settlement: win } = await settledBet(wallet, WagerTransactionKind.Win);
        const undone = await apply(reversalOf(wallet, WagerTransactionKind.Rollback, win));
        expect(undone.status).toBe(WagerTransactionStatus.Processed);

        const reversal = await apply(reversalOf(wallet, kind, bet));

        expect(reversal.status).toBe(WagerTransactionStatus.Processed);
        expect(reversal.referenceTransactionId).toBe(bet.id);
        expect(await walletState(db, wallet.id)).toEqual({ balance: '100.00', version: 5 });
        await expectWalletIntact(db, wallet.id);
      },
    );

    it('a ROLLBACK of a bet a WIN settled is processed: the WIN has a ROLLBACK of its own', async () => {
      const wallet = await newWallet(db, '100.00');
      const { bet } = await settledBet(wallet, WagerTransactionKind.Win);

      const rollback = await apply(reversalOf(wallet, WagerTransactionKind.Rollback, bet));

      expect(rollback.status).toBe(WagerTransactionStatus.Processed);
      expect(rollback.referenceTransactionId).toBe(bet.id);
      expect(await walletState(db, wallet.id)).toEqual({ balance: '125.00', version: 4 });
      await expectWalletIntact(db, wallet.id);
    });

    it('a ROLLBACK of a bet a LOSS settled is processed: the LOSS moved nothing', async () => {
      const wallet = await newWallet(db, '100.00');
      const { bet } = await settledBet(wallet, WagerTransactionKind.Loss);

      const rollback = await apply(reversalOf(wallet, WagerTransactionKind.Rollback, bet));

      expect(rollback.status).toBe(WagerTransactionStatus.Processed);
      expect(await walletState(db, wallet.id)).toEqual({ balance: '100.00', version: 3 });
      await expectWalletIntact(db, wallet.id);
    });

    it('a second WIN of a settled bet is still processed', async () => {
      const wallet = await newWallet(db, '100.00');
      const { bet } = await settledBet(wallet, WagerTransactionKind.Win);

      const second = await apply(
        command(wallet, {
          kind: WagerTransactionKind.Win,
          money: brl('10.00'),
          referenceExternalTransactionId: bet.externalTransactionId,
        }),
      );

      expect(second.status).toBe(WagerTransactionStatus.Processed);
      expect(await walletState(db, wallet.id)).toEqual({ balance: '110.00', version: 4 });
      await expectWalletIntact(db, wallet.id);
    });
  });
});

describe('wallet checks', () => {
  it('PLAYER_MISMATCH records no observed balance', async () => {
    const wallet = await newWallet(db, '100.00');

    const tx = await apply(command(wallet, { playerId: `player-${newId()}` }));

    expect(tx.observedBalance).toBeUndefined();
    expect(await storedTransaction(db, tx.id)).toMatchObject({
      status: 'REJECTED',
      failureCode: 'PLAYER_MISMATCH',
      observedBalance: null,
      observedCurrency: null,
    });
    const events = await eventsOf(db, tx.id);
    expect(events.map((event) => event.eventType)).toEqual(['WagerTransactionRejected']);
    expect('balance' in (events[0]?.payload.data ?? {})).toBe(false);
    expect(await walletState(db, wallet.id)).toEqual({ balance: '100.00', version: 1 });
  });

  it('CURRENCY_MISMATCH against the wallet observes the balance in the wallet currency', async () => {
    const wallet = await newWallet(db, '100.00');

    const tx = await apply(command(wallet, { money: usd('25.00') }));

    expect(await storedTransaction(db, tx.id)).toMatchObject({
      status: 'REJECTED',
      failureCode: 'CURRENCY_MISMATCH',
      currency: 'USD',
      observedBalance: '100.00',
      observedCurrency: 'BRL',
    });
    expect(await eventTypesOf(tx.id)).toEqual(['WagerTransactionRejected']);
    expect(await walletState(db, wallet.id)).toEqual({ balance: '100.00', version: 1 });
  });

  it.each([
    ['an unknown wallet id', () => newId()],
    ['a malformed wallet id', () => 'not-a-uuid'],
  ])('WALLET_NOT_FOUND for %s writes nothing', async (_label, walletId) => {
    const before = await tablesSnapshot(db);

    const outcome = await execute(command({ id: walletId(), playerId: 'player-1' }));

    expect(outcome).toEqual({ type: 'WALLET_NOT_FOUND' });
    expect(await tablesSnapshot(db)).toEqual(before);
  });

  it('a known key on a missing wallet is a conflict, not WALLET_NOT_FOUND', async () => {
    const wallet = await newWallet(db, '100.00');
    const original = command(wallet);
    await apply(original);
    const before = await tablesSnapshot(db);

    const outcome = await execute({ ...original, walletId: newId() });

    expect(outcome).toEqual({ type: 'IDEMPOTENCY_CONFLICT' });
    expect(await tablesSnapshot(db)).toEqual(before);
  });

  it('a known provider transaction with another key on a missing wallet is a conflict', async () => {
    const wallet = await newWallet(db, '100.00');
    const original = command(wallet);
    await apply(original);
    const before = await tablesSnapshot(db);

    const outcome = await execute({
      ...original,
      idempotencyKey: newKey('other'),
      walletId: 'not-a-uuid',
    });

    expect(outcome).toEqual({ type: 'EXTERNAL_TRANSACTION_CONFLICT' });
    expect(await tablesSnapshot(db)).toEqual(before);
  });
});

describe('commands the domain refuses before any I/O', () => {
  const refused: [string, (wallet: WalletRef) => SubmitWagerTransactionCommand][] = [
    ['an OPENING', (wallet) => command(wallet, { kind: WagerTransactionKind.Opening })],
    ['the internal provider', (wallet) => command(wallet, { providerId: 'internal' })],
    [
      'a BET with a reference',
      (wallet) => command(wallet, { referenceExternalTransactionId: `ext-${newId()}` }),
    ],
    [
      'a REFUND without a reference',
      (wallet) => command(wallet, { kind: WagerTransactionKind.Refund }),
    ],
    [
      'a ROLLBACK without a reference',
      (wallet) => command(wallet, { kind: WagerTransactionKind.Rollback }),
    ],
    ['a zero amount', (wallet) => command(wallet, { money: brl('0.00') })],
    ['a blank walletId', (wallet) => command(wallet, { walletId: '   ' })],
    ['a blank idempotency key', (wallet) => command(wallet, { idempotencyKey: ' ' })],
    ['a playerId with a NUL character', (wallet) => command(wallet, { playerId: 'p\u0000' })],
    ['a roundId with a lone surrogate', (wallet) => command(wallet, { roundId: 'r\uD800' })],
    [
      'a transaction that references itself',
      (wallet) => {
        const externalTransactionId = `ext-${newId()}`;
        return command(wallet, {
          kind: WagerTransactionKind.Refund,
          externalTransactionId,
          referenceExternalTransactionId: externalTransactionId,
        });
      },
    ],
  ];

  it.each(refused)('%s is an InvalidCommandError and touches nothing', async (_label, build) => {
    const wallet = await newWallet(db, '100.00');
    const cmd = build(wallet);
    const before = await tablesSnapshot(db);

    const error = await execute(cmd).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(InvalidCommandError);
    expect(String((error as Error).message)).not.toContain(cmd.externalTransactionId);
    expect(await tablesSnapshot(db)).toEqual(before);
    expect(harness.logger.lines).toEqual([]);
    expect(harness.metrics.snapshot()).toEqual({ counters: {}, histograms: {} });
  });
});

describe('every wallet this file touched', () => {
  it('keeps balance equal to the sum of its ledger, with no gap in the chain', async () => {
    const count = await expectEveryWalletIntact(db);
    expect(count).toBeGreaterThan(20);
    // Every provider transaction this file stored is terminal or waiting, never PENDING.
    const pending = await db.sql<{ count: number }>(
      "SELECT count(*)::integer AS count FROM wager_transactions WHERE status = 'PENDING'",
    );
    expect(pending[0]?.count).toBe(0);
  });

  it('has exactly the events its outcomes call for, each with a well-formed envelope', async () => {
    const events = await db.sql<{
      id: string;
      aggregate_id: string;
      event_type: string;
      payload: string | Record<string, unknown>;
    }>('SELECT id, aggregate_id, event_type, payload FROM outbox_messages');
    for (const row of events) {
      const payload = (typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload) as {
        eventId: string;
        eventType: string;
        aggregateId: string;
        correlationId: string;
        causationId?: string;
        occurredAt: string;
        version: number;
        data: { transactionId: string; walletId: string };
      };
      expect(payload).toMatchObject({
        eventId: row.id,
        eventType: row.event_type,
        aggregateId: row.aggregate_id,
        correlationId: CORRELATION_ID,
        occurredAt: T0.toISOString(),
        version: 1,
      });
      expect('causationId' in payload).toBe(false);
      expect(row.aggregate_id).toBe(
        row.event_type === 'WalletBalanceChanged'
          ? payload.data.walletId
          : payload.data.transactionId,
      );
    }

    const [expected] = await db.sql<Record<string, number>>(
      `SELECT count(*) FILTER (WHERE t.status = 'PROCESSED')::integer AS "WagerTransactionProcessed",
              count(*) FILTER (WHERE t.status = 'REJECTED')::integer AS "WagerTransactionRejected",
              count(*) FILTER (WHERE t.status = 'PENDING_REFERENCE')::integer AS "WagerTransactionPendingReference",
              count(e.id)::integer AS "WalletBalanceChanged"
         FROM wager_transactions t
         LEFT JOIN wallet_ledger_entries e ON e.transaction_id = t.id
        WHERE t.kind <> 'OPENING'`,
    );
    const actual: Record<string, number> = {
      WagerTransactionProcessed: 0,
      WagerTransactionRejected: 0,
      WagerTransactionPendingReference: 0,
      WalletBalanceChanged: 0,
    };
    for (const row of events) {
      actual[row.event_type] = (actual[row.event_type] ?? 0) + 1;
    }
    expect(actual).toEqual(expected ?? {});
  });
});
