import { InboxMessage } from '../../messaging/domain/inbox-message.ts';
import type { InboxRepository } from '../../messaging/domain/inbox-repository.ts';
import { OutboxMessage } from '../../messaging/domain/outbox-message.ts';
import type { OutboxRepository } from '../../messaging/domain/outbox-repository.ts';
import type { ApplicationLogger } from '../../shared/application-logger.ts';
import { isBlank } from '../../shared/blank.ts';
import type { Clock } from '../../shared/clock.ts';
import {
  BalanceLimitExceededError,
  ConcurrentModificationError,
  DuplicateTransactionError,
  InsufficientFundsError,
  InvalidCommandError,
  InvalidMoneyError,
  InvalidWagerTransactionError,
  TransientFailureError,
} from '../../shared/errors.ts';
import type { IdGenerator } from '../../shared/id-generator.ts';
import type { EventContext, IntegrationEvent } from '../../shared/integration-event.ts';
import type { Metrics } from '../../shared/metrics.ts';
import { isStorableText } from '../../shared/storable-text.ts';
import type { TransactionRunner } from '../../shared/transaction-runner.ts';
import { WalletBalanceChanged } from '../../wallet/domain/events/wallet-balance-changed.ts';
import { LedgerDirection } from '../../wallet/domain/ledger-direction.ts';
import type { Wallet, WalletMovementProps } from '../../wallet/domain/wallet.ts';
import type { WalletLedgerEntry } from '../../wallet/domain/wallet-ledger-entry.ts';
import type { WalletRepository } from '../../wallet/domain/wallet-repository.ts';
import { WagerTransactionPendingReference } from '../domain/events/wager-transaction-pending-reference.ts';
import { WagerTransactionProcessed } from '../domain/events/wager-transaction-processed.ts';
import { WagerTransactionRejected } from '../domain/events/wager-transaction-rejected.ts';
import { FailureCode } from '../domain/failure-code.ts';
import { evaluateReference } from '../domain/reference-policy.ts';
import { WagerTransaction } from '../domain/wager-transaction.ts';
import { WagerTransactionKind } from '../domain/wager-transaction-kind.ts';
import type { WagerTransactionRepository } from '../domain/wager-transaction-repository.ts';
import { WagerTransactionStatus } from '../domain/wager-transaction-status.ts';
import type {
  ApplyContext,
  ApplyWagerTransaction,
  ApplyWagerTransactionOutcome,
  SubmitWagerTransactionCommand,
} from './apply-wager-transaction.contract.ts';
import { computePayloadHash } from './payload-hash.ts';

const IDEMPOTENCY_CONFLICT: ApplyWagerTransactionOutcome = { type: 'IDEMPOTENCY_CONFLICT' };
const EXTERNAL_TRANSACTION_CONFLICT: ApplyWagerTransactionOutcome = {
  type: 'EXTERNAL_TRANSACTION_CONFLICT',
};
const WALLET_NOT_FOUND: ApplyWagerTransactionOutcome = { type: 'WALLET_NOT_FOUND' };
const DUPLICATE_DELIVERY: ApplyWagerTransactionOutcome = { type: 'DUPLICATE_DELIVERY' };

/** The column limits: text from outside and the idempotency key. */
const EXTERNAL_TEXT_MAX_LENGTH = 100;
const IDEMPOTENCY_KEY_MAX_LENGTH = 255;

const EXTERNAL_TEXT_FIELDS = [
  'providerId',
  'externalTransactionId',
  'playerId',
  'walletId',
  'roundId',
  'gameId',
] as const;

const KINDS: readonly unknown[] = Object.values(WagerTransactionKind);

function assertText(value: unknown, field: string, maxLength: number): void {
  if (isBlank(value)) {
    throw new InvalidCommandError(`${field} must not be blank`);
  }
  if (!isStorableText(value)) {
    throw new InvalidCommandError(`${field} must not contain a NUL character or a lone surrogate`);
  }
  if (value.length > maxLength) {
    throw new InvalidCommandError(`${field} must have at most ${maxLength} characters`);
  }
}

/**
 * The fields the payload hash needs, checked first. The queue builds commands too, so this does
 * not rely on the HTTP schema: blank, unstorable or overlong text, or an unknown kind, never
 * reaches the hash or the database.
 */
