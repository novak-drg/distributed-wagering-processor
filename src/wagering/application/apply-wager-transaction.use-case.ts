import { InboxMessage } from '../../messaging/domain/inbox-message.ts';
import type { InboxRepository } from '../../messaging/domain/inbox-repository.ts';
import { OutboxMessage } from '../../messaging/domain/outbox-message.ts';
import type { OutboxRepository } from '../../messaging/domain/outbox-repository.ts';
import type { ApplicationLogger } from '../../shared/application-logger.ts';
import { isBlank } from '../../shared/blank.ts';
import type { Clock } from '../../shared/clock.ts';
import { safeErrorFields } from '../../shared/error-fields.ts';
import {
  ConcurrentModificationError,
  DuplicateTransactionError,
  InvalidCommandError,
  InvalidMoneyError,
  InvalidWagerTransactionError,
  TransientFailureError,
} from '../../shared/errors.ts';
import type { IdGenerator } from '../../shared/id-generator.ts';
import type { Metrics } from '../../shared/metrics.ts';
import {
  EXTERNAL_TEXT_MAX_LENGTH,
  IDEMPOTENCY_KEY_MAX_LENGTH,
  isStorableText,
} from '../../shared/storable-text.ts';
import type { TransactionRunner } from '../../shared/transaction-runner.ts';
import type { WalletRepository } from '../../wallet/domain/wallet-repository.ts';
import { WagerTransaction } from '../domain/wager-transaction.ts';
import { WagerTransactionKind } from '../domain/wager-transaction-kind.ts';
import type { WagerTransactionRepository } from '../domain/wager-transaction-repository.ts';
import type {
  ApplyContext,
  ApplyWagerTransaction,
  ApplyWagerTransactionOutcome,
  SubmitWagerTransactionCommand,
} from './apply-wager-transaction.contract.ts';
import { computePayloadHash } from './payload-hash.ts';
import { settledMovement, WagerTransactionSettlement } from './wager-transaction-settlement.ts';
import { WalletAdmission, type WalletAdmissionOptions } from './wallet-admission.ts';

const IDEMPOTENCY_CONFLICT: ApplyWagerTransactionOutcome = { type: 'IDEMPOTENCY_CONFLICT' };
const EXTERNAL_TRANSACTION_CONFLICT: ApplyWagerTransactionOutcome = {
  type: 'EXTERNAL_TRANSACTION_CONFLICT',
};
const WALLET_NOT_FOUND: ApplyWagerTransactionOutcome = { type: 'WALLET_NOT_FOUND' };
const DUPLICATE_DELIVERY: ApplyWagerTransactionOutcome = { type: 'DUPLICATE_DELIVERY' };
const MESSAGE_ID_CONFLICT: ApplyWagerTransactionOutcome = { type: 'MESSAGE_ID_CONFLICT' };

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
 * The fields the payload hash needs, checked first and without trusting the caller's parsing:
 * blank, unstorable or overlong text, or an unknown kind, never reaches the hash or the database.
 * Which characters an idempotency key may hold is not checked here: the API and the queue parse the
 * key with the same schema (idempotencyKeySchema) before they build a command.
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

/** What the apply use case works with: the ports it reads and writes through. */
export interface ApplyWagerTransactionDependencies {
  readonly runner: TransactionRunner;
  readonly wallets: WalletRepository;
  readonly transactions: WagerTransactionRepository;
  readonly inbox: InboxRepository;
  readonly outbox: OutboxRepository;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly metrics: Metrics;
  readonly logger: ApplicationLogger;
  /** How many runs of one wallet may hold a connection at once in this instance. */
  readonly admission: WalletAdmissionOptions;
}

