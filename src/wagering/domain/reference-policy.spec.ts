import { describe, expect, it } from 'bun:test';
import { Money } from '../../shared/money.ts';
import { FailureCode } from './failure-code.ts';
import { evaluateReference, type ReferenceDecision } from './reference-policy.ts';
import {
  type CreateWagerTransactionProps,
  WagerTransaction,
  type WagerTransactionState,
} from './wager-transaction.ts';
import { WagerTransactionKind } from './wager-transaction-kind.ts';
import { WagerTransactionStatus } from './wager-transaction-status.ts';

const T0 = new Date('2026-11-26T12:00:00.000Z');

const ACCEPT: ReferenceDecision = { outcome: 'ACCEPT' };
const WAIT: ReferenceDecision = { outcome: 'WAIT' };

function rejected(failureCode: FailureCode): ReferenceDecision {
  return { outcome: 'REJECT', failureCode };
}

function brl(amount: string): Money {
  return Money.from({ amount, currency: 'BRL' });
}

const shared = {
  providerId: 'provider-a',
  walletId: 'wallet-1',
  playerId: 'player-1',
  roundId: 'round-987',
  gameId: 'fortune-chimp',
  payloadHash: 'a'.repeat(64),
  createdAt: T0,
};

/** The transaction under evaluation, built through create() like a real request. */
function request(
  kind: WagerTransactionKind,
  overrides: Partial<CreateWagerTransactionProps> = {},
): WagerTransaction {
  return WagerTransaction.create({
    ...shared,
    id: 'tx-2',
    externalTransactionId: 'transaction-2',
    idempotencyKey: 'provider-a:transaction-2',
    kind,
    money: brl('25.00'),
    referenceExternalTransactionId: 'transaction-1',
    ...overrides,
  });
}

/** The stored transaction found by (providerId, referenceExternalTransactionId). */
function stored(
  kind: WagerTransactionKind,
  overrides: Partial<WagerTransactionState> = {},
): WagerTransaction {
  return WagerTransaction.rehydrate({
    ...shared,
    id: 'tx-1',
    externalTransactionId: 'transaction-1',
    idempotencyKey: 'provider-a:transaction-1',
    kind,
    money: brl('25.00'),
    status: WagerTransactionStatus.Processed,
    processedAt: T0,
    observedBalance: brl('975.00'),
    attempts: 0,
    ...overrides,
  });
}

const ALL_KINDS = Object.values(WagerTransactionKind);
const REFERENCING_KINDS = [
  WagerTransactionKind.Win,
  WagerTransactionKind.Loss,
  WagerTransactionKind.Refund,
  WagerTransactionKind.Rollback,
];
const REVERSALS = [WagerTransactionKind.Refund, WagerTransactionKind.Rollback];