function assertCommandFields(command: SubmitWagerTransactionCommand): void {
  assertText(command.idempotencyKey, 'idempotencyKey', IDEMPOTENCY_KEY_MAX_LENGTH);
  for (const field of EXTERNAL_TEXT_FIELDS) {
    assertText(command[field], field, EXTERNAL_TEXT_MAX_LENGTH);
  }
  if (command.referenceExternalTransactionId !== undefined) {
    assertText(
      command.referenceExternalTransactionId,
      'referenceExternalTransactionId',
      EXTERNAL_TEXT_MAX_LENGTH,
    );
  }
  if (!KINDS.includes(command.kind)) {
    throw new InvalidCommandError('kind is not a known transaction kind');
  }
}

/** What the decision left to write: the ledger entry, when the balance moves. */
interface Decision {
  entry?: WalletLedgerEntry;
}

/**
 * Applies a provider transaction to its wallet, from the API or from the queue. One SQL
 * transaction writes the inbox row (queue only), the transaction, the balance, the ledger entry and
 * the events, or nothing. Every decision is taken with the wallet returned by lockById.
 *
 * Two instants: `createdAt` and the inbox `receivedAt` are read on receipt, before any I/O; every
 * other instant (processedAt, the ledger entry, the wallet update, the events, the inbox
 * processedAt) is read once right after lockById, so on a contended wallet it follows the lock
 * order. Nothing compares the two, so a wall clock stepping back fails no request. The reliable
 * order within a wallet is still walletVersion.
 */
export class ApplyWagerTransactionUseCase implements ApplyWagerTransaction {
  constructor(
    private readonly runner: TransactionRunner,
    private readonly wallets: WalletRepository,
    private readonly transactions: WagerTransactionRepository,
    private readonly inbox: InboxRepository,
    private readonly outbox: OutboxRepository,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly metrics: Metrics,
    private readonly logger: ApplicationLogger,
  ) {}

  async execute(
    command: SubmitWagerTransactionCommand,
    context: ApplyContext,
  ): Promise<ApplyWagerTransactionOutcome> {
    const startedAt = performance.now();
    const receivedAt = this.clock.now();
    const tx = this.newTransaction(command, receivedAt);
    const delivery =
      context.inbox === undefined
        ? undefined
        : InboxMessage.receive({
            messageId: context.inbox.messageId,
            consumerName: context.inbox.consumerName,
            payloadHash: tx.payloadHash,
            receivedAt,
          });

    let outcome: ApplyWagerTransactionOutcome;
    try {
      outcome = await this.runner.run(() => this.apply(tx, context, delivery));
    } catch (error) {
      outcome = await this.recover(error, tx);
    }
    this.record(outcome, command, context, performance.now() - startedAt);
    return outcome;
  }

  /** Pure validation before any I/O: a request the domain refuses never opens a transaction. */
  private newTransaction(
    command: SubmitWagerTransactionCommand,
    receivedAt: Date,
  ): WagerTransaction {
    assertCommandFields(command);
    const payloadHash = computePayloadHash(command);
    let tx: WagerTransaction;
    try {
      tx = WagerTransaction.create({
        id: this.ids.next(),
        providerId: command.providerId,
        externalTransactionId: command.externalTransactionId,
        idempotencyKey: command.idempotencyKey,
        payloadHash,
        walletId: command.walletId,
        playerId: command.playerId,
        roundId: command.roundId,
        gameId: command.gameId,
        kind: command.kind,
        money: command.money,
        referenceExternalTransactionId: command.referenceExternalTransactionId,
        createdAt: receivedAt,
      });
    } catch (error) {
      if (error instanceof InvalidWagerTransactionError || error instanceof InvalidMoneyError) {
        throw new InvalidCommandError(error.message);
      }
      throw error;
    }
    // It could never be resolved and would wait until the retry limit.
    if (tx.referenceExternalTransactionId === tx.externalTransactionId) {
      throw new InvalidCommandError('a transaction cannot reference itself');
    }
    return tx;
  }