/**
 * Applies a provider transaction to its wallet, from the API or from the queue. One SQL
 * transaction writes the inbox row (queue only), the transaction, the balance, the ledger entry,
 * its house counterpart and the events, or nothing. A key already stored answers as replay or
 * conflict before the wallet lock; every other decision is taken with the wallet returned by
 * lockById.
 *
 * Two instants: `createdAt` and the inbox `receivedAt` are read on receipt, before any I/O; every
 * other instant (processedAt, the ledger entry, the wallet update, the events, the inbox
 * processedAt) is read once right after lockById, so on a contended wallet it follows the lock
 * order. A replay answered before the lock reads the inbox processedAt right after its lookup.
 * Nothing compares the two, so a wall clock stepping back fails no request. The reliable order
 * within a wallet is still walletVersion.
 *
 * The inbox row of a queue delivery is marked processed only with a RESULT, when the effect of the
 * message is recorded. A conflict or a missing wallet leaves it unprocessed, so a redelivery
 * evaluates again and reaches the same outcome instead of passing as a duplicate.
 */
export class ApplyWagerTransactionUseCase implements ApplyWagerTransaction {
  private readonly runner: TransactionRunner;
  private readonly wallets: WalletRepository;
  private readonly transactions: WagerTransactionRepository;
  private readonly inbox: InboxRepository;
  private readonly outbox: OutboxRepository;
  private readonly clock: Clock;
  private readonly ids: IdGenerator;
  private readonly metrics: Metrics;
  private readonly logger: ApplicationLogger;
  private readonly settlement: WagerTransactionSettlement;
  private readonly admission: WalletAdmission;

  constructor(dependencies: ApplyWagerTransactionDependencies) {
    this.runner = dependencies.runner;
    this.wallets = dependencies.wallets;
    this.transactions = dependencies.transactions;
    this.inbox = dependencies.inbox;
    this.outbox = dependencies.outbox;
    this.clock = dependencies.clock;
    this.ids = dependencies.ids;
    this.metrics = dependencies.metrics;
    this.logger = dependencies.logger;
    this.settlement = new WagerTransactionSettlement(this.transactions, this.ids);
    // A wait in line is a wait for the wallet, like a wait for its row lock.
    this.admission = new WalletAdmission(dependencies.admission, {
      queued: () => this.metrics.increment('wallet_lock_contentions_total'),
      waited: (seconds) => this.metrics.observe('wallet_lock_wait_seconds', seconds),
    });
  }

  async execute(
    command: SubmitWagerTransactionCommand,
    context: ApplyContext,
  ): Promise<ApplyWagerTransactionOutcome> {
    const startedAt = performance.now();
    const receivedAt = this.clock.now();
    const tx = this.newTransaction(command, context.correlationId, receivedAt);
    const delivery =
      context.inbox === undefined
        ? undefined
        : InboxMessage.receive({
            messageId: context.inbox.messageId,
            consumerName: context.inbox.consumerName,
            payloadHash: tx.payloadHash,
            receivedAt,
          });

    let durationMs: number | undefined;
    try {
      let outcome: ApplyWagerTransactionOutcome;
      try {
        outcome = await this.run(tx, context, delivery);
      } catch (error) {
        durationMs = performance.now() - startedAt;
        this.recordFailure(error, command, context, durationMs);
        throw error;
      }
      durationMs = performance.now() - startedAt;
      this.record(outcome, command, context, durationMs);
      return outcome;
    } finally {
      // Every run past validation, a failure included: lock and statement timeouts, the slow
      // tail, end in an error rather than an outcome.
      this.metrics.observe(
        'wager_transaction_processing_seconds',
        (durationMs ?? performance.now() - startedAt) / 1000,
      );
    }
  }

  /** Pure validation before any I/O: a request the domain refuses never opens a transaction. */
  private newTransaction(
    command: SubmitWagerTransactionCommand,
    correlationId: string,
    receivedAt: Date,
  ): WagerTransaction {
    assertCommandFields(command);
    const payloadHash = computePayloadHash(command);
    try {
      return WagerTransaction.create({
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
        correlationId,
        createdAt: receivedAt,
      });
    } catch (error) {
      if (error instanceof InvalidWagerTransactionError || error instanceof InvalidMoneyError) {
        throw new InvalidCommandError(error.message);
      }
      throw error;
    }
  }

