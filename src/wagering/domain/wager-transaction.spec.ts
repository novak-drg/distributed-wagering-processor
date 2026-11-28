import { describe, expect, it } from 'bun:test';
import {
  CurrencyMismatchError,
  InvalidTransactionStateError,
  InvalidWagerTransactionError,
} from '../../shared/errors.ts';
import { Money } from '../../shared/money.ts';
import { LedgerDirection } from '../../wallet/domain/ledger-direction.ts';
import { SystemAccount } from '../../wallet/domain/system-account.ts';
import { FailureCode, isInfrastructureFailure } from './failure-code.ts';
import {
  type CreateWagerTransactionProps,
  INTERNAL_PROVIDER_ID,
  WagerTransaction,
  type WagerTransactionState,
} from './wager-transaction.ts';
import { WagerTransactionKind } from './wager-transaction-kind.ts';
import { WagerTransactionStatus } from './wager-transaction-status.ts';

const T0 = new Date('2026-11-26T12:00:00.000Z');
const T1 = new Date('2026-11-26T12:00:05.000Z');
const HASH = 'a'.repeat(64);

function brl(amount: string): Money {
  return Money.from({ amount, currency: 'BRL' });
}

function usd(amount: string): Money {
  return Money.from({ amount, currency: 'USD' });
}

