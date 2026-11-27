import { describe, expect, it } from 'bun:test';
import { InvalidTransactionStateError } from '../../../shared/errors.ts';
import { type EventContext, IntegrationEvent } from '../../../shared/integration-event.ts';
import { Money } from '../../../shared/money.ts';
import { FailureCode } from '../failure-code.ts';
import { type CreateWagerTransactionProps, WagerTransaction } from '../wager-transaction.ts';
import { WagerTransactionKind } from '../wager-transaction-kind.ts';
import { WagerTransactionStatus } from '../wager-transaction-status.ts';
import { WagerTransactionPendingReference } from './wager-transaction-pending-reference.ts';
import { WagerTransactionProcessed } from './wager-transaction-processed.ts';
import { WagerTransactionRejected } from './wager-transaction-rejected.ts';

const T0 = new Date('2026-11-26T12:00:00.000Z');
const T1 = new Date('2026-11-26T12:00:05.000Z');

const context: EventContext = {
  eventId: 'event-1',
  correlationId: 'correlation-1',
  causationId: 'message-1',
  occurredAt: new Date('2026-11-26T12:00:06.000Z'),
};

function brl(amount: string): Money {
  return Money.from({ amount, currency: 'BRL' });
}

function baseProps(
  overrides: Partial<CreateWagerTransactionProps> = {},
): CreateWagerTransactionProps {
  return {
    id: 'tx-1',
    providerId: 'provider-a',
    externalTransactionId: 'transaction-123',
    idempotencyKey: 'provider-a:transaction-123',
    payloadHash: 'a'.repeat(64),
    walletId: 'wallet-1',
    playerId: 'player-1',
    roundId: 'round-987',
    gameId: 'fortune-chimp',
    kind: WagerTransactionKind.Bet,
    money: brl('25.00'),
    createdAt: T0,
    ...overrides,
  };
}

function create(overrides: Partial<CreateWagerTransactionProps> = {}): WagerTransaction {
  return WagerTransaction.create(baseProps(overrides));
}

function refund(): WagerTransaction {
  return create({ kind: WagerTransactionKind.Refund, referenceExternalTransactionId: 'bet-1' });
}

const commonData = {
  transactionId: 'tx-1',
  providerId: 'provider-a',
  externalTransactionId: 'transaction-123',
  walletId: 'wallet-1',
  playerId: 'player-1',
  roundId: 'round-987',
  gameId: 'fortune-chimp',
  money: { amount: '25.00', currency: 'BRL' },
};

const envelope = {
  eventId: 'event-1',
  aggregateId: 'tx-1',
  correlationId: 'correlation-1',
  causationId: 'message-1',
  occurredAt: '2026-11-26T12:00:06.000Z',
  version: 1,
};

describe('WagerTransactionProcessed', () => {
  it('serializes the section 11 envelope with the reference link and the observed balance', () => {
    const tx = refund();
    tx.markProcessed('reference-1', brl('1000.00'), T1);

    expect(WagerTransactionProcessed.from(tx, context).toJSON()).toEqual({
      ...envelope,
      eventType: 'WagerTransactionProcessed',
      data: {
        ...commonData,
        kind: WagerTransactionKind.Refund,
        balance: { amount: '1000.00', currency: 'BRL' },
        referenceTransactionId: 'reference-1',
        processedAt: '2026-11-26T12:00:05.000Z',
      },
    });
  });

  it('omits referenceTransactionId when the transaction has no reference', () => {
    const tx = create();
    tx.markProcessed(undefined, brl('975.00'), T1);

    const json = WagerTransactionProcessed.from(tx, context).toJSON();

    expect('referenceTransactionId' in json.data).toBe(false);
    expect(JSON.stringify(json)).not.toContain('referenceTransactionId');
  });

  it('is published for a LOSS too', () => {
    const tx = create({ kind: WagerTransactionKind.Loss });
    tx.markProcessed(undefined, brl('975.00'), T1);

    expect(WagerTransactionProcessed.from(tx, context).data.kind).toBe(WagerTransactionKind.Loss);
  });

  it('carries money as decimal strings and dates as ISO-8601 strings', () => {
    const tx = create();
    tx.markProcessed(undefined, brl('975.50'), T1);
    const event = WagerTransactionProcessed.from(tx, context);

    expect(event.data.money).not.toBeInstanceOf(Money);
    expect(event.data.balance).not.toBeInstanceOf(Money);
    expect(JSON.stringify(event)).toContain(
      '"money":{"amount":"25.00","currency":"BRL"},"balance":{"amount":"975.50","currency":"BRL"}',
    );
    expect(event.data.processedAt).toBe('2026-11-26T12:00:05.000Z');
  });

  it('keeps eventType and version on the type, with the transaction as aggregate', () => {
    const tx = create();
    tx.markProcessed(undefined, brl('975.00'), T1);
    const event = WagerTransactionProcessed.from(tx, context);
    // Compile-time check: the literals are part of the class type.
    const eventType: 'WagerTransactionProcessed' = event.eventType;
    const version: 1 = event.version;

    expect(event).toBeInstanceOf(IntegrationEvent);
    expect(eventType).toBe('WagerTransactionProcessed');
    expect(version).toBe(1);
    expect(event.aggregateId).toBe(tx.id);
  });
});