  /**
   * The SQL transaction once the wallet has a free slot, or what recover makes of the error once it
   * rolled back. A run that would wait in line first reads, in a short transaction of its own, the
   * answer it may already have, so a request already decided still answers without waiting.
   */
  private async run(
    tx: WagerTransaction,
    context: ApplyContext,
    delivery: InboxMessage | undefined,
  ): Promise<ApplyWagerTransactionOutcome> {
    try {
      if (!this.admission.hasFreeSlot(tx.walletId)) {
        const decided = await this.decidedBeforeLine(tx, delivery);
        if (decided !== undefined) {
          return decided;
        }
      }
      return await this.admission.run(tx.walletId, () =>
        this.runner.run(() => this.apply(tx, context, delivery)),
      );
    } catch (error) {
      return await this.recover(error, tx);
    }
  }

  /**
   * What a run answers without joining the line, read without writing: from the API, the stored
   * transaction under its key; from the queue, its inbox row when it holds another payload or is
   * processed. Each answer is final: a stored transaction keeps its key and payload hash, an inbox
   * row its payload hash, and a processed row never changes. Undefined when the run still has to be
   * decided in line, where a queue delivery's inbox row stays the first write of its transaction.
   */
  private async decidedBeforeLine(
    tx: WagerTransaction,
    delivery: InboxMessage | undefined,
  ): Promise<ApplyWagerTransactionOutcome | undefined> {
    if (delivery === undefined) {
      const stored = await this.runner.run(() =>
        this.transactions.findByIdempotencyKey(tx.idempotencyKey),
      );
      return stored === undefined
        ? undefined
        : await this.underSameKey(stored, tx, delivery, this.clock.now());
    }
    const stored = await this.runner.run(() =>
      this.inbox.find(delivery.consumerName, delivery.messageId),
    );
    if (stored === undefined) {
      return undefined;
    }
    if (stored.payloadHash !== delivery.payloadHash) {
      return MESSAGE_ID_CONFLICT;
    }
    return stored.isProcessed() ? DUPLICATE_DELIVERY : undefined;
  }

  /** The body of the SQL transaction, in the statement order the schema demands. */
  private async apply(
    tx: WagerTransaction,
    context: ApplyContext,
    delivery: InboxMessage | undefined,
  ): Promise<ApplyWagerTransactionOutcome> {
    let evaluatedAgain = false;
    if (delivery !== undefined && !(await this.inbox.insertIfAbsent(delivery))) {
      const repeated = await this.repeatedDelivery(delivery);
      if (repeated !== undefined) {
        return repeated;
      }
      evaluatedAgain = true;
    }

    if (!evaluatedAgain) {
      // A request already decided answers without queueing on the wallet lock: the key and the
      // payload hash of a stored transaction never change. Copies of a message evaluated again
      // skip this read, so they still meet on the lock and only one of them marks the inbox row.
      const decided = await this.transactions.findByIdempotencyKey(tx.idempotencyKey);
      if (decided !== undefined) {
        return this.underSameKey(decided, tx, delivery, this.clock.now());
      }
    }

    const wallet = await this.wallets.lockById(tx.walletId);
    if (evaluatedAgain && delivery !== undefined) {
      // Copies of a message evaluated again all pass the check above together and queue on the
      // lock: read again under it, the row shows whether a copy ahead already recorded the effect.
      const repeated = await this.repeatedDelivery(delivery);
      if (repeated !== undefined) {
        return repeated;
      }
    }
    // Read right after lockById: contended runs commit in lock order, so this instant follows it.
    const appliedAt = this.clock.now();

    // Read under the lock, so a copy of this request on the same wallet still running at the read
    // above is seen committed; and even without a wallet, so a known key still answers as replay
    // or conflict.
    const existing = await this.transactions.findByIdempotencyKey(tx.idempotencyKey);
    if (existing !== undefined) {
      return this.underSameKey(existing, tx, delivery, appliedAt);
    }
    const sameExternal = await this.transactions.findByProviderAndExternalId(
      tx.providerId,
      tx.externalTransactionId,
    );
    if (sameExternal !== undefined) {
      // Each statement reads its own snapshot and the lock covers this wallet only: a request on
      // another wallet under this key may have committed between the two reads.
      return sameExternal.idempotencyKey === tx.idempotencyKey
        ? this.underSameKey(sameExternal, tx, delivery, appliedAt)
        : EXTERNAL_TRANSACTION_CONFLICT;
    }
    if (wallet === undefined) {
      // The foreign key keeps a transaction of a missing wallet out, so nothing is recorded.
      return WALLET_NOT_FOUND;
    }

    const settlement = await this.settlement.settle(tx, wallet, appliedAt);
    if (settlement.type === 'WAIT') {
      tx.markPendingReference(appliedAt);
    }
    const movement = settledMovement(settlement);

    await this.transactions.insert(tx);
    if (movement !== undefined) {
      await this.wallets.applyMovement(wallet, movement.entry, movement.counterpart);
    }
    await this.outbox.insertAll(
      this.settlement
        .eventsOf(tx, wallet, movement?.entry, context, appliedAt)
        .map((event) => OutboxMessage.enqueue(event)),
    );
    await this.finishDelivery(delivery, appliedAt);
    return { type: 'RESULT', transaction: tx, idempotentReplay: false };
  }

