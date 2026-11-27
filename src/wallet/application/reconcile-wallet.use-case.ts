import type { ApplicationLogger } from '../../shared/application-logger.ts';
import type { Metrics } from '../../shared/metrics.ts';
import { MoneySum } from '../../shared/money-sum.ts';
import type { TransactionRunner } from '../../shared/transaction-runner.ts';
import type { LedgerReader } from '../domain/ledger-reader.ts';
import type { WalletRepository } from '../domain/wallet-repository.ts';
import type {
  ReconcileWallet,
  ReconcileWalletOutcome,
  ReconciliationReport,
} from './wallet.contract.ts';

/**
 * Compares the stored balance with the one rebuilt from the ledger (credits minus debits) and
 * checks that every entry has the house counterpart that cancels it. Either divergence is
 * reported, logged and counted, never corrected.
 */
export class ReconcileWalletUseCase implements ReconcileWallet {
  constructor(
    private readonly runner: TransactionRunner,
    private readonly wallets: WalletRepository,
    private readonly ledger: LedgerReader,
    private readonly metrics: Metrics,
    private readonly logger: ApplicationLogger,
  ) {}

  async execute(walletId: string): Promise<ReconcileWalletOutcome> {
    const outcome = await this.runner.run(async (): Promise<ReconcileWalletOutcome> => {
      // The wallet lock keeps movements out between reading the balance and summing the ledger:
      // under READ COMMITTED, an entry committed between the two statements would look like a
      // divergence. The sums and the counterpart check are one statement, so one snapshot.
      const wallet = await this.wallets.lockById(walletId);
      if (wallet === undefined) {
        return { type: 'WALLET_NOT_FOUND' };
      }
      const summary = await this.ledger.summarize(wallet.id, wallet.currency);
      // As sums: credits past the range of Money must not stop the report, and a tampered ledger
      // must come out as a difference, however large.
      const calculatedBalance = summary.totalCredits.subtract(summary.totalDebits);
      const difference = MoneySum.fromMoney(wallet.balance).subtract(calculatedBalance);
      return {
        type: 'RECONCILED',
        report: {
          walletId: wallet.id,
          storedBalance: wallet.balance,
          calculatedBalance,
          difference,
          consistent: difference.isZero() && summary.unbalancedEntries === 0,
          checkedEntries: summary.entryCount,
          unbalancedEntries: summary.unbalancedEntries,
        },
      };
    });

    // Recorded once the run is over, so a reconciliation that failed to finish is never counted.
    if (outcome.type === 'RECONCILED') {
      this.record(outcome.report);
    }
    return outcome;
  }

  /** Log and metrics carry no amounts or balances: only counts and the verdict. */
  private record({
    walletId,
    consistent,
    checkedEntries,
    unbalancedEntries,
  }: ReconciliationReport): void {
    if (!consistent) {
      this.logger.warn(
        { walletId, checkedEntries, unbalancedEntries, consistent },
        'wallet reconciliation found a divergence',
      );
      this.metrics.increment('wallet_reconciliation_divergences_total');
    }
    this.metrics.increment('wallet_reconciliations_total', { consistent: String(consistent) });
  }
}