function props(overrides: Partial<CreateWagerTransactionProps> = {}): CreateWagerTransactionProps {
  return {
    id: 'tx-1',
    providerId: 'provider-a',
    externalTransactionId: 'transaction-123',
    idempotencyKey: 'provider-a:transaction-123',
    payloadHash: HASH,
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

function create(
  kind: WagerTransactionKind,
  overrides: Partial<CreateWagerTransactionProps> = {},
): WagerTransaction {
  const needsReference =
    kind === WagerTransactionKind.Refund || kind === WagerTransactionKind.Rollback;
  return WagerTransaction.create(
    props({
      kind,
      ...(needsReference ? { referenceExternalTransactionId: 'bet-1' } : {}),
      ...overrides,
    }),
  );
}

// A PROCESSED transaction of the given kind, usable as a ROLLBACK reference.
function processedReference(kind: WagerTransactionKind): WagerTransaction {
  return WagerTransaction.rehydrate({
    ...props({ id: 'reference-1', externalTransactionId: 'bet-1', kind }),
    status: WagerTransactionStatus.Processed,
    processedAt: T0,
    observedBalance: brl('75.00'),
    attempts: 0,
  });
}

function mutableState(tx: WagerTransaction) {
  return {
    status: tx.status,
    referenceTransactionId: tx.referenceTransactionId,
    failureCode: tx.failureCode,
    processedAt: tx.processedAt,
    observedBalance: tx.observedBalance?.toJSON(),
    attempts: tx.attempts,
    nextAttemptAt: tx.nextAttemptAt,
  };
}

function expectUnchangedAfterThrow(
  tx: WagerTransaction,
  action: () => void,
  errorClass: new (...args: never[]) => Error,
): void {
  const before = mutableState(tx);
  expect(action).toThrow(errorClass);
  expect(mutableState(tx)).toEqual(before);
}

function pendingReferenceRefund(): WagerTransaction {
  const tx = create(WagerTransactionKind.Refund);
  tx.markPendingReference(T0);
  return tx;
}

describe('WagerTransaction construction', () => {
  it('is built only through its factories: the private constructor is checked by the compiler, not at run time', () => {
    // Never called: `bun run typecheck` fails when the constructor stops being private.
    const construct = () =>
      // @ts-expect-error the constructor is private, so only create, createOpening and rehydrate build one
      new WagerTransaction({ ...props(), status: WagerTransactionStatus.Pending, attempts: 0 });
    void construct;
  });
});

describe('WagerTransaction.create', () => {
  it.each([
    [WagerTransactionKind.Bet, undefined],
    [WagerTransactionKind.Win, undefined],
    [WagerTransactionKind.Win, 'bet-1'],
    [WagerTransactionKind.Loss, undefined],
    [WagerTransactionKind.Loss, 'bet-1'],
    [WagerTransactionKind.Refund, 'bet-1'],
    [WagerTransactionKind.Rollback, 'bet-1'],
  ])('creates a %s (reference %p) as PENDING with no result yet', (kind, reference) => {
    const tx = WagerTransaction.create(props({ kind, referenceExternalTransactionId: reference }));

    expect(tx.kind).toBe(kind);
    expect(tx.referenceExternalTransactionId).toBe(reference);
    expect(tx.status).toBe(WagerTransactionStatus.Pending);
    expect(tx.isTerminal()).toBe(false);
    expect(tx.attempts).toBe(0);
    expect(tx.nextAttemptAt).toBeUndefined();
    expect(tx.referenceTransactionId).toBeUndefined();
    expect(tx.failureCode).toBeUndefined();
    expect(tx.processedAt).toBeUndefined();
    expect(tx.observedBalance).toBeUndefined();
  });

  it('keeps every given field', () => {
    const tx = create(WagerTransactionKind.Bet);

    expect(tx).toMatchObject({
      id: 'tx-1',
      providerId: 'provider-a',
      externalTransactionId: 'transaction-123',
      idempotencyKey: 'provider-a:transaction-123',
      payloadHash: HASH,
      walletId: 'wallet-1',
      playerId: 'player-1',
      roundId: 'round-987',
      gameId: 'fortune-chimp',
      createdAt: T0,
    });
    expect(tx.money.toJSON()).toEqual({ amount: '25.00', currency: 'BRL' });
  });

  it('keeps the correlation id of the request that created it, which is optional', () => {
    expect(create(WagerTransactionKind.Bet, { correlationId: 'request-1' }).correlationId).toBe(
      'request-1',
    );
    expect(create(WagerTransactionKind.Bet).correlationId).toBeUndefined();
  });

  it('keeps a correlation id of 128 characters of every allowed kind', () => {
    const correlationId = `Az09._:-${'a'.repeat(120)}`;

    expect(create(WagerTransactionKind.Bet, { correlationId }).correlationId).toBe(correlationId);
  });

  it.each([
    ['an empty one', ''],
    ['a space', 'request 1'],
    ['a line break', 'request-1\nforged'],
    ['a character outside ASCII', 'requête-1'],
    ['129 characters', 'a'.repeat(129)],
  ])(
    'keeps no correlation id instead of %s, and still creates the transaction',
    (_label, correlationId) => {
      const tx = create(WagerTransactionKind.Bet, { correlationId });

      expect(tx.correlationId).toBeUndefined();
      expect(tx.status).toBe(WagerTransactionStatus.Pending);
    },
  );

  it('refuses OPENING, which is internal', () => {
    expect(() => create(WagerTransactionKind.Opening)).toThrow(InvalidWagerTransactionError);
  });

  it.each([
    'id',
    'providerId',
    'externalTransactionId',
    'idempotencyKey',
    'payloadHash',
    'walletId',
    'playerId',
    'roundId',
    'gameId',
  ] as const)('refuses an empty or whitespace-only %s', (field) => {
    for (const blank of ['', '   ', '\t\n']) {
      expect(() => WagerTransaction.create(props({ [field]: blank }))).toThrow(
        InvalidWagerTransactionError,
      );
    }
  });

  it('refuses the reserved internal provider id, which the opening transaction uses', () => {
    expect(() => create(WagerTransactionKind.Bet, { providerId: INTERNAL_PROVIDER_ID })).toThrow(
      InvalidWagerTransactionError,
    );
  });

  it.each(['BONUS', 'bet', '', undefined])('refuses the unknown kind %p', (kind) => {
    expect(() =>
      WagerTransaction.create(props({ kind: kind as unknown as WagerTransactionKind })),
    ).toThrow(InvalidWagerTransactionError);
  });

  it('refuses a zero amount', () => {
    expect(() => create(WagerTransactionKind.Bet, { money: brl('0.00') })).toThrow(
      InvalidWagerTransactionError,
    );
  });

  it.each([
    WagerTransactionKind.Win,
    WagerTransactionKind.Loss,
    WagerTransactionKind.Refund,
    WagerTransactionKind.Rollback,
  ])('refuses an empty reference on %s', (kind) => {
    expect(() => create(kind, { referenceExternalTransactionId: '' })).toThrow(
      InvalidWagerTransactionError,
    );
  });

  it.each([WagerTransactionKind.Win, WagerTransactionKind.Refund, WagerTransactionKind.Rollback])(
    'refuses a whitespace-only reference on %s',
    (kind) => {
      expect(() => create(kind, { referenceExternalTransactionId: '  ' })).toThrow(
        InvalidWagerTransactionError,
      );
    },
  );

  it.each([
    WagerTransactionKind.Win,
    WagerTransactionKind.Loss,
    WagerTransactionKind.Refund,
    WagerTransactionKind.Rollback,
  ])('refuses a %s that references itself, which could never be resolved', (kind) => {
    const self = () =>
      create(kind, {
        externalTransactionId: 'transaction-123',
        referenceExternalTransactionId: 'transaction-123',
      });

    expect(self).toThrow(InvalidWagerTransactionError);
    expect(self).toThrow('a transaction cannot reference itself');
  });

  it('keeps its own copy of createdAt and returns copies', () => {
    const createdAt = new Date(T0);
    const tx = create(WagerTransactionKind.Bet, { createdAt });

    createdAt.setTime(0);
    expect(tx.createdAt).toEqual(T0);

    tx.createdAt.setTime(0);
    expect(tx.createdAt).toEqual(T0);
  });
});

describe('WagerTransaction.createOpening', () => {
  it('creates the internal opening credit as PROCESSED with the opening balance observed', () => {
    const tx = WagerTransaction.createOpening({
      id: 'opening-tx',
      walletId: 'wallet-1',
      playerId: 'player-1',
      money: brl('1000.00'),
      payloadHash: HASH,
      at: T0,
    });

    expect(tx).toMatchObject({
      id: 'opening-tx',
      providerId: INTERNAL_PROVIDER_ID,
      externalTransactionId: 'opening:wallet-1',
      idempotencyKey: 'internal:opening:wallet-1',
      payloadHash: HASH,
      walletId: 'wallet-1',
      playerId: 'player-1',
      roundId: 'opening',
      gameId: 'opening',
      kind: WagerTransactionKind.Opening,
      referenceExternalTransactionId: undefined,
      correlationId: undefined,
      createdAt: T0,
      status: WagerTransactionStatus.Processed,
      processedAt: T0,
      attempts: 0,
    });
    expect(INTERNAL_PROVIDER_ID).toBe('internal');
    expect(tx.money.toJSON()).toEqual({ amount: '1000.00', currency: 'BRL' });
    expect(tx.observedBalance?.toJSON()).toEqual({ amount: '1000.00', currency: 'BRL' });
    expect(tx.isTerminal()).toBe(true);
    expect(tx.ledgerDirectionFor()).toBe(LedgerDirection.Credit);
  });

  it('stores the business fields openingFields derives from the wallet', () => {
    const money = brl('1000.00');
    const fields = WagerTransaction.openingFields({
      walletId: 'wallet-1',
      playerId: 'player-1',
      money,
    });
    const tx = WagerTransaction.createOpening({
      id: 'opening-tx',
      walletId: 'wallet-1',
      playerId: 'player-1',
      money,
      payloadHash: HASH,
      at: T0,
    });

    expect(fields).toEqual({
      providerId: INTERNAL_PROVIDER_ID,
      externalTransactionId: 'opening:wallet-1',
      playerId: 'player-1',
      walletId: 'wallet-1',
      roundId: 'opening',
      gameId: 'opening',
      kind: WagerTransactionKind.Opening,
      money,
    });
    expect({
      providerId: tx.providerId,
      externalTransactionId: tx.externalTransactionId,
      playerId: tx.playerId,
      walletId: tx.walletId,
      roundId: tx.roundId,
      gameId: tx.gameId,
      kind: tx.kind,
      money: tx.money,
    }).toEqual(fields);
  });

  it('refuses a zero amount', () => {
    expect(() =>
      WagerTransaction.createOpening({
        id: 'opening-tx',
        walletId: 'wallet-1',
        playerId: 'player-1',
        money: brl('0.00'),
        payloadHash: HASH,
        at: T0,
      }),
    ).toThrow(InvalidWagerTransactionError);
  });

  it('refuses any transition, because it is born terminal', () => {
    const tx = WagerTransaction.createOpening({
      id: 'opening-tx',
      walletId: 'wallet-1',
      playerId: 'player-1',
      money: brl('1000.00'),
      payloadHash: HASH,
      at: T0,
    });

    expectUnchangedAfterThrow(
      tx,
      () => tx.markProcessed(undefined, brl('1.00'), T1),
      InvalidTransactionStateError,
    );
  });
});

describe('WagerTransaction dates', () => {
  it('markProcessed and reject keep their own copy of the date passed in', () => {
    const processed = create(WagerTransactionKind.Bet);
    const rejected = create(WagerTransactionKind.Bet);
    const at = new Date(T1);

    processed.markProcessed(undefined, brl('10.00'), at);
    rejected.reject(FailureCode.InsufficientFunds, undefined, at);
    at.setTime(0);

    expect(processed.processedAt).toEqual(T1);
    expect(rejected.processedAt).toEqual(T1);
  });

  it('fail keeps its own copy of the date passed in', () => {
    const tx = create(WagerTransactionKind.Bet);
    const at = new Date(T1);

    tx.fail(FailureCode.InfrastructureFailure, at);
    at.setTime(0);

    expect(tx.processedAt).toEqual(T1);
  });

  it('a terminal transaction does not change when its returned processedAt is changed', () => {
    const tx = create(WagerTransactionKind.Bet);
    tx.markProcessed(undefined, brl('10.00'), T1);

    tx.processedAt?.setTime(0);

    expect(tx.processedAt).toEqual(T1);
  });

  it('nextAttemptAt is not changed by changing the date passed in or the returned one', () => {
    const tx = create(WagerTransactionKind.Refund);
    const now = new Date(T0);

    tx.markPendingReference(now);
    const expected = tx.nextAttemptAt;
    now.setTime(0);
    tx.nextAttemptAt?.setTime(0);
    expect(tx.nextAttemptAt).toEqual(expected);

    tx.scheduleReferenceRetry(T0);
    const rescheduled = tx.nextAttemptAt;
    tx.nextAttemptAt?.setTime(0);
    expect(tx.nextAttemptAt).toEqual(rescheduled);
  });

  it('rehydrate keeps its own copy of every date in the state', () => {
    const createdAt = new Date(T0);
    const processedAt = new Date(T1);
    const nextAttemptAt = new Date(T1);
    const tx = WagerTransaction.rehydrate({
      ...props({ createdAt }),
      status: WagerTransactionStatus.PendingReference,
      processedAt,
      attempts: 1,
      nextAttemptAt,
    });

    createdAt.setTime(0);
    processedAt.setTime(0);
    nextAttemptAt.setTime(0);

    expect(tx.createdAt).toEqual(T0);
    expect(tx.processedAt).toEqual(T1);
    expect(tx.nextAttemptAt).toEqual(T1);
  });

  it('createOpening keeps its own copy of the date passed in', () => {
    const at = new Date(T0);
    const tx = WagerTransaction.createOpening({
      id: 'opening-tx',
      walletId: 'wallet-1',
      playerId: 'player-1',
      money: brl('1000.00'),
      payloadHash: HASH,
      at,
    });

    at.setTime(0);

    expect(tx.createdAt).toEqual(T0);
    expect(tx.processedAt).toEqual(T0);
  });
});

describe('WagerTransaction.rehydrate', () => {
  it('rebuilds persisted state without revalidating it', () => {
    // create() would refuse an OPENING kind and a zero amount; rehydrate trusts the database.
    const state: WagerTransactionState = {
      ...props({
        kind: WagerTransactionKind.Opening,
        money: brl('0.00'),
        correlationId: 'request-1',
      }),
      status: WagerTransactionStatus.PendingReference,
      referenceTransactionId: 'reference-1',
      failureCode: FailureCode.ReferenceNotFound,
      processedAt: T1,
      observedBalance: brl('10.00'),
      attempts: 7,
      nextAttemptAt: T1,
    };

    const tx = WagerTransaction.rehydrate(state);

    expect(tx).toMatchObject({
      kind: WagerTransactionKind.Opening,
      correlationId: 'request-1',
      status: WagerTransactionStatus.PendingReference,
      referenceTransactionId: 'reference-1',
      failureCode: FailureCode.ReferenceNotFound,
      processedAt: T1,
      attempts: 7,
      nextAttemptAt: T1,
    });
    expect(tx.money.isZero()).toBe(true);
    expect(tx.observedBalance?.toJSON()).toEqual({ amount: '10.00', currency: 'BRL' });
  });
});

describe('WagerTransaction valid transitions', () => {
  it('PENDING -> PROCESSED stores the reference link, the observed balance and the time', () => {
    const tx = create(WagerTransactionKind.Refund);

    tx.markProcessed('reference-1', brl('100.00'), T1);

    expect(tx.status).toBe(WagerTransactionStatus.Processed);
    expect(tx.referenceTransactionId).toBe('reference-1');
    expect(tx.observedBalance?.toJSON()).toEqual({ amount: '100.00', currency: 'BRL' });
    expect(tx.processedAt).toEqual(T1);
    expect(tx.failureCode).toBeUndefined();
    expect(tx.isTerminal()).toBe(true);
  });

  it('PENDING -> REJECTED stores the failure code, the observed balance and the time', () => {
    const tx = create(WagerTransactionKind.Bet);

    tx.reject(FailureCode.InsufficientFunds, brl('10.00'), T1);

    expect(tx.status).toBe(WagerTransactionStatus.Rejected);
    expect(tx.failureCode).toBe(FailureCode.InsufficientFunds);
    expect(tx.observedBalance?.toJSON()).toEqual({ amount: '10.00', currency: 'BRL' });
    expect(tx.processedAt).toEqual(T1);
    expect(tx.isTerminal()).toBe(true);
  });

  it('PENDING -> REJECTED accepts a rejection without an observed balance', () => {
    const tx = create(WagerTransactionKind.Bet);

    tx.reject(FailureCode.PlayerMismatch, undefined, T1);

    expect(tx.status).toBe(WagerTransactionStatus.Rejected);
    expect(tx.observedBalance).toBeUndefined();
  });

  it('PENDING -> PENDING_REFERENCE schedules the first attempt', () => {
    const tx = create(WagerTransactionKind.Refund);

    tx.markPendingReference(T0);

    expect(tx.status).toBe(WagerTransactionStatus.PendingReference);
    expect(tx.isTerminal()).toBe(false);
    expect(tx.processedAt).toBeUndefined();
  });

  it('PENDING -> FAILED stores the infrastructure code and the time, with no balance', () => {
    const tx = create(WagerTransactionKind.Bet);

    tx.fail(FailureCode.InfrastructureFailure, T1);

    expect(tx.status).toBe(WagerTransactionStatus.Failed);
    expect(tx.failureCode).toBe(FailureCode.InfrastructureFailure);
    expect(tx.processedAt).toEqual(T1);
    expect(tx.observedBalance).toBeUndefined();
    expect(tx.isTerminal()).toBe(true);
  });

  it('PENDING_REFERENCE -> PROCESSED', () => {
    const tx = pendingReferenceRefund();

    tx.markProcessed('reference-1', brl('100.00'), T1);

    expect(tx.status).toBe(WagerTransactionStatus.Processed);
    expect(tx.referenceTransactionId).toBe('reference-1');
  });

  it('PENDING_REFERENCE -> REJECTED', () => {
    const tx = pendingReferenceRefund();

    tx.reject(FailureCode.ReferenceNotFound, undefined, T1);

    expect(tx.status).toBe(WagerTransactionStatus.Rejected);
    expect(tx.failureCode).toBe(FailureCode.ReferenceNotFound);
  });

  it('PENDING_REFERENCE -> FAILED', () => {
    const tx = pendingReferenceRefund();

    tx.fail(FailureCode.InfrastructureFailure, T1);

    expect(tx.status).toBe(WagerTransactionStatus.Failed);
  });

  it('PENDING_REFERENCE -> PENDING_REFERENCE with a new attempt scheduled', () => {
    const tx = pendingReferenceRefund();

    tx.scheduleReferenceRetry(T1);

    expect(tx.status).toBe(WagerTransactionStatus.PendingReference);
    expect(tx.attempts).toBe(1);
  });
});

describe('WagerTransaction invalid transitions', () => {
  // A REFUND has a reference, so every argument below is valid: only the status can fail.
  const terminalTransactions: [string, () => WagerTransaction][] = [
    [
      'PROCESSED',
      () => {
        const tx = create(WagerTransactionKind.Refund);
        tx.markProcessed('reference-1', brl('100.00'), T1);
        return tx;
      },
    ],
    [
      'REJECTED',
      () => {
        const tx = create(WagerTransactionKind.Refund);
        tx.reject(FailureCode.ReferenceNotProcessed, brl('75.00'), T1);
        return tx;
      },
    ],
    [
      'FAILED',
      () => {
        const tx = create(WagerTransactionKind.Refund);
        tx.fail(FailureCode.InfrastructureFailure, T1);
        return tx;
      },
    ],
  ];

  const transitions: [string, (tx: WagerTransaction) => void][] = [
    ['markProcessed', (tx) => tx.markProcessed('reference-2', brl('50.00'), T1)],
    ['markPendingReference', (tx) => tx.markPendingReference(T1)],
    ['scheduleReferenceRetry', (tx) => tx.scheduleReferenceRetry(T1)],
    ['reject', (tx) => tx.reject(FailureCode.ReferenceMismatch, brl('50.00'), T1)],
    ['fail', (tx) => tx.fail(FailureCode.InfrastructureFailure, T1)],
  ];

  const cases = terminalTransactions.flatMap(([status, build]) =>
    transitions.map(([method, transition]) => [status, method, build, transition] as const),
  );

  it.each(cases)('%s refuses %s and stays unchanged', (_status, _method, build, transition) => {
    const tx = build();
    expectUnchangedAfterThrow(tx, () => transition(tx), InvalidTransactionStateError);
  });

  it('PENDING_REFERENCE refuses markPendingReference again', () => {
    const tx = pendingReferenceRefund();
    expectUnchangedAfterThrow(tx, () => tx.markPendingReference(T1), InvalidTransactionStateError);
  });

  it('PENDING refuses scheduleReferenceRetry', () => {
    const tx = create(WagerTransactionKind.Refund);
    expectUnchangedAfterThrow(
      tx,
      () => tx.scheduleReferenceRetry(T1),
      InvalidTransactionStateError,
    );
  });
});

describe('WagerTransaction transition arguments', () => {
  it.each([WagerTransactionKind.Refund, WagerTransactionKind.Rollback])(
    'markProcessed refuses a %s without the resolved reference id',
    (kind) => {
      const tx = create(kind);
      expectUnchangedAfterThrow(
        tx,
        () => tx.markProcessed(undefined, brl('100.00'), T1),
        InvalidWagerTransactionError,
      );
    },
  );

  it('markProcessed refuses a WIN that declared a reference but gets no reference id', () => {
    const tx = create(WagerTransactionKind.Win, { referenceExternalTransactionId: 'bet-1' });
    expectUnchangedAfterThrow(
      tx,
      () => tx.markProcessed(undefined, brl('100.00'), T1),
      InvalidWagerTransactionError,
    );
  });

  it('markProcessed refuses a reference id on a transaction without a reference', () => {
    const tx = create(WagerTransactionKind.Bet);
    expectUnchangedAfterThrow(
      tx,
      () => tx.markProcessed('reference-1', brl('100.00'), T1),
      InvalidWagerTransactionError,
    );
  });

  it('markPendingReference refuses a transaction without a reference', () => {
    const tx = create(WagerTransactionKind.Win);
    expectUnchangedAfterThrow(tx, () => tx.markPendingReference(T0), InvalidWagerTransactionError);
  });

  it('markProcessed refuses a negative observed balance', () => {
    const tx = create(WagerTransactionKind.Bet);
    expectUnchangedAfterThrow(
      tx,
      () => tx.markProcessed(undefined, brl('10.00').negate(), T1),
      InvalidWagerTransactionError,
    );
    expect(tx.status).toBe(WagerTransactionStatus.Pending);
  });

  it('reject refuses a negative observed balance', () => {
    const tx = create(WagerTransactionKind.Bet);
    expectUnchangedAfterThrow(
      tx,
      () => tx.reject(FailureCode.InsufficientFunds, brl('0.01').negate(), T1),
      InvalidWagerTransactionError,
    );
    expect(tx.status).toBe(WagerTransactionStatus.Pending);
  });

  it('markProcessed and reject accept a zero observed balance', () => {
    const processed = create(WagerTransactionKind.Bet);
    const rejected = create(WagerTransactionKind.Bet);

    processed.markProcessed(undefined, brl('0.00'), T1);
    rejected.reject(FailureCode.InsufficientFunds, brl('0.00'), T1);

    expect(processed.status).toBe(WagerTransactionStatus.Processed);
    expect(rejected.status).toBe(WagerTransactionStatus.Rejected);
  });

  it('reject refuses INFRASTRUCTURE_FAILURE, which belongs to fail()', () => {
    const tx = create(WagerTransactionKind.Bet);
    expectUnchangedAfterThrow(
      tx,
      () => tx.reject(FailureCode.InfrastructureFailure, undefined, T1),
      InvalidWagerTransactionError,
    );
  });

  it.each(Object.values(FailureCode).filter((code) => !isInfrastructureFailure(code)))(
    'fail refuses the business code %s, which belongs to reject()',
    (code) => {
      const tx = create(WagerTransactionKind.Bet);
      expectUnchangedAfterThrow(tx, () => tx.fail(code, T1), InvalidWagerTransactionError);
    },
  );
});

describe('WagerTransaction pending reference retries', () => {
  it('markPendingReference sets attempts to 0 and the next attempt 1 s later', () => {
    const tx = pendingReferenceRefund();

    expect(tx.attempts).toBe(0);
    expect(tx.nextAttemptAt).toEqual(new Date(T0.getTime() + 1_000));
  });

  it('each retry doubles the delay: 2 s, 4 s, 8 s', () => {
    const tx = pendingReferenceRefund();
    const delays: number[] = [];

    for (let i = 0; i < 3; i++) {
      tx.scheduleReferenceRetry(T1);
      delays.push((tx.nextAttemptAt?.getTime() ?? Number.NaN) - T1.getTime());
    }

    expect(delays).toEqual([2_000, 4_000, 8_000]);
    expect(tx.attempts).toBe(3);
  });

  it('caps the delay at 5 minutes', () => {
    const tx = pendingReferenceRefund();

    for (let i = 0; i < 20; i++) {
      tx.scheduleReferenceRetry(T1);
    }

    expect(tx.nextAttemptAt).toEqual(new Date(T1.getTime() + 300_000));
  });

  it('is due only from nextAttemptAt on', () => {
    const tx = pendingReferenceRefund();
    const due = new Date(T0.getTime() + 1_000);

    expect(tx.isReferenceRetryDue(new Date(due.getTime() - 1))).toBe(false);
    expect(tx.isReferenceRetryDue(due)).toBe(true);
    expect(tx.isReferenceRetryDue(new Date(due.getTime() + 1))).toBe(true);
  });

  it('is never due outside PENDING_REFERENCE', () => {
    const later = new Date(T0.getTime() + 3_600_000);
    const pending = create(WagerTransactionKind.Refund);
    const resolved = pendingReferenceRefund();
    resolved.markProcessed('reference-1', brl('100.00'), T1);

    expect(pending.isReferenceRetryDue(later)).toBe(false);
    expect(resolved.isReferenceRetryDue(later)).toBe(false);
  });

  it('is exhausted once attempts reach the configured limit', () => {
    const tx = pendingReferenceRefund();
    const exhausted: boolean[] = [tx.hasExhaustedReferenceAttempts(3)];

    for (let i = 0; i < 3; i++) {
      tx.scheduleReferenceRetry(T1);
      exhausted.push(tx.hasExhaustedReferenceAttempts(3));
    }

    expect(exhausted).toEqual([false, false, false, true]);
  });

  it.each([
    ['markProcessed', (tx: WagerTransaction) => tx.markProcessed('reference-1', brl('1.00'), T1)],
    ['reject', (tx: WagerTransaction) => tx.reject(FailureCode.ReferenceNotFound, undefined, T1)],
    ['fail', (tx: WagerTransaction) => tx.fail(FailureCode.InfrastructureFailure, T1)],
  ])('%s clears nextAttemptAt and keeps the attempt count', (_method, transition) => {
    const tx = pendingReferenceRefund();
    tx.scheduleReferenceRetry(T1);

    transition(tx);

    expect(tx.nextAttemptAt).toBeUndefined();
    expect(tx.attempts).toBe(1);
  });
});

describe('BET rules', () => {
  it('refuses a reference', () => {
    expect(() =>
      create(WagerTransactionKind.Bet, { referenceExternalTransactionId: 'bet-0' }),
    ).toThrow(InvalidWagerTransactionError);
  });

  it('debits the wallet', () => {
    const tx = create(WagerTransactionKind.Bet);

    expect(tx.affectsBalance()).toBe(true);
    expect(tx.requiresReference()).toBe(false);
    expect(tx.ledgerDirectionFor()).toBe(LedgerDirection.Debit);
  });

  it('is rejected with INSUFFICIENT_FUNDS when the balance is short', () => {
    expect(create(WagerTransactionKind.Bet).insufficientFundsFailureCode()).toBe(
      FailureCode.InsufficientFunds,
    );
  });
});

describe('WIN rules', () => {
  it('accepts an optional reference', () => {
    expect(create(WagerTransactionKind.Win).referenceExternalTransactionId).toBeUndefined();
    expect(
      create(WagerTransactionKind.Win, { referenceExternalTransactionId: 'bet-1' })
        .referenceExternalTransactionId,
    ).toBe('bet-1');
  });

  it('credits the wallet, with or without a reference', () => {
    const tx = create(WagerTransactionKind.Win, { referenceExternalTransactionId: 'bet-1' });

    expect(tx.affectsBalance()).toBe(true);
    expect(tx.requiresReference()).toBe(false);
    expect(tx.ledgerDirectionFor()).toBe(LedgerDirection.Credit);
    expect(tx.ledgerDirectionFor(processedReference(WagerTransactionKind.Bet))).toBe(
      LedgerDirection.Credit,
    );
  });

  it('uses INSUFFICIENT_FUNDS as its insufficient-funds code', () => {
    expect(create(WagerTransactionKind.Win).insufficientFundsFailureCode()).toBe(
      FailureCode.InsufficientFunds,
    );
  });
});

describe('LOSS rules', () => {
  it('accepts an optional reference', () => {
    expect(create(WagerTransactionKind.Loss).referenceExternalTransactionId).toBeUndefined();
    expect(
      create(WagerTransactionKind.Loss, { referenceExternalTransactionId: 'bet-1' })
        .referenceExternalTransactionId,
    ).toBe('bet-1');
  });

  it('never touches the balance, so asking for its direction is a programming error', () => {
    const tx = create(WagerTransactionKind.Loss);

    expect(tx.affectsBalance()).toBe(false);
    expect(tx.requiresReference()).toBe(false);
    expect(() => tx.ledgerDirectionFor()).toThrow(InvalidWagerTransactionError);
  });

  it('is still processed with the observed balance', () => {
    const tx = create(WagerTransactionKind.Loss);

    tx.markProcessed(undefined, brl('975.00'), T1);

    expect(tx.status).toBe(WagerTransactionStatus.Processed);
    expect(tx.observedBalance?.toJSON()).toEqual({ amount: '975.00', currency: 'BRL' });
  });
});

describe('REFUND rules', () => {
  it('requires a reference', () => {
    expect(() =>
      create(WagerTransactionKind.Refund, { referenceExternalTransactionId: undefined }),
    ).toThrow(InvalidWagerTransactionError);
  });

  it('credits the wallet', () => {
    const tx = create(WagerTransactionKind.Refund);

    expect(tx.affectsBalance()).toBe(true);
    expect(tx.requiresReference()).toBe(true);
    expect(tx.ledgerDirectionFor(processedReference(WagerTransactionKind.Bet))).toBe(
      LedgerDirection.Credit,
    );
  });

  it('uses INSUFFICIENT_FUNDS as its insufficient-funds code', () => {
    expect(create(WagerTransactionKind.Refund).insufficientFundsFailureCode()).toBe(
      FailureCode.InsufficientFunds,
    );
  });
});

describe('ROLLBACK rules', () => {
  it('requires a reference', () => {
    expect(() =>
      create(WagerTransactionKind.Rollback, { referenceExternalTransactionId: undefined }),
    ).toThrow(InvalidWagerTransactionError);
  });

  it('affects the balance and requires a reference', () => {
    const tx = create(WagerTransactionKind.Rollback);

    expect(tx.affectsBalance()).toBe(true);
    expect(tx.requiresReference()).toBe(true);
  });

  it.each([
    [WagerTransactionKind.Bet, LedgerDirection.Credit],
    [WagerTransactionKind.Win, LedgerDirection.Debit],
    [WagerTransactionKind.Refund, LedgerDirection.Debit],
  ])('inverts the direction of a %s reference to %s', (referenceKind, direction) => {
    const tx = create(WagerTransactionKind.Rollback);

    expect(tx.ledgerDirectionFor(processedReference(referenceKind))).toBe(direction);
  });

  it.each([WagerTransactionKind.Opening, WagerTransactionKind.Loss, WagerTransactionKind.Rollback])(
    'has no direction against a %s reference',
    (referenceKind) => {
      const tx = create(WagerTransactionKind.Rollback);

      expect(() => tx.ledgerDirectionFor(processedReference(referenceKind))).toThrow(
        InvalidWagerTransactionError,
      );
    },
  );

  it('has no direction without its reference', () => {
    expect(() => create(WagerTransactionKind.Rollback).ledgerDirectionFor()).toThrow(
      InvalidWagerTransactionError,
    );
  });

  it('uses REVERSAL_INSUFFICIENT_FUNDS, distinct from a bet without balance (rule 9)', () => {
    const code = create(WagerTransactionKind.Rollback).insufficientFundsFailureCode();

    expect(code).toBe(FailureCode.ReversalInsufficientFunds);
    expect(code).not.toBe(FailureCode.InsufficientFunds);
  });
});

describe('WagerTransaction.systemAccountFor', () => {
  function opening(): WagerTransaction {
    return WagerTransaction.createOpening({
      id: 'opening-1',
      walletId: 'wallet-1',
      playerId: 'player-1',
      money: brl('100.00'),
      payloadHash: HASH,
      at: T0,
    });
  }

  // Every movement: the wallet direction and the house account on the other side. A reversal goes
  // back through the account the money left from.
  it.each([
    ['OPENING', opening, undefined, LedgerDirection.Credit, SystemAccount.Funding],
    [
      'BET',
      () => create(WagerTransactionKind.Bet),
      undefined,
      LedgerDirection.Debit,
      SystemAccount.Stakes,
    ],
    [
      'WIN',
      () => create(WagerTransactionKind.Win),
      undefined,
      LedgerDirection.Credit,
      SystemAccount.Payouts,
    ],
    [
      'REFUND of a BET',
      () => create(WagerTransactionKind.Refund),
      WagerTransactionKind.Bet,
      LedgerDirection.Credit,
      SystemAccount.Stakes,
    ],
    [
      'ROLLBACK of a BET',
      () => create(WagerTransactionKind.Rollback),
      WagerTransactionKind.Bet,
      LedgerDirection.Credit,
      SystemAccount.Stakes,
    ],
    [
      'ROLLBACK of a REFUND',
      () => create(WagerTransactionKind.Rollback),
      WagerTransactionKind.Refund,
      LedgerDirection.Debit,
      SystemAccount.Stakes,
    ],
    [
      'ROLLBACK of a WIN',
      () => create(WagerTransactionKind.Rollback),
      WagerTransactionKind.Win,
      LedgerDirection.Debit,
      SystemAccount.Payouts,
    ],
  ] as const)(
    '%s: the wallet moves %s and the house account is %s',
    (_label, build, referenceKind, direction, account) => {
      const tx = build();
      const reference = referenceKind === undefined ? undefined : processedReference(referenceKind);

      expect(tx.ledgerDirectionFor(reference)).toBe(direction);
      expect(tx.systemAccountFor(reference)).toBe(account);
    },
  );

  it('gives WIN the account of prizes whether or not it names its bet', () => {
    const tx = create(WagerTransactionKind.Win, { referenceExternalTransactionId: 'bet-1' });

    expect(tx.systemAccountFor()).toBe(SystemAccount.Payouts);
    expect(tx.systemAccountFor(processedReference(WagerTransactionKind.Bet))).toBe(
      SystemAccount.Payouts,
    );
  });

  it('gives LOSS no account: it never touches the balance', () => {
    expect(() => create(WagerTransactionKind.Loss).systemAccountFor()).toThrow(
      InvalidWagerTransactionError,
    );
  });

  it.each([WagerTransactionKind.Opening, WagerTransactionKind.Loss, WagerTransactionKind.Rollback])(
    'gives a ROLLBACK of a %s no account',
    (referenceKind) => {
      const tx = create(WagerTransactionKind.Rollback);

      expect(() => tx.systemAccountFor(processedReference(referenceKind))).toThrow(
        InvalidWagerTransactionError,
      );
    },
  );

  it('gives a ROLLBACK without its reference no account', () => {
    expect(() => create(WagerTransactionKind.Rollback).systemAccountFor()).toThrow(
      InvalidWagerTransactionError,
    );
  });
});

describe('WagerTransaction currency conflict', () => {
  it('markProcessed refuses an observed balance in another currency', () => {
    const tx = create(WagerTransactionKind.Bet);

    expectUnchangedAfterThrow(
      tx,
      () => tx.markProcessed(undefined, usd('100.00'), T1),
      CurrencyMismatchError,
    );
  });

  it('reject records a CURRENCY_MISMATCH with the balance in the wallet currency', () => {
    const tx = create(WagerTransactionKind.Bet, { money: usd('25.00') });

    tx.reject(FailureCode.CurrencyMismatch, brl('1000.00'), T1);

    expect(tx.failureCode).toBe(FailureCode.CurrencyMismatch);
    expect(tx.observedBalance?.toJSON()).toEqual({ amount: '1000.00', currency: 'BRL' });
  });
});

describe('WagerTransaction idempotency key with a divergent payload', () => {
  it('matches only the exact stored payload hash', () => {
    const tx = create(WagerTransactionKind.Bet);

    expect(tx.matchesPayload(HASH)).toBe(true);
    expect(tx.matchesPayload('b'.repeat(64))).toBe(false);
    expect(tx.matchesPayload(HASH.toUpperCase())).toBe(false);
    expect(tx.matchesPayload('')).toBe(false);
  });
});

describe('FailureCode', () => {
  it('has exactly the documented codes', () => {
    const values: string[] = Object.values(FailureCode);
    expect(values.sort()).toEqual([
      'BALANCE_LIMIT_EXCEEDED',
      'CURRENCY_MISMATCH',
      'INFRASTRUCTURE_FAILURE',
      'INSUFFICIENT_FUNDS',
      'PLAYER_MISMATCH',
      'REFERENCE_ALREADY_REVERSED',
      'REFERENCE_ALREADY_SETTLED',
      'REFERENCE_AMOUNT_MISMATCH',
      'REFERENCE_KIND_NOT_ALLOWED',
      'REFERENCE_MISMATCH',
      'REFERENCE_NOT_FOUND',
      'REFERENCE_NOT_PROCESSED',
      'REVERSAL_INSUFFICIENT_FUNDS',
    ]);
  });

  it('treats only INFRASTRUCTURE_FAILURE as an infrastructure failure', () => {
    const infrastructure = Object.values(FailureCode).filter(isInfrastructureFailure);
    expect(infrastructure).toEqual([FailureCode.InfrastructureFailure]);
  });

  it('records BALANCE_LIMIT_EXCEEDED as a business rejection with the balance observed', () => {
    const tx = create(WagerTransactionKind.Win);

    tx.reject(FailureCode.BalanceLimitExceeded, brl('99999999999999999.99'), T1);

    expect(tx.status).toBe(WagerTransactionStatus.Rejected);
    expect(tx.failureCode).toBe(FailureCode.BalanceLimitExceeded);
    expect(tx.observedBalance?.toJSON().amount).toBe('99999999999999999.99');
    expect(() =>
      create(WagerTransactionKind.Win).fail(FailureCode.BalanceLimitExceeded, T1),
    ).toThrow(InvalidWagerTransactionError);
  });
});