describe('WagerTransactionRejected', () => {
  it('serializes the section 11 envelope with the failure code and the observed balance', () => {
    const tx = create();
    tx.reject(FailureCode.InsufficientFunds, brl('10.00'), T1);

    expect(WagerTransactionRejected.from(tx, context).toJSON()).toEqual({
      ...envelope,
      eventType: 'WagerTransactionRejected',
      data: {
        ...commonData,
        kind: WagerTransactionKind.Bet,
        failureCode: FailureCode.InsufficientFunds,
        balance: { amount: '10.00', currency: 'BRL' },
        rejectedAt: '2026-11-26T12:00:05.000Z',
      },
    });
  });

  it('omits balance when none was observed', () => {
    const tx = refund();
    tx.markPendingReference(T0);
    tx.reject(FailureCode.ReferenceNotFound, undefined, T1);

    const json = WagerTransactionRejected.from(tx, context).toJSON();

    expect(json.data.failureCode).toBe(FailureCode.ReferenceNotFound);
    expect('balance' in json.data).toBe(false);
    expect(JSON.stringify(json)).not.toContain('balance');
  });

  it('keeps eventType and version on the type', () => {
    const tx = create();
    tx.reject(FailureCode.PlayerMismatch, undefined, T1);
    const event = WagerTransactionRejected.from(tx, context);
    const eventType: 'WagerTransactionRejected' = event.eventType;
    const version: 1 = event.version;

    expect(eventType).toBe('WagerTransactionRejected');
    expect(version).toBe(1);
  });
});

describe('WagerTransactionPendingReference', () => {
  it('serializes the section 11 envelope with the awaited reference and the next attempt', () => {
    const tx = refund();
    tx.markPendingReference(T0);

    expect(WagerTransactionPendingReference.from(tx, context).toJSON()).toEqual({
      ...envelope,
      eventType: 'WagerTransactionPendingReference',
      data: {
        ...commonData,
        kind: WagerTransactionKind.Refund,
        referenceExternalTransactionId: 'bet-1',
        nextAttemptAt: '2026-11-26T12:00:01.000Z',
      },
    });
  });

  it('keeps eventType and version on the type', () => {
    const tx = refund();
    tx.markPendingReference(T0);
    const event = WagerTransactionPendingReference.from(tx, context);
    const eventType: 'WagerTransactionPendingReference' = event.eventType;
    const version: 1 = event.version;

    expect(eventType).toBe('WagerTransactionPendingReference');
    expect(version).toBe(1);
  });
});

describe('Wager transaction events refuse a transaction in the wrong status', () => {
  const transactions: [string, () => WagerTransaction][] = [
    ['PENDING', () => refund()],
    [
      'PENDING_REFERENCE',
      () => {
        const tx = refund();
        tx.markPendingReference(T0);
        return tx;
      },
    ],
    [
      'PROCESSED',
      () => {
        const tx = refund();
        tx.markProcessed('reference-1', brl('100.00'), T1);
        return tx;
      },
    ],
    [
      'REJECTED',
      () => {
        const tx = refund();
        tx.reject(FailureCode.ReferenceMismatch, undefined, T1);
        return tx;
      },
    ],
    [
      'FAILED',
      () => {
        const tx = refund();
        tx.fail(FailureCode.InfrastructureFailure, T1);
        return tx;
      },
    ],
  ];

  const events: [string, string, (tx: WagerTransaction) => unknown][] = [
    ['WagerTransactionProcessed', 'PROCESSED', (tx) => WagerTransactionProcessed.from(tx, context)],
    ['WagerTransactionRejected', 'REJECTED', (tx) => WagerTransactionRejected.from(tx, context)],
    [
      'WagerTransactionPendingReference',
      'PENDING_REFERENCE',
      (tx) => WagerTransactionPendingReference.from(tx, context),
    ],
  ];

  const cases = events.flatMap(([eventType, expectedStatus, from]) =>
    transactions
      .filter(([status]) => status !== expectedStatus)
      .map(([status, build]) => [eventType, status, from, build] as const),
  );

  it.each(cases)('%s refuses a %s transaction', (_eventType, _status, from, build) => {
    const tx = build();
    expect(() => from(tx)).toThrow(InvalidTransactionStateError);
  });

  // The field checks alone would not catch these: each transaction below has every field the
  // event reads, so only the status guard refuses it.
  it('WagerTransactionProcessed refuses a REJECTED transaction that has a balance and a processedAt', () => {
    const tx = create();
    tx.reject(FailureCode.InsufficientFunds, brl('10.00'), T1);

    expect(tx.observedBalance).toBeDefined();
    expect(tx.processedAt).toBeDefined();
    expect(() => WagerTransactionProcessed.from(tx, context)).toThrow(InvalidTransactionStateError);
  });

  it('WagerTransactionRejected refuses a PROCESSED transaction that carries a failure code', () => {
    const tx = WagerTransaction.rehydrate({
      ...baseProps(),
      status: WagerTransactionStatus.Processed,
      failureCode: FailureCode.InsufficientFunds,
      processedAt: T1,
      observedBalance: brl('10.00'),
      attempts: 0,
    });

    expect(() => WagerTransactionRejected.from(tx, context)).toThrow(InvalidTransactionStateError);
  });

  it('WagerTransactionPendingReference refuses a PENDING transaction that has a nextAttemptAt', () => {
    const tx = WagerTransaction.rehydrate({
      ...baseProps({ kind: WagerTransactionKind.Refund, referenceExternalTransactionId: 'bet-1' }),
      status: WagerTransactionStatus.Pending,
      attempts: 0,
      nextAttemptAt: T1,
    });

    expect(() => WagerTransactionPendingReference.from(tx, context)).toThrow(
      InvalidTransactionStateError,
    );
  });
});