describe('evaluateReference, step by step', () => {
  it('1. accepts a transaction without a reference', () => {
    expect(
      evaluateReference(
        request(WagerTransactionKind.Bet, { referenceExternalTransactionId: undefined }),
        undefined,
        false,
      ),
    ).toEqual(ACCEPT);
    expect(
      evaluateReference(
        request(WagerTransactionKind.Win, { referenceExternalTransactionId: undefined }),
        undefined,
        false,
      ),
    ).toEqual(ACCEPT);
  });

  it.each(REFERENCING_KINDS)(
    '2. a %s waits while its reference has not arrived (rule 8)',
    (kind) => {
      expect(evaluateReference(request(kind), undefined, false)).toEqual(WAIT);
    },
  );

  it.each([
    ['externalTransactionId', { externalTransactionId: 'transaction-other' }],
    ['provider', { providerId: 'provider-b' }],
    ['player', { playerId: 'player-2' }],
    ['wallet', { walletId: 'wallet-2' }],
    ['round', { roundId: 'round-other' }],
  ])('3. rejects a reference with another %s as REFERENCE_MISMATCH', (_field, overrides) => {
    expect(
      evaluateReference(
        request(WagerTransactionKind.Refund),
        stored(WagerTransactionKind.Bet, overrides),
        false,
      ),
    ).toEqual(rejected(FailureCode.ReferenceMismatch));
  });

  it('3. ignores the game: rule 2 lists provider, player, wallet, currency and round only', () => {
    expect(
      evaluateReference(
        request(WagerTransactionKind.Refund),
        stored(WagerTransactionKind.Bet, { gameId: 'other-game' }),
        false,
      ),
    ).toEqual(ACCEPT);
  });

  it('4. rejects a reference in another currency as CURRENCY_MISMATCH', () => {
    const reference = stored(WagerTransactionKind.Bet, {
      money: Money.from({ amount: '25.00', currency: 'USD' }),
    });

    expect(evaluateReference(request(WagerTransactionKind.Refund), reference, false)).toEqual(
      rejected(FailureCode.CurrencyMismatch),
    );
  });

  it('5. rejects a kind that may not be referenced as REFERENCE_KIND_NOT_ALLOWED', () => {
    expect(
      evaluateReference(
        request(WagerTransactionKind.Refund),
        stored(WagerTransactionKind.Win),
        false,
      ),
    ).toEqual(rejected(FailureCode.ReferenceKindNotAllowed));
  });

  it.each(REVERSALS)('6. rejects a %s with another amount as REFERENCE_AMOUNT_MISMATCH', (kind) => {
    const tx = request(kind, { money: brl('24.99') });

    expect(evaluateReference(tx, stored(WagerTransactionKind.Bet), false)).toEqual(
      rejected(FailureCode.ReferenceAmountMismatch),
    );
  });

  it.each(REVERSALS)('6. compares amounts by value, not by instance, for a %s', (kind) => {
    const tx = request(kind, { money: brl('25.50').subtract(brl('0.50')) });

    expect(evaluateReference(tx, stored(WagerTransactionKind.Bet), false)).toEqual(ACCEPT);
  });

  it.each([WagerTransactionKind.Win, WagerTransactionKind.Loss])(
    '6. lets a %s carry any amount',
    (kind) => {
      const tx = request(kind, { money: brl('500.00') });

      expect(evaluateReference(tx, stored(WagerTransactionKind.Bet), false)).toEqual(ACCEPT);
    },
  );

  it.each([
    WagerTransactionKind.Refund,
    WagerTransactionKind.Rollback,
    WagerTransactionKind.Win,
    WagerTransactionKind.Loss,
  ])('7. a %s waits while its reference is PENDING or PENDING_REFERENCE', (kind) => {
    for (const status of [
      WagerTransactionStatus.Pending,
      WagerTransactionStatus.PendingReference,
    ]) {
      const reference = stored(WagerTransactionKind.Bet, { status, processedAt: undefined });
      expect(evaluateReference(request(kind), reference, false)).toEqual(WAIT);
    }
  });

  it.each([WagerTransactionStatus.Rejected, WagerTransactionStatus.Failed])(
    '7. rejects a %s reference as REFERENCE_NOT_PROCESSED',
    (status) => {
      const reference = stored(WagerTransactionKind.Bet, { status });

      expect(evaluateReference(request(WagerTransactionKind.Refund), reference, false)).toEqual(
        rejected(FailureCode.ReferenceNotProcessed),
      );
    },
  );

  it.each(REVERSALS)(
    '8. rejects a %s of an already reversed reference as REFERENCE_ALREADY_REVERSED',
    (kind) => {
      expect(evaluateReference(request(kind), stored(WagerTransactionKind.Bet), true)).toEqual(
        rejected(FailureCode.ReferenceAlreadyReversed),
      );
    },
  );

  it.each([WagerTransactionKind.Win, WagerTransactionKind.Loss])(
    '8. rejects a %s that settles an already reversed BET as REFERENCE_ALREADY_REVERSED',
    (kind) => {
      expect(evaluateReference(request(kind), stored(WagerTransactionKind.Bet), true)).toEqual(
        rejected(FailureCode.ReferenceAlreadyReversed),
      );
    },
  );

  it.each(REFERENCING_KINDS)(
    '9. accepts a %s against a valid, processed, unreversed BET',
    (kind) => {
      expect(evaluateReference(request(kind), stored(WagerTransactionKind.Bet), false)).toEqual(
        ACCEPT,
      );
    },
  );
});

describe('evaluateReference allowed reference kinds', () => {
  const allowed: Record<string, WagerTransactionKind[]> = {
    [WagerTransactionKind.Win]: [WagerTransactionKind.Bet],
    [WagerTransactionKind.Loss]: [WagerTransactionKind.Bet],
    [WagerTransactionKind.Refund]: [WagerTransactionKind.Bet],
    [WagerTransactionKind.Rollback]: [
      WagerTransactionKind.Bet,
      WagerTransactionKind.Win,
      WagerTransactionKind.Refund,
    ],
  };

  const cases = REFERENCING_KINDS.flatMap((kind) =>
    ALL_KINDS.map((referenceKind) => {
      const isAllowed = allowed[kind]?.includes(referenceKind) ?? false;
      return [kind, isAllowed ? 'may' : 'may not', referenceKind, isAllowed] as const;
    }),
  );

  it.each(cases)('%s %s reference %s', (kind, _verb, referenceKind, isAllowed) => {
    const decision = evaluateReference(request(kind), stored(referenceKind), false);

    expect(decision).toEqual(isAllowed ? ACCEPT : rejected(FailureCode.ReferenceKindNotAllowed));
  });
});

