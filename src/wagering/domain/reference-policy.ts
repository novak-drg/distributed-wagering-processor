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

/**
 * Decides whether `tx` can be applied against its reference (section 7, rules 1-5 and 8).
 *
 * Facts that never change are checked first and the reference status last, so WAIT is only
 * returned when the transaction can still succeed once the reference is resolved.
 *
 * @param reference the transaction found by (providerId, referenceExternalTransactionId), if any.
 * @param alreadyReversed whether a PROCESSED REFUND or ROLLBACK already points at the
 * reference. The caller computes it for every transaction that declares a reference. One
 * reversal per reference, whatever its kind, and a reversed reference can no longer be settled
 * or reversed: WIN, LOSS, REFUND and ROLLBACK over it are all rejected.
 */
export function evaluateReference(
  tx: WagerTransaction,
  reference: WagerTransaction | undefined,
  alreadyReversed: boolean,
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
  if (alreadyReversed) {
    return reject(FailureCode.ReferenceAlreadyReversed);
  }
  return { outcome: 'ACCEPT' };
}
