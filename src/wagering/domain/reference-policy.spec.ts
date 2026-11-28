import { describe, expect, it } from 'bun:test';
import { Money } from '../../shared/money.ts';
import { FailureCode } from './failure-code.ts';
import {
  evaluateReference,
  NO_SETTLEMENTS,
  type ReferenceDecision,
  type ReferenceFacts,
  type ReversalState,
} from './reference-policy.ts';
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

const NONE: ReferenceFacts = { reversal: 'NONE', settlements: NO_SETTLEMENTS };
const REVERSED: ReferenceFacts = { reversal: 'STANDING', settlements: NO_SETTLEMENTS };
const UNDONE: ReferenceFacts = { reversal: 'UNDONE', settlements: NO_SETTLEMENTS };
const WON: ReferenceFacts = { reversal: 'NONE', settlements: { win: true, loss: false } };
const LOST: ReferenceFacts = { reversal: 'NONE', settlements: { win: false, loss: true } };
const BOTH: ReferenceFacts = { reversal: 'NONE', settlements: { win: true, loss: true } };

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
        NONE,
      ),
    ).toEqual(ACCEPT);
    expect(
      evaluateReference(
        request(WagerTransactionKind.Win, { referenceExternalTransactionId: undefined }),
        undefined,
        NONE,
      ),
    ).toEqual(ACCEPT);
  });

  it.each(REFERENCING_KINDS)(
    '2. a %s waits while its reference has not arrived (rule 8)',
    (kind) => {
      expect(evaluateReference(request(kind), undefined, NONE)).toEqual(WAIT);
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
        NONE,
      ),
    ).toEqual(rejected(FailureCode.ReferenceMismatch));
  });

  it('3. ignores the game: rule 2 lists provider, player, wallet, currency and round only', () => {
    expect(
      evaluateReference(
        request(WagerTransactionKind.Refund),
        stored(WagerTransactionKind.Bet, { gameId: 'other-game' }),
        NONE,
      ),
    ).toEqual(ACCEPT);
  });

  it('4. rejects a reference in another currency as CURRENCY_MISMATCH', () => {
    const reference = stored(WagerTransactionKind.Bet, {
      money: Money.from({ amount: '25.00', currency: 'USD' }),
    });

    expect(evaluateReference(request(WagerTransactionKind.Refund), reference, NONE)).toEqual(
      rejected(FailureCode.CurrencyMismatch),
    );
  });

  it('5. rejects a kind that may not be referenced as REFERENCE_KIND_NOT_ALLOWED', () => {
    expect(
      evaluateReference(
        request(WagerTransactionKind.Refund),
        stored(WagerTransactionKind.Win),
        NONE,
      ),
    ).toEqual(rejected(FailureCode.ReferenceKindNotAllowed));
  });

  it.each(REVERSALS)('6. rejects a %s with another amount as REFERENCE_AMOUNT_MISMATCH', (kind) => {
    const tx = request(kind, { money: brl('24.99') });

    expect(evaluateReference(tx, stored(WagerTransactionKind.Bet), NONE)).toEqual(
      rejected(FailureCode.ReferenceAmountMismatch),
    );
  });

  it.each(REVERSALS)('6. compares amounts by value, not by instance, for a %s', (kind) => {
    const tx = request(kind, { money: brl('25.50').subtract(brl('0.50')) });

    expect(evaluateReference(tx, stored(WagerTransactionKind.Bet), NONE)).toEqual(ACCEPT);
  });

  it.each([WagerTransactionKind.Win, WagerTransactionKind.Loss])(
    '6. lets a %s carry any amount',
    (kind) => {
      const tx = request(kind, { money: brl('500.00') });

      expect(evaluateReference(tx, stored(WagerTransactionKind.Bet), NONE)).toEqual(ACCEPT);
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
      expect(evaluateReference(request(kind), reference, NONE)).toEqual(WAIT);
    }
  });

  it.each([WagerTransactionStatus.Rejected, WagerTransactionStatus.Failed])(
    '7. rejects a %s reference as REFERENCE_NOT_PROCESSED',
    (status) => {
      const reference = stored(WagerTransactionKind.Bet, { status });

      expect(evaluateReference(request(WagerTransactionKind.Refund), reference, NONE)).toEqual(
        rejected(FailureCode.ReferenceNotProcessed),
      );
    },
  );

  it.each(REVERSALS)(
    '8. rejects a %s of an already reversed reference as REFERENCE_ALREADY_REVERSED',
    (kind) => {
      expect(evaluateReference(request(kind), stored(WagerTransactionKind.Bet), REVERSED)).toEqual(
        rejected(FailureCode.ReferenceAlreadyReversed),
      );
    },
  );

  it.each([WagerTransactionKind.Win, WagerTransactionKind.Loss])(
    '8. rejects a %s that settles an already reversed BET as REFERENCE_ALREADY_REVERSED',
    (kind) => {
      expect(evaluateReference(request(kind), stored(WagerTransactionKind.Bet), REVERSED)).toEqual(
        rejected(FailureCode.ReferenceAlreadyReversed),
      );
    },
  );

  it.each(REFERENCING_KINDS)(
    '9. accepts a %s against a valid, processed, unreversed BET',
    (kind) => {
      expect(evaluateReference(request(kind), stored(WagerTransactionKind.Bet), NONE)).toEqual(
        ACCEPT,
      );
    },
  );
});

