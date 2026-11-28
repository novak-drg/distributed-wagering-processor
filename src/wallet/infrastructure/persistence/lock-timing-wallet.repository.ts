import type { Metrics } from '../../../shared/metrics.ts';
import type { SystemLedgerEntry } from '../../domain/system-ledger-entry.ts';
import type { Wallet } from '../../domain/wallet.ts';
import type { WalletLedgerEntry } from '../../domain/wallet-ledger-entry.ts';
import type { WalletRepository } from '../../domain/wallet-repository.ts';

/**
 * A lockById that took this long was most likely not answered at once: a SELECT ... FOR UPDATE by
 * primary key with no one holding the row usually answers in under 1 ms, so most of the rest waited
 * for another transaction. Under load an unblocked call can pass it too, which makes the count a
 * trend rather than an exact count of conflicts.
 * It is also an upper bound of the latency histograms (LATENCY_BUCKETS_SECONDS, 0.005 s), so the
 * count can be read against what wallet_lock_wait_seconds shows above that bucket.
 */
export const LOCK_WAIT_THRESHOLD_MS = 5;

/**
 * The wallet repository, with the time of every lockById recorded in wallet_lock_wait_seconds and
 * the ones of 5 ms or more counted in wallet_lock_waits_total.
 */
export class LockTimingWalletRepository implements WalletRepository {
  constructor(
    private readonly inner: WalletRepository,
    private readonly metrics: Metrics,
  ) {}

  insert(wallet: Wallet): Promise<void> {
    return this.inner.insert(wallet);
  }

  appendOpeningEntry(entry: WalletLedgerEntry, counterpart: SystemLedgerEntry): Promise<void> {
    return this.inner.appendOpeningEntry(entry, counterpart);
  }

  findById(id: string): Promise<Wallet | undefined> {
    return this.inner.findById(id);
  }

  /** Measured also when the lock fails, so a lock timeout shows up near its 5 s. */
  async lockById(id: string): Promise<Wallet | undefined> {
    const startedAt = performance.now();
    try {
      return await this.inner.lockById(id);
    } finally {
      const elapsedMs = performance.now() - startedAt;
      this.metrics.observe('wallet_lock_wait_seconds', elapsedMs / 1000);
      if (elapsedMs >= LOCK_WAIT_THRESHOLD_MS) {
        this.metrics.increment('wallet_lock_waits_total');
      }
    }
  }

  applyMovement(
    wallet: Wallet,
    entry: WalletLedgerEntry,
    counterpart: SystemLedgerEntry,
  ): Promise<void> {
    return this.inner.applyMovement(wallet, entry, counterpart);
  }
}