  /** The body of the SQL transaction, in the statement order the schema demands. */
  private async apply(
    tx: WagerTransaction,
    context: ApplyContext,
    delivery: InboxMessage | undefined,
  ): Promise<ApplyWagerTransactionOutcome> {
    if (delivery !== undefined && !(await this.inbox.insertIfAbsent(delivery))) {
      return DUPLICATE_DELIVERY;
    }

    const wallet = await this.wallets.lockById(tx.walletId);
    // Read right after lockById: contended runs commit in lock order, so this instant follows it.
    const appliedAt = this.clock.now();

    // Read after the lock, so a copy of this request on the same wallet sees the first one
    // committed; and even without a wallet, so a known key still answers as replay or conflict.
    const existing = await this.transactions.findByIdempotencyKey(tx.idempotencyKey);
    if (existing !== undefined) {
      await this.finishDelivery(delivery, appliedAt);
      return existing.matchesPayload(tx.payloadHash)
        ? { type: 'RESULT', transaction: existing, idempotentReplay: true }
        : IDEMPOTENCY_CONFLICT;
    }
    const sameExternal = await this.transactions.findByProviderAndExternalId(
      tx.providerId,
      tx.externalTransactionId,
    );
    if (sameExternal !== undefined) {
      await this.finishDelivery(delivery, appliedAt);
      return EXTERNAL_TRANSACTION_CONFLICT;
    }
    if (wallet === undefined) {
      // The foreign key keeps a transaction of a missing wallet out, so nothing is recorded.
      await this.finishDelivery(delivery, appliedAt);
      return WALLET_NOT_FOUND;
    }

    const { entry } = await this.decide(tx, wallet, appliedAt);

    await this.transactions.insert(tx);
    if (entry !== undefined) {
      await this.wallets.applyMovement(wallet, entry);
    }
    await this.outbox.insertAll(
      this.eventsOf(tx, wallet, entry, context, appliedAt).map((event) =>
        OutboxMessage.enqueue(event),
      ),
    );
    await this.finishDelivery(delivery, appliedAt);
    return { type: 'RESULT', transaction: tx, idempotentReplay: false };
  }

  /** Moves `tx` out of PENDING against the locked wallet; the entry is returned, not written. */
  private async decide(tx: WagerTransaction, wallet: Wallet, at: Date): Promise<Decision> {
    if (wallet.playerId !== tx.playerId) {
      // The balance belongs to someone else: it is neither recorded nor answered.
      tx.reject(FailureCode.PlayerMismatch, undefined, at);
      return {};
    }
    if (tx.money.currency !== wallet.currency) {
      tx.reject(FailureCode.CurrencyMismatch, wallet.balance, at);
      return {};
    }

    let reference: WagerTransaction | undefined;
    if (tx.referenceExternalTransactionId !== undefined) {
      reference = await this.transactions.findByProviderAndExternalId(
        tx.providerId,
        tx.referenceExternalTransactionId,
      );
      // For every transaction with a reference: a reversed bet can no longer be settled either.
      const alreadyReversed =
        reference === undefined
          ? false
          : await this.transactions.hasProcessedReversal(reference.id);
      const decision = evaluateReference(tx, reference, alreadyReversed);
      if (decision.outcome === 'REJECT') {
        tx.reject(decision.failureCode, wallet.balance, at);
        return {};
      }
      if (decision.outcome === 'WAIT') {
        tx.markPendingReference(at);
        return {};
      }
    }

    if (!tx.affectsBalance()) {
      tx.markProcessed(reference?.id, wallet.balance, at);
      return {};
    }

    const movement: WalletMovementProps = {
      money: tx.money,
      transactionId: tx.id,
      entryId: this.ids.next(),
      at,
    };
    const debit = tx.ledgerDirectionFor(reference) === LedgerDirection.Debit;
    let entry: WalletLedgerEntry;
    try {
      entry = debit ? wallet.debit(movement) : wallet.credit(movement);
    } catch (error) {
      // Both leave the wallet unchanged; the attempt is recorded as a rejection for audit.
      if (error instanceof InsufficientFundsError) {
        tx.reject(tx.insufficientFundsFailureCode(), wallet.balance, at);
        return {};
      }
      if (error instanceof BalanceLimitExceededError) {
        tx.reject(FailureCode.BalanceLimitExceeded, wallet.balance, at);
        return {};
      }
      throw error;
    }
    // The balance after the movement: section 9 answers 975.00 to a 25.00 bet over 1000.00.
    tx.markProcessed(reference?.id, wallet.balance, at);
    return { entry };
  }