describe('evaluateReference of a settled BET', () => {
  it.each([
    ['WIN', WON],
    ['LOSS', LOST],
  ] as const)('rejects a REFUND after a %s as REFERENCE_ALREADY_SETTLED', (_label, facts) => {
    expect(
      evaluateReference(
        request(WagerTransactionKind.Refund),
        stored(WagerTransactionKind.Bet),
        facts,
      ),
    ).toEqual(rejected(FailureCode.ReferenceAlreadySettled));
  });

  it('rejects a ROLLBACK of the BET after a WIN as REFERENCE_ALREADY_SETTLED', () => {
    expect(
      evaluateReference(
        request(WagerTransactionKind.Rollback),
        stored(WagerTransactionKind.Bet),
        WON,
      ),
    ).toEqual(rejected(FailureCode.ReferenceAlreadySettled));
  });

  it('accepts a ROLLBACK of the BET after a LOSS: a LOSS moved nothing', () => {
    expect(
      evaluateReference(
        request(WagerTransactionKind.Rollback),
        stored(WagerTransactionKind.Bet),
        LOST,
      ),
    ).toEqual(ACCEPT);
  });

  it.each([WagerTransactionKind.Win, WagerTransactionKind.Loss])(
    'still accepts a %s of a BET a WIN and a LOSS settled',
    (kind) => {
      expect(evaluateReference(request(kind), stored(WagerTransactionKind.Bet), BOTH)).toEqual(
        ACCEPT,
      );
    },
  );

  it('ignores the facts for a ROLLBACK of a WIN', () => {
    const tx = request(WagerTransactionKind.Rollback);

    expect(evaluateReference(tx, stored(WagerTransactionKind.Win), BOTH)).toEqual(ACCEPT);
  });

  it.each(REVERSALS)(
    'a %s of a BET both reversed and settled is a REFERENCE_ALREADY_REVERSED',
    (kind) => {
      expect(
        evaluateReference(request(kind), stored(WagerTransactionKind.Bet), {
          reversal: 'STANDING',
          settlements: { win: true, loss: true },
        }),
      ).toEqual(rejected(FailureCode.ReferenceAlreadyReversed));
    },
  );

  it.each(REVERSALS)('a %s with another amount is a REFERENCE_AMOUNT_MISMATCH', (kind) => {
    const tx = request(kind, { money: brl('24.99') });

    expect(evaluateReference(tx, stored(WagerTransactionKind.Bet), WON)).toEqual(
      rejected(FailureCode.ReferenceAmountMismatch),
    );
  });

  it.each(REVERSALS)('a %s waits while the BET is not terminal, whatever the facts say', (kind) => {
    const reference = stored(WagerTransactionKind.Bet, {
      status: WagerTransactionStatus.PendingReference,
    });

    expect(evaluateReference(request(kind), reference, WON)).toEqual(WAIT);
  });
});

