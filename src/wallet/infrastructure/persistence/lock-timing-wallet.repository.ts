import type { Metrics } from '../../../shared/metrics.ts';
import type { SystemLedgerEntry } from '../../domain/system-ledger-entry.ts';
import type { Wallet } from '../../domain/wallet.ts';
import type { WalletLedgerEntry } from '../../domain/wallet-ledger-entry.ts';
import type { WalletRepository } from '../../domain/wallet-repository.ts';

/** The wallet repository, with the time of every lockById recorded in wallet_lock_wait_seconds. */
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

  /** Observed also when the lock fails, so a lock timeout shows up near its 5 s. */
  async lockById(id: string): Promise<Wallet | undefined> {
    const startedAt = performance.now();
    try {
      return await this.inner.lockById(id);
    } finally {
      this.metrics.observe('wallet_lock_wait_seconds', (performance.now() - startedAt) / 1000);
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
