import { BalanceLimitExceededError, InsufficientFundsError } from '../../shared/errors.ts';
import type { IdGenerator } from '../../shared/id-generator.ts';
import type { EventContext, IntegrationEvent } from '../../shared/integration-event.ts';
import { WalletBalanceChanged } from '../../wallet/domain/events/wallet-balance-changed.ts';
import { LedgerDirection } from '../../wallet/domain/ledger-direction.ts';
import { SystemLedgerEntry } from '../../wallet/domain/system-ledger-entry.ts';
import type { Wallet, WalletMovementProps } from '../../wallet/domain/wallet.ts';
import type { WalletLedgerEntry } from '../../wallet/domain/wallet-ledger-entry.ts';
import { WagerTransactionPendingReference } from '../domain/events/wager-transaction-pending-reference.ts';
import { WagerTransactionProcessed } from '../domain/events/wager-transaction-processed.ts';
import { WagerTransactionRejected } from '../domain/events/wager-transaction-rejected.ts';
import { FailureCode } from '../domain/failure-code.ts';
import { evaluateReference, NO_SETTLEMENTS } from '../domain/reference-policy.ts';
import type { WagerTransaction } from '../domain/wager-transaction.ts';
import { WagerTransactionKind } from '../domain/wager-transaction-kind.ts';
import type { WagerTransactionRepository } from '../domain/wager-transaction-repository.ts';
import { WagerTransactionStatus } from '../domain/wager-transaction-status.ts';

export type Settlement =
  /** tx is now PROCESSED or REJECTED; entry and counterpart are present together, when the balance moved. */
  | {
      readonly type: 'DECIDED';
      readonly entry?: WalletLedgerEntry;
      readonly counterpart?: SystemLedgerEntry;
    }
  /**
   * The reference is not stored yet, or, with `referenceFound`, stored and not resolved yet; tx is
   * unchanged.
   */
  | { readonly type: 'WAIT'; readonly referenceFound?: true };

/** What a settlement that moved the balance writes: the wallet entry and its house counterpart. */
export interface SettledMovement {
  readonly entry: WalletLedgerEntry;
  readonly counterpart: SystemLedgerEntry;
}

/**
 * The movement of a DECIDED settlement, undefined when the balance did not move. An entry without
 * its counterpart, or the reverse, is a programming error, never a path.
 */
export function settledMovement(settlement: Settlement): SettledMovement | undefined {
  if (settlement.type !== 'DECIDED') {
    return undefined;
  }
  const { entry, counterpart } = settlement;
  if (entry === undefined && counterpart === undefined) {
    return undefined;
  }
  if (entry === undefined || counterpart === undefined) {
    throw new Error('a settled ledger entry and its counterpart must come together');
  }
  return { entry, counterpart };
}

export interface SettlementContext {
  readonly correlationId: string;
  readonly causationId?: string;
}

const DECIDED: Settlement = { type: 'DECIDED' };
const WAIT: Settlement = { type: 'WAIT' };
const WAIT_FOR_DECISION: Settlement = { type: 'WAIT', referenceFound: true };

/**
 * The decision of a transaction against its locked wallet (player, currency, reference, movement)
 * and the events of the result. Shared by the apply use case and the pending reference worker.
 */
export class WagerTransactionSettlement {
  constructor(
    private readonly transactions: WagerTransactionRepository,
    private readonly ids: IdGenerator,
  ) {}

  /**
   * Moves tx to PROCESSED or REJECTED, or answers WAIT; the entry and its counterpart are
   * returned, not written.
   */
  async settle(tx: WagerTransaction, wallet: Wallet, now: Date): Promise<Settlement> {
    if (wallet.playerId !== tx.playerId) {
      // The balance belongs to someone else: it is neither recorded nor answered.
      tx.reject(FailureCode.PlayerMismatch, undefined, now);
      return DECIDED;
    }
    if (tx.money.currency !== wallet.currency) {
      tx.reject(FailureCode.CurrencyMismatch, wallet.balance, now);
      return DECIDED;
    }

    let reference: WagerTransaction | undefined;
    if (tx.referenceExternalTransactionId !== undefined) {
      reference = await this.transactions.findByProviderAndExternalId(
        tx.providerId,
        tx.referenceExternalTransactionId,
      );
      // For every transaction with a reference: a bet whose reversal stands cannot be settled either.
      const reversal =
        reference === undefined ? 'NONE' : await this.transactions.findReversalState(reference.id);
      // Only a REFUND or ROLLBACK of a BET is judged by them. Read under the wallet lock the caller
      // holds, so a WIN or LOSS of the same BET is either committed already or decided after this.
      const settlements =
        reference?.kind === WagerTransactionKind.Bet && tx.requiresReference()
          ? await this.transactions.findUnreversedSettlements(reference.id)
          : NO_SETTLEMENTS;
      const decision = evaluateReference(tx, reference, { reversal, settlements });
      if (decision.outcome === 'REJECT') {
        tx.reject(decision.failureCode, wallet.balance, now);
        return DECIDED;
      }
      if (decision.outcome === 'WAIT') {
        // A reference found waits only while it is not terminal.
        return reference === undefined ? WAIT : WAIT_FOR_DECISION;
      }
    }

    if (!tx.affectsBalance()) {
      tx.markProcessed(reference?.id, wallet.balance, now);
      return DECIDED;
    }

    const movement: WalletMovementProps = {
      money: tx.money,
      transactionId: tx.id,
      entryId: this.ids.next(),
      at: now,
    };
    const debit = tx.ledgerDirectionFor(reference) === LedgerDirection.Debit;
    // Decided before the wallet moves, like the direction: the house side of the same reference.
    const account = tx.systemAccountFor(reference);
    let entry: WalletLedgerEntry;
    try {
      entry = debit ? wallet.debit(movement) : wallet.credit(movement);
    } catch (error) {
      // Both leave the wallet unchanged; the attempt is recorded as a rejection for audit.
      if (error instanceof InsufficientFundsError) {
        tx.reject(tx.insufficientFundsFailureCode(), wallet.balance, now);
        return DECIDED;
      }
      if (error instanceof BalanceLimitExceededError) {
        tx.reject(FailureCode.BalanceLimitExceeded, wallet.balance, now);
        return DECIDED;
      }
      throw error;
    }
    const counterpart = SystemLedgerEntry.counterpartOf(entry, account);
    // The balance after the movement: section 9 answers 975.00 to a 25.00 bet over 1000.00.
    tx.markProcessed(reference?.id, wallet.balance, now);
    return { type: 'DECIDED', entry, counterpart };
  }

  /** The events of tx in its current status, in the order they are published. */
  eventsOf(
    tx: WagerTransaction,
    wallet: Wallet,
    entry: WalletLedgerEntry | undefined,
    context: SettlementContext,
    now: Date,
  ): IntegrationEvent<unknown>[] {
    const eventContext = (): EventContext => ({
      eventId: this.ids.next(),
      correlationId: context.correlationId,
      causationId: context.causationId,
      occurredAt: now,
    });
    switch (tx.status) {
      case WagerTransactionStatus.Processed: {
        const processed = WagerTransactionProcessed.from(tx, eventContext());
        return entry === undefined
          ? [processed]
          : [processed, WalletBalanceChanged.from(wallet, entry, eventContext())];
      }
      case WagerTransactionStatus.Rejected:
        return [WagerTransactionRejected.from(tx, eventContext())];
      case WagerTransactionStatus.PendingReference:
        return [WagerTransactionPendingReference.from(tx, eventContext())];
      default:
        throw new Error(`a ${tx.status} transaction has no event to publish`);
    }
  }
}