describe('evaluateReference of a BET by the state of its reversal', () => {
  const SETTLEMENTS = [WagerTransactionKind.Win, WagerTransactionKind.Loss];
  const ALREADY_REVERSED = rejected(FailureCode.ReferenceAlreadyReversed);
  const expected: Record<ReversalState, Record<string, ReferenceDecision>> = {
    NONE: {
      [WagerTransactionKind.Win]: ACCEPT,
      [WagerTransactionKind.Loss]: ACCEPT,
      [WagerTransactionKind.Refund]: ACCEPT,
      [WagerTransactionKind.Rollback]: ACCEPT,
    },
    STANDING: {
      [WagerTransactionKind.Win]: ALREADY_REVERSED,
      [WagerTransactionKind.Loss]: ALREADY_REVERSED,
      [WagerTransactionKind.Refund]: ALREADY_REVERSED,
      [WagerTransactionKind.Rollback]: ALREADY_REVERSED,
    },
    UNDONE: {
      [WagerTransactionKind.Win]: ACCEPT,
      [WagerTransactionKind.Loss]: ACCEPT,
      [WagerTransactionKind.Refund]: ALREADY_REVERSED,
      [WagerTransactionKind.Rollback]: ALREADY_REVERSED,
    },
  };
  const matrix = (Object.keys(expected) as ReversalState[]).flatMap((reversal) =>
    REFERENCING_KINDS.map((kind) => {
      const decision = expected[reversal][kind];
      if (decision === undefined) {
        throw new Error(`no expected decision for a ${kind} over a ${reversal} reversal`);
      }
      const label = decision.outcome === 'ACCEPT' ? 'ACCEPT' : 'REFERENCE_ALREADY_REVERSED';
      return [kind, reversal, label, decision] as const;
    }),
  );

  it.each(matrix)('a %s of a BET whose reversal is %s: %s', (kind, reversal, _label, decision) => {
    const facts: ReferenceFacts = { reversal, settlements: NO_SETTLEMENTS };

    expect(evaluateReference(request(kind), stored(WagerTransactionKind.Bet), facts)).toEqual(
      decision,
    );
  });

  it('covers every reversal state and every kind that takes a reference', () => {
    expect(matrix).toHaveLength(3 * REFERENCING_KINDS.length);
  });

  it.each(SETTLEMENTS)(
    'a %s of a BET whose undone REFUND was followed by a WIN is still accepted',
    (kind) => {
      const facts: ReferenceFacts = { reversal: 'UNDONE', settlements: { win: true, loss: false } };

      expect(evaluateReference(request(kind), stored(WagerTransactionKind.Bet), facts)).toEqual(
        ACCEPT,
      );
    },
  );

  it.each(REVERSALS)(
    'a %s of a BET whose undone REFUND was followed by a WIN is REFERENCE_ALREADY_REVERSED, not SETTLED',
    (kind) => {
      const facts: ReferenceFacts = { reversal: 'UNDONE', settlements: { win: true, loss: true } };

      expect(evaluateReference(request(kind), stored(WagerTransactionKind.Bet), facts)).toEqual(
        ALREADY_REVERSED,
      );
    },
  );

  it.each(REFERENCING_KINDS)(
    'a %s waits while the BET is not terminal, even with an undone reversal',
    (kind) => {
      const reference = stored(WagerTransactionKind.Bet, {
        status: WagerTransactionStatus.PendingReference,
      });

      expect(evaluateReference(request(kind), reference, UNDONE)).toEqual(WAIT);
    },
  );

  it.each(SETTLEMENTS)(
    'a %s over a mismatched BET with an undone reversal is a REFERENCE_MISMATCH',
    (kind) => {
      const reference = stored(WagerTransactionKind.Bet, { playerId: 'player-2' });

      expect(evaluateReference(request(kind), reference, UNDONE)).toEqual(
        rejected(FailureCode.ReferenceMismatch),
      );
    },
  );

  it.each(SETTLEMENTS)(
    'a %s over a REFUND it may not reference is a REFERENCE_KIND_NOT_ALLOWED, whatever the reversal',
    (kind) => {
      expect(
        evaluateReference(request(kind), stored(WagerTransactionKind.Refund), REVERSED),
      ).toEqual(rejected(FailureCode.ReferenceKindNotAllowed));
    },
  );

  it('a ROLLBACK of a REFUND a ROLLBACK already undid is REFERENCE_ALREADY_REVERSED', () => {
    const tx = request(WagerTransactionKind.Rollback);

    expect(evaluateReference(tx, stored(WagerTransactionKind.Refund), REVERSED)).toEqual(
      ALREADY_REVERSED,
    );
  });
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
    const decision = evaluateReference(request(kind), stored(referenceKind), NONE);

    expect(decision).toEqual(isAllowed ? ACCEPT : rejected(FailureCode.ReferenceKindNotAllowed));
  });
});

