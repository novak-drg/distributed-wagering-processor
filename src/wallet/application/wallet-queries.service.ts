import type { TransactionRunner } from '../../shared/transaction-runner.ts';
import type { LedgerReader } from '../domain/ledger-reader.ts';
import type { Wallet } from '../domain/wallet.ts';
import type { WalletRepository } from '../domain/wallet-repository.ts';
import type { LedgerPageOutcome, LedgerPageRequest, WalletQueries } from './wallet.contract.ts';

/**
 * Wallet reads. Each one runs inside the runner, so every database failure leaves classified
 * (transient or PersistenceError) and never as a raw driver error.
 */
export class WalletQueriesService implements WalletQueries {
  constructor(
    private readonly runner: TransactionRunner,
    private readonly wallets: WalletRepository,
    private readonly ledgerReader: LedgerReader,
  ) {}

  byId(walletId: string): Promise<Wallet | undefined> {
    return this.runner.run(() => this.wallets.findById(walletId));
  }

  /** Entries ascending by walletVersion; one extra entry is read to know whether more follow. */
  async ledger(walletId: string, page: LedgerPageRequest): Promise<LedgerPageOutcome> {
    const { afterWalletVersion, limit } = page;
    // Checked here too: with limit + 1 read, a limit of 0 would pass the reader's own check.
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError('limit must be an integer of at least 1');
    }
    return this.runner.run(async (): Promise<LedgerPageOutcome> => {
      const wallet = await this.wallets.findById(walletId);
      if (wallet === undefined) {
        return { type: 'WALLET_NOT_FOUND' };
      }
      const entries = await this.ledgerReader.listEntries(wallet.id, {
        afterWalletVersion,
        limit: limit + 1,
      });
      return {
        type: 'PAGE',
        walletId: wallet.id,
        entries: entries.slice(0, limit),
        hasMore: entries.length > limit,
      };
    });
  }
}