describe('evaluateReference check order: immutable facts first, reference status last', () => {
  it('a mismatched reference that is also not processed is a REFERENCE_MISMATCH', () => {
    const reference = stored(WagerTransactionKind.Bet, {
      playerId: 'player-2',
      status: WagerTransactionStatus.Rejected,
    });

    expect(evaluateReference(request(WagerTransactionKind.Refund), reference, false)).toEqual(
      rejected(FailureCode.ReferenceMismatch),
    );
  });

  it('a mismatched reference that is still pending is rejected, not waited for', () => {
    const reference = stored(WagerTransactionKind.Bet, {
      walletId: 'wallet-2',
      status: WagerTransactionStatus.Pending,
    });

    expect(evaluateReference(request(WagerTransactionKind.Refund), reference, false)).toEqual(
      rejected(FailureCode.ReferenceMismatch),
    );
  });

  it('a mismatched reference in another currency is a REFERENCE_MISMATCH', () => {
    const reference = stored(WagerTransactionKind.Bet, {
      roundId: 'round-other',
      money: Money.from({ amount: '25.00', currency: 'USD' }),
    });

    expect(evaluateReference(request(WagerTransactionKind.Refund), reference, false)).toEqual(
      rejected(FailureCode.ReferenceMismatch),
    );
  });

  it('another currency on a kind that is not allowed is a CURRENCY_MISMATCH', () => {
    const reference = stored(WagerTransactionKind.Win, {
      money: Money.from({ amount: '25.00', currency: 'USD' }),
    });

    expect(evaluateReference(request(WagerTransactionKind.Refund), reference, false)).toEqual(
      rejected(FailureCode.CurrencyMismatch),
    );
  });

  it('a kind that is not allowed with another amount is a REFERENCE_KIND_NOT_ALLOWED', () => {
    const tx = request(WagerTransactionKind.Refund, { money: brl('1.00') });

    expect(evaluateReference(tx, stored(WagerTransactionKind.Win), false)).toEqual(
      rejected(FailureCode.ReferenceKindNotAllowed),
    );
  });

  it('a kind that is not allowed is rejected even while the reference is pending', () => {
    const reference = stored(WagerTransactionKind.Loss, {
      status: WagerTransactionStatus.PendingReference,
    });

    expect(evaluateReference(request(WagerTransactionKind.Rollback), reference, false)).toEqual(
      rejected(FailureCode.ReferenceKindNotAllowed),
    );
  });

  it('a wrong amount against a pending reference is a REFERENCE_AMOUNT_MISMATCH, not a WAIT', () => {
    const tx = request(WagerTransactionKind.Refund, { money: brl('30.00') });
    const reference = stored(WagerTransactionKind.Bet, { status: WagerTransactionStatus.Pending });

    expect(evaluateReference(tx, reference, false)).toEqual(
      rejected(FailureCode.ReferenceAmountMismatch),
    );
  });

  it('a wrong amount against a rejected reference is a REFERENCE_AMOUNT_MISMATCH', () => {
    const tx = request(WagerTransactionKind.Rollback, { money: brl('30.00') });
    const reference = stored(WagerTransactionKind.Bet, { status: WagerTransactionStatus.Rejected });

    expect(evaluateReference(tx, reference, false)).toEqual(
      rejected(FailureCode.ReferenceAmountMismatch),
    );
  });

  it.each(REFERENCING_KINDS)(
    'a %s against a valid reference that is still pending is a WAIT, even if already reversed',
    (kind) => {
      const reference = stored(WagerTransactionKind.Bet, {
        status: WagerTransactionStatus.PendingReference,
      });

      expect(evaluateReference(request(kind), reference, true)).toEqual(WAIT);
    },
  );

  it.each([WagerTransactionKind.Win, WagerTransactionKind.Loss])(
    'a %s over a mismatched reference that is already reversed is a REFERENCE_MISMATCH',
    (kind) => {
      const reference = stored(WagerTransactionKind.Bet, { roundId: 'round-other' });

      expect(evaluateReference(request(kind), reference, true)).toEqual(
        rejected(FailureCode.ReferenceMismatch),
      );
    },
  );

  it.each([WagerTransactionKind.Win, WagerTransactionKind.Loss])(
    'a %s over a reference of a kind not allowed that is already reversed is a REFERENCE_KIND_NOT_ALLOWED',
    (kind) => {
      expect(evaluateReference(request(kind), stored(WagerTransactionKind.Refund), true)).toEqual(
        rejected(FailureCode.ReferenceKindNotAllowed),
      );
    },
  );

  it('a reference that is not processed and already reversed is a REFERENCE_NOT_PROCESSED', () => {
    const reference = stored(WagerTransactionKind.Bet, { status: WagerTransactionStatus.Failed });

    expect(evaluateReference(request(WagerTransactionKind.Refund), reference, true)).toEqual(
      rejected(FailureCode.ReferenceNotProcessed),
    );
  });

  it('a transaction that references itself is rejected by kind and never waits on itself', () => {
    const self = request(WagerTransactionKind.Rollback, {
      externalTransactionId: 'transaction-1',
      referenceExternalTransactionId: 'transaction-1',
    });

    expect(evaluateReference(self, self, false)).toEqual(
      rejected(FailureCode.ReferenceKindNotAllowed),
    );
  });
});