describe('evaluateReference check order: immutable facts first, reference status last', () => {
  it('a mismatched reference that is also not processed is a REFERENCE_MISMATCH', () => {
    const reference = stored(WagerTransactionKind.Bet, {
      playerId: 'player-2',
      status: WagerTransactionStatus.Rejected,
    });

    expect(evaluateReference(request(WagerTransactionKind.Refund), reference, NONE)).toEqual(
      rejected(FailureCode.ReferenceMismatch),
    );
  });

  it('a mismatched reference that is still pending is rejected, not waited for', () => {
    const reference = stored(WagerTransactionKind.Bet, {
      walletId: 'wallet-2',
      status: WagerTransactionStatus.Pending,
    });

    expect(evaluateReference(request(WagerTransactionKind.Refund), reference, NONE)).toEqual(
      rejected(FailureCode.ReferenceMismatch),
    );
  });

  it('a mismatched reference in another currency is a REFERENCE_MISMATCH', () => {
    const reference = stored(WagerTransactionKind.Bet, {
      roundId: 'round-other',
      money: Money.from({ amount: '25.00', currency: 'USD' }),
    });

    expect(evaluateReference(request(WagerTransactionKind.Refund), reference, NONE)).toEqual(
      rejected(FailureCode.ReferenceMismatch),
    );
  });

  it('another currency on a kind that is not allowed is a CURRENCY_MISMATCH', () => {
    const reference = stored(WagerTransactionKind.Win, {
      money: Money.from({ amount: '25.00', currency: 'USD' }),
    });

    expect(evaluateReference(request(WagerTransactionKind.Refund), reference, NONE)).toEqual(
      rejected(FailureCode.CurrencyMismatch),
    );
  });

  it('a kind that is not allowed with another amount is a REFERENCE_KIND_NOT_ALLOWED', () => {
    const tx = request(WagerTransactionKind.Refund, { money: brl('1.00') });

    expect(evaluateReference(tx, stored(WagerTransactionKind.Win), NONE)).toEqual(
      rejected(FailureCode.ReferenceKindNotAllowed),
    );
  });

  it('a kind that is not allowed is rejected even while the reference is pending', () => {
    const reference = stored(WagerTransactionKind.Loss, {
      status: WagerTransactionStatus.PendingReference,
    });

    expect(evaluateReference(request(WagerTransactionKind.Rollback), reference, NONE)).toEqual(
      rejected(FailureCode.ReferenceKindNotAllowed),
    );
  });

  it('a wrong amount against a pending reference is a REFERENCE_AMOUNT_MISMATCH, not a WAIT', () => {
    const tx = request(WagerTransactionKind.Refund, { money: brl('30.00') });
    const reference = stored(WagerTransactionKind.Bet, { status: WagerTransactionStatus.Pending });

    expect(evaluateReference(tx, reference, NONE)).toEqual(
      rejected(FailureCode.ReferenceAmountMismatch),
    );
  });

  it('a wrong amount against a rejected reference is a REFERENCE_AMOUNT_MISMATCH', () => {
    const tx = request(WagerTransactionKind.Rollback, { money: brl('30.00') });
    const reference = stored(WagerTransactionKind.Bet, { status: WagerTransactionStatus.Rejected });

    expect(evaluateReference(tx, reference, NONE)).toEqual(
      rejected(FailureCode.ReferenceAmountMismatch),
    );
  });

  it.each(REFERENCING_KINDS)(
    'a %s against a valid reference that is still pending is a WAIT, even if already reversed',
    (kind) => {
      const reference = stored(WagerTransactionKind.Bet, {
        status: WagerTransactionStatus.PendingReference,
      });

      expect(evaluateReference(request(kind), reference, REVERSED)).toEqual(WAIT);
    },
  );

  it.each([WagerTransactionKind.Win, WagerTransactionKind.Loss])(
    'a %s over a mismatched reference that is already reversed is a REFERENCE_MISMATCH',
    (kind) => {
      const reference = stored(WagerTransactionKind.Bet, { roundId: 'round-other' });

      expect(evaluateReference(request(kind), reference, REVERSED)).toEqual(
        rejected(FailureCode.ReferenceMismatch),
      );
    },
  );

  it.each([WagerTransactionKind.Win, WagerTransactionKind.Loss])(
    'a %s over a reference of a kind not allowed that is already reversed is a REFERENCE_KIND_NOT_ALLOWED',
    (kind) => {
      expect(
        evaluateReference(request(kind), stored(WagerTransactionKind.Refund), REVERSED),
      ).toEqual(rejected(FailureCode.ReferenceKindNotAllowed));
    },
  );

  it('a reference that is not processed and already reversed is a REFERENCE_NOT_PROCESSED', () => {
    const reference = stored(WagerTransactionKind.Bet, { status: WagerTransactionStatus.Failed });

    expect(evaluateReference(request(WagerTransactionKind.Refund), reference, REVERSED)).toEqual(
      rejected(FailureCode.ReferenceNotProcessed),
    );
  });

  it('a transaction that references itself is rejected by kind and never waits on itself', () => {
    // create() refuses one; rehydrate() builds it as a row written before that rule would read.
    const self = stored(WagerTransactionKind.Rollback, {
      referenceExternalTransactionId: 'transaction-1',
    });

    expect(evaluateReference(self, self, NONE)).toEqual(
      rejected(FailureCode.ReferenceKindNotAllowed),
    );
  });
});
