import type { ApplicationLogger } from '../../shared/application-logger.ts';
import type { Metrics } from '../../shared/metrics.ts';
import { MoneySum } from '../../shared/money-sum.ts';
import type { TransactionRunner } from '../../shared/transaction-runner.ts';
import type { LedgerReader } from '../domain/ledger-reader.ts';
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
    private readonly ledger: LedgerReader,
    private readonly metrics: Metrics,
    private readonly logger: ApplicationLogger,
  ) {}

  async execute(walletId: string): Promise<ReconcileWalletOutcome> {
    const outcome = await this.runner.run(async (): Promise<ReconcileWalletOutcome> => {
      // Balance and ledger from one statement, so from one snapshot: under READ COMMITTED, two
      // statements could see a movement committed between them as a divergence. No wallet lock,
      // so movements of the wallet do not wait while the ledger is summed.
      const read = await this.ledger.balanceAndSummary(walletId);
      if (read === undefined) {
        return { type: 'WALLET_NOT_FOUND' };
      }
      const { storedBalance, summary } = read;
      // As sums: credits past the range of Money must not stop the report, and a tampered ledger
      // must come out as a difference, however large.
      const calculatedBalance = summary.totalCredits.subtract(summary.totalDebits);
      const difference = MoneySum.fromMoney(storedBalance).subtract(calculatedBalance);
      return {
        type: 'RECONCILED',
        report: {
          walletId: read.walletId,
          storedBalance,
          calculatedBalance,
          difference,
          // One verdict for two checks: the balance against its ledger (difference) and the house
          // counterpart of every entry (unbalancedEntries). A balance that matches can still sit on
          // entries without their counterpart, and either defect must reach the divergence log and
          // metric; the two fields say which one it was.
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
