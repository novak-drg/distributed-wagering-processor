import { OutboxMessage } from '../../messaging/domain/outbox-message.ts';
import type { OutboxRepository } from '../../messaging/domain/outbox-repository.ts';
import type { ApplicationLogger, LogFields } from '../../shared/application-logger.ts';
import type { Clock } from '../../shared/clock.ts';
import { safeErrorFields } from '../../shared/error-fields.ts';
import { TransientFailureError, type TransientFailureReason } from '../../shared/errors.ts';
import type { IdGenerator } from '../../shared/id-generator.ts';
import type { Metrics } from '../../shared/metrics.ts';
import type { TransactionRunner } from '../../shared/transaction-runner.ts';
import type { Wallet } from '../../wallet/domain/wallet.ts';
import type { WalletRepository } from '../../wallet/domain/wallet-repository.ts';
import { FailureCode } from '../domain/failure-code.ts';
import type { WagerTransaction } from '../domain/wager-transaction.ts';
import type { WagerTransactionRepository } from '../domain/wager-transaction-repository.ts';
import { WagerTransactionStatus } from '../domain/wager-transaction-status.ts';
import {
  PendingReferencesStalledError,
  type RetryPendingReferences,
  type RetryPendingReferencesOptions,
  type RetryPendingReferencesReport,
} from './retry-pending-references.contract.ts';
import {
  type SettledMovement,
  settledMovement,
  WagerTransactionSettlement,
} from './wager-transaction-settlement.ts';

type Outcome = 'PROCESSED' | 'REJECTED' | 'RESCHEDULED' | 'FAILED' | 'SKIPPED';

type OutcomeCounts = Omit<RetryPendingReferencesReport, 'examined'>;

const COUNTED_AS: Readonly<Record<Outcome, keyof OutcomeCounts>> = {
  PROCESSED: 'processed',
  REJECTED: 'rejected',
  RESCHEDULED: 'rescheduled',
  FAILED: 'failed',
  SKIPPED: 'skipped',
};

/** Which run of a resolution failed: the settlement, or the recovery that follows its failure. */
type Step = 'SETTLE' | 'RECOVER';

/**
 * Transient failures that belong to one candidate, its row or its wallet: the pass leaves it due
 * and goes on with the next one. Every other reason says the database itself is out of reach or
 * overloaded, and stops the pass.
 */
const CANDIDATE_FAILURES: ReadonlySet<TransientFailureReason> = new Set([
  'LOCK_TIMEOUT',
  'DEADLOCK',
  'SERIALIZATION_FAILURE',
]);

interface Resolution {
  readonly outcome: Outcome;
  /**
   * The transaction as re-read under the wallet lock, with what this run changed; as the pass read
   * it when another transaction holds it.
   */
  readonly transaction: WagerTransaction;
  /**
   * SKIPPED on the claim: another transaction holds the row, so it may still be unresolved, or the
   * row no longer waits. The claim cannot tell the two apart.
   */
  readonly heldElsewhere?: true;
}

/** What one candidate left: the outcome to count, if any, and whether its wallet must wait. */
interface Handled {
  readonly outcome: Outcome | undefined;
  /**
   * The candidate may still be unresolved and a later one of its wallet may reference it, so the
   * pass evaluates no other candidate of that wallet.
   */
  readonly holdsWallet: boolean;
  /** A lock wait of its run, the one for its wallet in practice, lasted the whole lock_timeout. */
  readonly lockWaitRanOut?: true;
}

/** Put off by a transient failure of its own. */
const DEFERRED: Handled = { outcome: undefined, holdsWallet: true };
/** Put off because a lock, its wallet's, stayed held by another transaction past lock_timeout. */
const LOCK_WAIT_RAN_OUT: Handled = { outcome: undefined, holdsWallet: true, lockWaitRanOut: true };
/** Its settlement and its recovery both failed: it stays due, undecided. */
const NOT_RECORDED: Handled = { outcome: undefined, holdsWallet: true };