  private eventsOf(
    tx: WagerTransaction,
    wallet: Wallet,
    entry: WalletLedgerEntry | undefined,
    context: ApplyContext,
    at: Date,
  ): IntegrationEvent<unknown>[] {
    const eventContext = (): EventContext => ({
      eventId: this.ids.next(),
      correlationId: context.correlationId,
      causationId: context.causationId,
      occurredAt: at,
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

  private async finishDelivery(delivery: InboxMessage | undefined, at: Date): Promise<void> {
    if (delivery === undefined) {
      return;
    }
    delivery.markProcessed(at);
    await this.inbox.markProcessed(delivery);
  }

  /**
   * After the SQL transaction was rolled back. A unique violation on the key or on the provider
   * pair means another request committed first: it is re-read in a new transaction. The other
   * collisions are unreachable under the wallet lock, so a retry is safe and re-decides.
   */
  private async recover(
    error: unknown,
    tx: WagerTransaction,
  ): Promise<ApplyWagerTransactionOutcome> {
    if (error instanceof ConcurrentModificationError) {
      throw new TransientFailureError('SERIALIZATION_FAILURE', 'CONCURRENT_MODIFICATION');
    }
    if (!(error instanceof DuplicateTransactionError)) {
      throw error;
    }
    if (error.conflict === 'REVERSAL' || error.conflict === 'OPENING') {
      throw new TransientFailureError('SERIALIZATION_FAILURE', error.conflict);
    }
    const outcome = await this.runner.run(
      async (): Promise<ApplyWagerTransactionOutcome | undefined> => {
        const byKey = await this.transactions.findByIdempotencyKey(tx.idempotencyKey);
        if (byKey !== undefined) {
          return byKey.matchesPayload(tx.payloadHash)
            ? { type: 'RESULT', transaction: byKey, idempotentReplay: true }
            : IDEMPOTENCY_CONFLICT;
        }
        const byExternal = await this.transactions.findByProviderAndExternalId(
          tx.providerId,
          tx.externalTransactionId,
        );
        return byExternal === undefined ? undefined : EXTERNAL_TRANSACTION_CONFLICT;
      },
    );
    if (outcome === undefined) {
      // A unique violation only happens once the other row is committed, so this is a bug.
      throw error;
    }
    return outcome;
  }

  /** One log line and the metrics of an outcome. No playerId, amount, balance or key. */
  private record(
    outcome: ApplyWagerTransactionOutcome,
    command: SubmitWagerTransactionCommand,
    context: ApplyContext,
    durationMs: number,
  ): void {
    const fields: Record<string, unknown> = {
      ...(outcome.type === 'RESULT' ? { transactionId: outcome.transaction.id } : {}),
      walletId: command.walletId,
      providerId: command.providerId,
      externalTransactionId: command.externalTransactionId,
      kind: command.kind,
      outcome: outcome.type,
    };

    if (outcome.type === 'RESULT') {
      const { transaction, idempotentReplay } = outcome;
      fields.status = transaction.status;
      if (transaction.failureCode !== undefined) {
        fields.failureCode = transaction.failureCode;
      }
      fields.idempotentReplay = idempotentReplay;
      this.metrics.increment('wager_transactions_total', {
        status: transaction.status,
        replay: String(idempotentReplay),
      });
    } else if (outcome.type === 'IDEMPOTENCY_CONFLICT') {
      this.metrics.increment('idempotency_conflicts_total', { conflict: 'IDEMPOTENCY_KEY' });
    } else if (outcome.type === 'EXTERNAL_TRANSACTION_CONFLICT') {
      this.metrics.increment('idempotency_conflicts_total', {
        conflict: 'EXTERNAL_TRANSACTION_ID',
      });
    }

    if (context.inbox !== undefined) {
      fields.messageId = context.inbox.messageId;
    }
    fields.durationMs = durationMs;
    this.metrics.observe('wager_transaction_processing_ms', durationMs);
    this.logger.info(fields, 'wager transaction handled');
  }
}
