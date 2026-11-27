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

/** Facts about the reference that its own fields do not hold, read by the caller. */
export interface ReferenceFacts {
  /** A PROCESSED REFUND or ROLLBACK already points at the reference. */
  readonly alreadyReversed: boolean;
  /**
   * The settlements of the reference BET. Only a REFUND or a ROLLBACK of a BET is judged by them,
   * so the caller may leave them at NO_SETTLEMENTS for the other cases.
   */
  readonly settlements: UnreversedSettlements;
}

/** A reversal of `reference` that would pay the round twice: the stake back on top of it. */
function paysTwice(
  tx: WagerTransaction,
  reference: WagerTransaction,
  { win, loss }: UnreversedSettlements,
): boolean {
  switch (tx.kind) {
    case WagerTransactionKind.Refund:
      // An outcome of the round (section 3): it cannot follow another outcome.
      return win || loss;
    case WagerTransactionKind.Rollback:
      // A LOSS moved nothing, so after it the ROLLBACK of the BET is the only correction left.
      return reference.kind === WagerTransactionKind.Bet && win;
    default:
      return false;
  }
}

/**
 * Decides whether `tx` can be applied against its reference (section 7, rules 1-5 and 8; the
 * section 3 invariant against duplicate credits for a reversal of a settled BET).
 *
 * Facts that never change are checked first and the reference status last, so WAIT is only
 * returned when the transaction can still succeed once the reference is resolved.
 *
 * @param reference the transaction found by (providerId, referenceExternalTransactionId), if any.
 * @param facts what the caller read about the reference. One reversal per reference, whatever its
 * kind, and a reversed reference can no longer be settled or reversed: WIN, LOSS, REFUND and
 * ROLLBACK over it are all REFERENCE_ALREADY_REVERSED. Then the stake back on top of a settlement
 * that still stands is REFERENCE_ALREADY_SETTLED: a REFUND after a WIN or LOSS, a ROLLBACK of the
 * BET after a WIN. Further WINs and the ROLLBACK of a WIN are not affected.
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
  if (facts.alreadyReversed) {
    return reject(FailureCode.ReferenceAlreadyReversed);
  }
  if (paysTwice(tx, reference, facts.settlements)) {
    return reject(FailureCode.ReferenceAlreadySettled);
  }
  return { outcome: 'ACCEPT' };
}