/** How a candidate put off by `error` is left. */
function deferredBy(error: unknown): Handled {
  return error instanceof TransientFailureError && error.reason === 'LOCK_TIMEOUT'
    ? LOCK_WAIT_RAN_OUT
    : DEFERRED;
}

/**
 * How long a wallet whose lock wait ran out is read only while its row is free: six lock timeouts
 * (5 s each). Within it, a wallet still locked costs no lock wait at all, and one released is read
 * on the next pass; after it, the read and the lock wait are as for any wallet, so a wallet that is
 * only very busy never stays out longer than this. Each instance keeps its own, and a restart
 * forgets them at the cost of one more lock wait.
 */
export const LOCKED_WALLET_WINDOW_MS = 30_000;

/** A candidate whose claim brought no row back; its wallet is left alone. */
function skippedOnClaim(candidate: WagerTransaction): Resolution {
  return { outcome: 'SKIPPED', transaction: candidate, heldElsewhere: true };
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be an integer of at least 1`);
  }
}

/** What the retry works with: the ports it reads and writes through, and its limits. */
export interface RetryPendingReferencesDependencies {
  readonly runner: TransactionRunner;
  readonly wallets: WalletRepository;
  readonly transactions: WagerTransactionRepository;
  readonly outbox: OutboxRepository;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly metrics: Metrics;
  readonly logger: ApplicationLogger;
  readonly options: RetryPendingReferencesOptions;
}

/**
 * The scheduled retry of PENDING_REFERENCE transactions. Every candidate is settled in a SQL
 * transaction of its own that first claims the waiting row, then locks its wallet and re-reads the
 * transaction under that lock, as the apply use case does. The claim never waits: a row another
 * instance holds, or that no longer waits, is skipped, so instances running at the same time share
 * the candidates instead of queueing on the same wallet. Lock order: the waiting row, then its
 * wallet. No other path locks a waiting row, and the FOR KEY SHARE of a foreign key check does not
 * conflict with the claim, so no one holding a wallet ever waits for a claimed row.
 *
 * A transient failure writes nothing and counts no attempt: the transaction is still due on the
 * next pass. One tied to the candidate (a lock wait past lock_timeout, a deadlock, a serialization
 * failure) leaves it, and the later candidates of its wallet, for the next pass, and the pass goes
 * on with the other wallets; any other stops the pass. Any other
 * failure is recovered in a new run under the same lock: the transaction waits one more backoff
 * step, or at the retry limit becomes FAILED; when the recovery fails too, the transaction and the
 * later candidates of its wallet wait for the next pass. A pass in which neither could record any
 * of its due transactions throws PendingReferencesStalledError, so the loop backs off instead of
 * reading the same rows again at once.
 *
 * Nothing is written for a wallet locked elsewhere, so its rows stay due and in front. Two things
 * keep them from holding back every other wallet. The read gives the wallets turns, one row each
 * per turn, within a bounded head of the rows due first, so no wallet keeps the other rows of that
 * head out of a batch. And once a lock wait of a wallet ran out, the next reads of this instance
 * leave its rows out while its row is still locked, for LOCKED_WALLET_WINDOW_MS: the wait is not
 * repeated on every pass. That check never waits, and the lock it takes on a free wallet is released
 * before the rows are read: it holds wallet locks only for the probe, never while it waits for
 * anything, so it closes no cycle with the lock order above. Neither decides anything; the claim,
 * the wallet lock and the re-read under it still do.
 */
export class RetryPendingReferencesUseCase implements RetryPendingReferences {
  private readonly runner: TransactionRunner;
  private readonly wallets: WalletRepository;
  private readonly transactions: WagerTransactionRepository;
  private readonly outbox: OutboxRepository;
  private readonly clock: Clock;
  private readonly ids: IdGenerator;
  private readonly metrics: Metrics;
  private readonly logger: ApplicationLogger;
  private readonly options: RetryPendingReferencesOptions;
  private readonly settlement: WagerTransactionSettlement;
  /** Wallets whose lock wait ran out, with the end of their window (epoch ms of the clock). */
  private readonly lockedWallets = new Map<string, number>();

  constructor(dependencies: RetryPendingReferencesDependencies) {
    const { options } = dependencies;
    assertPositiveInteger(options.maxAttempts, 'maxAttempts');
    assertPositiveInteger(options.batchSize, 'batchSize');
    this.runner = dependencies.runner;
    this.wallets = dependencies.wallets;
    this.transactions = dependencies.transactions;
    this.outbox = dependencies.outbox;
    this.clock = dependencies.clock;
    this.ids = dependencies.ids;
    this.metrics = dependencies.metrics;
    this.logger = dependencies.logger;
    this.options = options;
    this.settlement = new WagerTransactionSettlement(this.transactions, this.ids);
  }

  async runOnce(stopRequested?: AbortSignal): Promise<RetryPendingReferencesReport> {
    const now = this.clock.now();
    const skipWhileLocked = this.walletsInWindow(now);
    let due: WagerTransaction[];
    try {
      due = await this.runner.run(() =>
        this.transactions.findDuePendingReferences(now, this.options.batchSize, {
          skipWhileLocked,
        }),
      );
    } catch (error) {
      this.throwIfTransient(error);
      throw error;
    }

    const counts: { -readonly [K in keyof OutcomeCounts]: number } = {
      processed: 0,
      rejected: 0,
      rescheduled: 0,
      failed: 0,
      skipped: 0,
    };
    // In sequence, in the order read: each wallet's rows in the order they are due, which is the
    // only order a reference needs, because a reference is always of the same wallet. A
    // transaction resolved here is committed before the next one, which may reference it, is
    // read. Once one candidate of a wallet is left unresolved (held by another instance, put off
    // by a transient failure, or not recorded because its settlement and recovery both failed),
    // the later ones of that wallet wait for the next pass instead of being decided against it.
    const heldWallets = new Set<string>();
    let examined = 0;
    let recorded = 0;
    for (const candidate of due) {
      // On shutdown: one candidate can wait up to lock_timeout, a whole batch far longer.
      if (stopRequested?.aborted === true) {
        break;
      }
      if (heldWallets.has(candidate.walletId)) {
        continue;
      }
      examined += 1;
      const { outcome, holdsWallet, lockWaitRanOut } = await this.resolve(candidate);
      if (holdsWallet) {
        heldWallets.add(candidate.walletId);
      }
      if (lockWaitRanOut === true) {
        this.lockedWallets.set(
          candidate.walletId,
          this.clock.now().getTime() + LOCKED_WALLET_WINDOW_MS,
        );
      }
      if (outcome !== undefined) {
        counts[COUNTED_AS[outcome]] += 1;
        recorded += 1;
      }
    }
    if (examined > 0 && recorded === 0 && stopRequested?.aborted !== true) {
      // Every candidate is still due and would be read again at once: the loop backs off instead.
      throw new PendingReferencesStalledError();
    }
    // A candidate whose settlement and recovery both failed is examined but counted nowhere else.
    return { examined, ...counts };
  }

  /** The wallets still in their window at `now`; the ones whose window ended are forgotten. */
  private walletsInWindow(now: Date): string[] {
    for (const [walletId, until] of this.lockedWallets) {
      if (until <= now.getTime()) {
        this.lockedWallets.delete(walletId);
      }
    }
    return [...this.lockedWallets.keys()];
  }

  /** One candidate, from settlement to log line. */
  private async resolve(candidate: WagerTransaction): Promise<Handled> {
    const startedAt = performance.now();
    // The one of the request that stored it, shared by the events and log lines of the resolution;
    // a new one for a row stored before it was kept.
    const correlationId = candidate.correlationId ?? this.ids.next();
    let resolution: Resolution;
    try {
      resolution = await this.runner.run(() => this.settle(candidate, correlationId));
    } catch (error) {
      if (this.deferOrRethrowTransient(candidate, correlationId, 'SETTLE', error)) {
        return deferredBy(error);
      }
      this.logFailure(candidate, correlationId, 'SETTLE', error);
      try {
        resolution = await this.runner.run(() => this.recover(candidate));
      } catch (recoveryError) {
        if (this.deferOrRethrowTransient(candidate, correlationId, 'RECOVER', recoveryError)) {
          return deferredBy(recoveryError);
        }
        // The transaction is unchanged and still due: the next pass evaluates it again.
        this.logFailure(candidate, correlationId, 'RECOVER', recoveryError);
        return NOT_RECORDED;
      }
    }
    this.record(resolution, correlationId, performance.now() - startedAt);
    return { outcome: resolution.outcome, holdsWallet: resolution.heldElsewhere === true };
  }

  /** The body of a settlement run, in the statement order the schema demands. */
  private async settle(candidate: WagerTransaction, correlationId: string): Promise<Resolution> {
    const wallet = await this.claimAndLock(candidate);
    if (wallet === undefined) {
      return skippedOnClaim(candidate);
    }
    // Read right after the lock and shared by the transaction, the ledger entry and the events.
    const now = this.clock.now();
    const tx = await this.reread(candidate.id);
    if (!tx.isReferenceRetryDue(now)) {
      return { outcome: 'SKIPPED', transaction: tx };
    }

    const settlement = await this.settlement.settle(tx, wallet, now);
    let movement: SettledMovement | undefined;
    if (settlement.type === 'DECIDED') {
      movement = settledMovement(settlement);
    } else if (
      settlement.referenceFound !== true &&
      tx.hasExhaustedReferenceAttempts(this.options.maxAttempts)
    ) {
      tx.reject(FailureCode.ReferenceNotFound, wallet.balance, now);
    } else {
      // Below the limit, or past it with the reference stored and not decided yet. That wait
      // ends: the reference has a limit of its own, and only a ROLLBACK has a reference that can
      // be waiting (a WIN or REFUND, whose own reference is a BET, which never waits).
      tx.scheduleReferenceRetry(now);
      await this.transactions.update(tx);
      // WagerTransactionPendingReference went out when the wait started; a retry publishes nothing.
      return { outcome: 'RESCHEDULED', transaction: tx };
    }

    // The transaction is PROCESSED before its ledger entry is written: the ledger trigger checks it.
    await this.transactions.update(tx);
    if (movement !== undefined) {
      await this.wallets.applyMovement(wallet, movement.entry, movement.counterpart);
    }
    await this.outbox.insertAll(
      this.settlement
        .eventsOf(tx, wallet, movement?.entry, { correlationId }, now)
        .map((event) => OutboxMessage.enqueue(event)),
    );
    const outcome = tx.status === WagerTransactionStatus.Processed ? 'PROCESSED' : 'REJECTED';
    return { outcome, transaction: tx };
  }

  /**
   * After a settlement failed with an error a retry of the run would not fix: under the same lock,
   * a transaction still due waits one more step, or fails at the limit. FAILED has no event.
   */
  private async recover(candidate: WagerTransaction): Promise<Resolution> {
    if ((await this.claimAndLock(candidate)) === undefined) {
      return skippedOnClaim(candidate);
    }
    const now = this.clock.now();
    const tx = await this.reread(candidate.id);
    if (!tx.isReferenceRetryDue(now)) {
      return { outcome: 'SKIPPED', transaction: tx };
    }
    if (tx.hasExhaustedReferenceAttempts(this.options.maxAttempts)) {
      tx.fail(FailureCode.InfrastructureFailure, now);
      await this.transactions.update(tx);
      return { outcome: 'FAILED', transaction: tx };
    }
    tx.scheduleReferenceRetry(now);
    await this.transactions.update(tx);
    return { outcome: 'RESCHEDULED', transaction: tx };
  }

  /**
   * The claim of the waiting row, without waiting, then the lock of its wallet, which waits as in
   * the apply use case: both before anything is read or written about the transaction. Undefined,
   * with the wallet left alone, when another transaction holds the row or it no longer waits.
   */
  private async claimAndLock(candidate: WagerTransaction): Promise<Wallet | undefined> {
    if (!(await this.transactions.claimPendingReference(candidate.id))) {
      return undefined;
    }
    const wallet = await this.wallets.lockById(candidate.walletId);
    if (wallet === undefined) {
      // The foreign key keeps the wallet of a stored transaction, and wallets are never deleted.
      throw new Error('the wallet of a waiting transaction does not exist');
    }
    return wallet;
  }

  /** The committed state of the transaction, read under its claim and the wallet lock. */
  private async reread(id: string): Promise<WagerTransaction> {
    const tx = await this.transactions.findById(id);
    if (tx === undefined) {
      // Wager transactions are never deleted.
      throw new Error('a waiting transaction no longer exists');
    }
    return tx;
  }

  /** Counts a transient failure and rethrows it: the pass stops and the loop backs off. */
  private throwIfTransient(error: unknown): void {
    if (error instanceof TransientFailureError) {
      this.metrics.increment('transient_failures_total', { reason: error.reason });
      throw error;
    }
  }

  /**
   * A transient failure of the candidate is counted and logged, and true defers it to the next
   * pass; any other transient failure is counted and rethrown; false for one that is not transient.
   */
  private deferOrRethrowTransient(
    candidate: WagerTransaction,
    correlationId: string,
    step: Step,
    error: unknown,
  ): boolean {
    if (!(error instanceof TransientFailureError) || !CANDIDATE_FAILURES.has(error.reason)) {
      this.throwIfTransient(error);
      return false;
    }
    this.metrics.increment('transient_failures_total', { reason: error.reason });
    this.logger.warn(
      { ...this.identity(candidate, correlationId), step, ...safeErrorFields(error) },
      'pending reference resolution deferred',
    );
    return true;
  }

  /** One log line and the metrics of a committed resolution. No playerId, amount or balance. */
  private record(resolution: Resolution, correlationId: string, durationMs: number): void {
    const { outcome, transaction: tx } = resolution;
    const fields: LogFields = {
      ...this.identity(tx, correlationId),
      outcome,
      status: tx.status,
      ...(tx.failureCode === undefined ? {} : { failureCode: tx.failureCode }),
      attempts: tx.attempts,
      durationMs,
    };
    switch (outcome) {
      case 'PROCESSED':
      case 'REJECTED':
        this.metrics.increment('pending_references_resolved_total', { status: tx.status });
        this.logger.info(fields, 'pending reference handled');
        return;
      case 'FAILED':
        this.metrics.increment('pending_references_resolved_total', { status: tx.status });
        this.logger.error(fields, 'pending reference handled');
        return;
      case 'RESCHEDULED':
        this.metrics.increment('pending_reference_retries_total');
        this.logger.info(fields, 'pending reference handled');
        return;
      case 'SKIPPED':
        this.logger.debug(fields, 'pending reference handled');
        return;
    }
  }

  private logFailure(
    candidate: WagerTransaction,
    correlationId: string,
    step: Step,
    error: unknown,
  ): void {
    this.logger.error(
      { ...this.identity(candidate, correlationId), step, ...safeErrorFields(error) },
      'pending reference resolution failed',
    );
  }

  private identity(tx: WagerTransaction, correlationId: string): LogFields {
    return {
      correlationId,
      transactionId: tx.id,
      walletId: tx.walletId,
      providerId: tx.providerId,
      externalTransactionId: tx.externalTransactionId,
      kind: tx.kind,
    };
  }
}
