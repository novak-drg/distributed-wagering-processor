/**
 * Stable, machine-readable reason attached to every REJECTED or FAILED transaction.
 *
 * A result is terminal and is replayed for the same idempotency key, so resending the same
 * request never changes it. "Submit a new transaction" below always means a new
 * externalTransactionId (and therefore a new idempotency key).
 */
export enum FailureCode {
  /**
   * A BET would take the balance below zero. Nothing was debited.
   * Provider: give up on this bet; it is declined.
   */
  InsufficientFunds = 'INSUFFICIENT_FUNDS',
  /**
   * A ROLLBACK that debits (reverting a WIN or a REFUND) would take the balance below zero.
   * Nothing was debited and the attempt stays recorded for audit.
   * Provider: do not retry automatically; settle it through manual reconciliation.
   */
  ReversalInsufficientFunds = 'REVERSAL_INSUFFICIENT_FUNDS',
  /**
   * A credit (WIN, REFUND, or a ROLLBACK of a BET) would take the balance above the largest
   * supported amount, 99999999999999999.99. Nothing was credited and the attempt stays recorded.
   * Provider: do not retry; contact the operator.
   */
  BalanceLimitExceeded = 'BALANCE_LIMIT_EXCEEDED',
  /**
   * At the reference retry limit, the referenced transaction never arrived: nothing is stored under
   * that reference. A referenced transaction that is stored but still waiting for its own reference
   * is waited for past the limit instead, so the transaction that references it never gets this
   * code.
   * Provider: send the missing referenced transaction, then submit a new transaction.
   */
  ReferenceNotFound = 'REFERENCE_NOT_FOUND',
  /**
   * The reference exists but belongs to another provider, player, wallet or round.
   * Provider: fix the reference in the payload and submit a new transaction.
   */
  ReferenceMismatch = 'REFERENCE_MISMATCH',
  /**
   * This kind cannot reference the kind of the referenced transaction
   * (REFUND, WIN and LOSS reference only a BET; ROLLBACK references a BET, WIN or REFUND).
   * Provider: fix the reference or the kind and submit a new transaction.
   */
  ReferenceKindNotAllowed = 'REFERENCE_KIND_NOT_ALLOWED',
  /**
   * The referenced transaction ended REJECTED or FAILED, so there is nothing to settle or revert.
   * Provider: give up.
   */
  ReferenceNotProcessed = 'REFERENCE_NOT_PROCESSED',
  /**
   * A REFUND or ROLLBACK amount differs from the referenced amount (partial reversal is not
   * supported). Provider: fix the amount and submit a new transaction.
   */
  ReferenceAmountMismatch = 'REFERENCE_AMOUNT_MISMATCH',
  /**
   * The referenced transaction already has a processed REFUND or ROLLBACK, so it cannot be reversed
   * again, even once a ROLLBACK undid the REFUND; while that reversal stands, it cannot be settled
   * either (a WIN or LOSS over a refunded BET).
   * Provider: give up on a second reversal. A WIN or LOSS refused over a standing REFUND can be
   * sent again as a new transaction once a ROLLBACK of that REFUND is processed; nothing can undo
   * a ROLLBACK of the BET.
   */
  ReferenceAlreadyReversed = 'REFERENCE_ALREADY_REVERSED',
  /**
   * The stake back on top of a settlement that still stands would pay the round twice: a REFUND
   * of a BET that a processed WIN or LOSS settled, or a ROLLBACK of a BET that a processed WIN
   * paid, when no processed ROLLBACK undid that settlement.
   * Provider: give up; to correct a WIN, send its ROLLBACK first, then a new ROLLBACK or REFUND of
   * the BET; after a LOSS, a ROLLBACK of the BET is the correction.
   */
  ReferenceAlreadySettled = 'REFERENCE_ALREADY_SETTLED',
  /**
   * The currency differs from the wallet currency or from the referenced transaction.
   * Provider: fix the currency and submit a new transaction.
   */
  CurrencyMismatch = 'CURRENCY_MISMATCH',
  /**
   * The playerId does not own the wallet.
   * Provider: fix the player or the wallet and submit a new transaction.
   */
  PlayerMismatch = 'PLAYER_MISMATCH',
  /**
   * Permanent infrastructure error, not a business rule. The only code used with FAILED.
   * Nothing was applied and the record stays for audit.
   * Provider: contact the operator; submit a new transaction once the issue is resolved.
   */
  InfrastructureFailure = 'INFRASTRUCTURE_FAILURE',
}

export function isInfrastructureFailure(code: FailureCode): boolean {
  return code === FailureCode.InfrastructureFailure;
}