  /** A stored transaction under the key of this request: a replay of the same payload, or a conflict. */
  private async underSameKey(
    stored: WagerTransaction,
    tx: WagerTransaction,
    delivery: InboxMessage | undefined,
    appliedAt: Date,
  ): Promise<ApplyWagerTransactionOutcome> {
    if (!stored.matchesPayload(tx.payloadHash)) {
      return IDEMPOTENCY_CONFLICT;
    }
    await this.finishDelivery(delivery, appliedAt);
    return { type: 'RESULT', transaction: stored, idempotentReplay: true };
  }

  /**
   * A delivery whose inbox row already exists and is committed: ON CONFLICT DO NOTHING waited for
   * the transaction that wrote it. Another payload under the same messageId is MESSAGE_ID_CONFLICT;
   * a recorded effect is DUPLICATE_DELIVERY; undefined when an earlier delivery ended without
   * effect, so this one is evaluated again. Writes nothing.
   */
  private async repeatedDelivery(
    delivery: InboxMessage,
  ): Promise<ApplyWagerTransactionOutcome | undefined> {
    const stored = await this.inbox.find(delivery.consumerName, delivery.messageId);
    if (stored === undefined) {
      // Only a row deleted in between could get here.
      throw new Error('the inbox row that stopped this delivery no longer exists');
    }
    if (stored.payloadHash !== delivery.payloadHash) {
      return MESSAGE_ID_CONFLICT;
    }
    return stored.isProcessed() ? DUPLICATE_DELIVERY : undefined;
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

  /** One log line and the counters of an outcome. No playerId, amount, balance or key. */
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
    } else if (outcome.type === 'DUPLICATE_DELIVERY') {
      this.metrics.increment('duplicate_deliveries_total');
    }

    if (context.inbox !== undefined) {
      fields.messageId = context.inbox.messageId;
    }
    fields.durationMs = durationMs;
    this.logger.info(fields, 'wager transaction handled');
  }

  /**
   * One line for a run that ended in an error, so a burst of lock timeouts names the wallet. The
   * error only through safeErrorFields; no playerId, amount, balance or key. Counts nothing.
   */
  private recordFailure(
    error: unknown,
    command: SubmitWagerTransactionCommand,
    context: ApplyContext,
    durationMs: number,
  ): void {
    this.logger.warn(
      {
        walletId: command.walletId,
        providerId: command.providerId,
        externalTransactionId: command.externalTransactionId,
        kind: command.kind,
        ...(context.inbox === undefined ? {} : { messageId: context.inbox.messageId }),
        durationMs,
        ...safeErrorFields(error),
      },
      'wager transaction failed',
    );
  }
}
