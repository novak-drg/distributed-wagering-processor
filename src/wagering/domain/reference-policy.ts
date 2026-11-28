import { FailureCode } from './failure-code.ts';
import type { WagerTransaction } from './wager-transaction.ts';
import { WagerTransactionKind } from './wager-transaction-kind.ts';
import { WagerTransactionStatus } from './wager-transaction-status.ts';

export type ReferenceDecision =
  | { outcome: 'ACCEPT' }
  | { outcome: 'WAIT' }
  | { outcome: 'REJECT'; failureCode: FailureCode };

/** Kinds each kind may reference (section 7, rule 3). BET and OPENING never take a reference. */
const ALLOWED_REFERENCE_KINDS: Readonly<
  Record<WagerTransactionKind, readonly WagerTransactionKind[]>
> = {
  [WagerTransactionKind.Opening]: [],
  [WagerTransactionKind.Bet]: [],
  [WagerTransactionKind.Win]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Loss]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Refund]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Rollback]: [
    WagerTransactionKind.Bet,
    WagerTransactionKind.Win,
    WagerTransactionKind.Refund,
  ],
};

function reject(failureCode: FailureCode): ReferenceDecision {
  return { outcome: 'REJECT', failureCode };
}

/** The PROCESSED settlements of a BET that no PROCESSED ROLLBACK undid, by kind. */
export interface UnreversedSettlements {
  readonly win: boolean;
  readonly loss: boolean;
}

export const NO_SETTLEMENTS: UnreversedSettlements = { win: false, loss: false };

/**
 * The reversal of a reference: the PROCESSED REFUND or ROLLBACK pointing at it (one at most). NONE
 * without one, STANDING while it holds, UNDONE once a PROCESSED ROLLBACK points at that reversal in
 * turn. Only a REFUND can be undone: nothing may reference a ROLLBACK.
 */
export type ReversalState = 'NONE' | 'STANDING' | 'UNDONE';

/** Facts about the reference that its own fields do not hold, read by the caller. */
export interface ReferenceFacts {
  /** The PROCESSED REFUND or ROLLBACK that points at the reference, if any, and whether it stands. */
  readonly reversal: ReversalState;
  /**
   * The settlements of the reference BET. Only a REFUND is judged by them, so the caller may leave
   * them at NO_SETTLEMENTS for the other kinds.
   */
  readonly settlements: UnreversedSettlements;
}

/**
 * Whether the reversal of the reference closes it to `tx`. A reversal that stands closes it to
 * every kind. An undone one reopens the round to WIN and LOSS (section 3), but it still took the one
 * reversal the reference allows (section 7: REFUND and ROLLBACK revert once).
 */
function closedByReversal(tx: WagerTransaction, reversal: ReversalState): boolean {
  switch (reversal) {
    case 'NONE':
      return false;
    case 'STANDING':
      return true;
    case 'UNDONE':
      return tx.requiresReference();
  }
}

/**
 * A REFUND of a BET that a WIN or LOSS settled. A REFUND is an outcome of the round (section 3:
 * BET -> WIN | LOSS | REFUND | ROLLBACK), so it does not follow another outcome.
 */
function refundsSettledBet(tx: WagerTransaction, { win, loss }: UnreversedSettlements): boolean {
  return tx.kind === WagerTransactionKind.Refund && (win || loss);
}

/**
 * Decides whether `tx` can be applied against its reference (section 7, rules 1-5 and 8; section 3:
 * a REFUND is an outcome of the round and does not follow another outcome).
 *
 * Facts that never change are checked first and the reference status last, so WAIT is only
 * returned when the transaction can still succeed once the reference is resolved.
 *
 * @param reference the transaction found by (providerId, referenceExternalTransactionId), if any.
 * @param facts what the caller read about the reference. One reversal per reference, whatever its
 * kind, even once undone: a REFUND or ROLLBACK over a reference with any PROCESSED reversal is
 * REFERENCE_ALREADY_REVERSED. A WIN or LOSS is REFERENCE_ALREADY_REVERSED only while that reversal
 * stands; once a ROLLBACK undid the REFUND, the BET can be settled again. Then a REFUND of a BET
 * whose WIN or LOSS still stands is REFERENCE_ALREADY_SETTLED. A ROLLBACK is the correction: it
 * reverts the reference it names, once, whatever the state of the round, so the ROLLBACKs of a WIN
 * and of its BET apply the same movements in either order.
 */
export function evaluateReference(
  tx: WagerTransaction,
  reference: WagerTransaction | undefined,
  facts: ReferenceFacts,
): ReferenceDecision {
  if (tx.referenceExternalTransactionId === undefined) {
    return { outcome: 'ACCEPT' };
  }
  if (reference === undefined) {
    return { outcome: 'WAIT' };
  }
  if (
    reference.externalTransactionId !== tx.referenceExternalTransactionId ||
    reference.providerId !== tx.providerId ||
    reference.playerId !== tx.playerId ||
    reference.walletId !== tx.walletId ||
    reference.roundId !== tx.roundId
  ) {
    return reject(FailureCode.ReferenceMismatch);
  }
  if (reference.money.currency !== tx.money.currency) {
    return reject(FailureCode.CurrencyMismatch);
  }
  if (!ALLOWED_REFERENCE_KINDS[tx.kind].includes(reference.kind)) {
    return reject(FailureCode.ReferenceKindNotAllowed);
  }
  if (tx.requiresReference() && !reference.money.equals(tx.money)) {
    return reject(FailureCode.ReferenceAmountMismatch);
  }
  if (!reference.isTerminal()) {
    return { outcome: 'WAIT' };
  }
  if (reference.status !== WagerTransactionStatus.Processed) {
    return reject(FailureCode.ReferenceNotProcessed);
  }
  if (closedByReversal(tx, facts.reversal)) {
    return reject(FailureCode.ReferenceAlreadyReversed);
  }
  if (refundsSettledBet(tx, facts.settlements)) {
    return reject(FailureCode.ReferenceAlreadySettled);
  }
  return { outcome: 'ACCEPT' };
}
