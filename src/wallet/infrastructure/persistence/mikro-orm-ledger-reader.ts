import { Injectable } from '@nestjs/common';
import { MikroOrmTransactionRunner } from '../../../database/mikro-orm-transaction-runner.ts';
import { isUuid } from '../../../database/uuid.ts';
import { MoneySum } from '../../../shared/money-sum.ts';
import type { LedgerPage, LedgerReader, LedgerSummary } from '../../domain/ledger-reader.ts';
import type { WalletLedgerEntry } from '../../domain/wallet-ledger-entry.ts';
import { ledgerEntryFromRow } from './wallet-ledger-entry.mapper.ts';
import { WalletLedgerEntryRecord } from './wallet-ledger-entry.record.ts';

interface SummaryRow {
  entry_count: number;
  total_credits: string;
  total_debits: string;
  unbalanced_entries: number;
}

// Casts in SQL: raw queries hand count(*) and numeric back unparsed. The sums leave as text with
// 2 places, zero included, so they never pass through a JS number, and become MoneySum: a sum of
// entries may pass the NUMERIC(19,2) range of one balance. The counterpart is joined by
// its primary key, so each entry stays one row; an entry is unbalanced when its counterpart is
// missing or does not cancel it. The account is not checked: it classifies, it does not balance.
const SUMMARY_SQL = `SELECT count(*)::integer AS entry_count,
       COALESCE(SUM(e.amount) FILTER (WHERE e.direction = 'CREDIT'), 0)::numeric(38,2)::text AS total_credits,
       COALESCE(SUM(e.amount) FILTER (WHERE e.direction = 'DEBIT'), 0)::numeric(38,2)::text AS total_debits,
       count(*) FILTER (
         WHERE s.wallet_entry_id IS NULL
            OR s.transaction_id <> e.transaction_id
            OR s.amount <> e.amount
            OR s.currency <> e.currency
            OR s.direction = e.direction
       )::integer AS unbalanced_entries
  FROM wallet_ledger_entries e
  LEFT JOIN system_ledger_entries s ON s.wallet_entry_id = e.id
 WHERE e.wallet_id = ?`;

@Injectable()
export class MikroOrmLedgerReader implements LedgerReader {
  constructor(private readonly runner: MikroOrmTransactionRunner) {}

  async listEntries(walletId: string, page: LedgerPage): Promise<WalletLedgerEntry[]> {
    const { afterWalletVersion, limit } = page;
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError('limit must be an integer of at least 1');
    }
    if (
      afterWalletVersion !== undefined &&
      (!Number.isSafeInteger(afterWalletVersion) || afterWalletVersion < 0)
    ) {
      throw new RangeError('afterWalletVersion must be a non-negative integer');
    }
    if (!isUuid(walletId)) {
      return [];
    }
    const em = this.runner.entityManager();
    const rows = await em.find(
      WalletLedgerEntryRecord,
      afterWalletVersion === undefined
        ? { walletId }
        : { walletId, walletVersion: { $gt: afterWalletVersion } },
      { orderBy: { walletVersion: 'asc' }, limit, disableIdentityMap: true },
    );
    return rows.map(ledgerEntryFromRow);
  }

  async summarize(walletId: string, currency: string): Promise<LedgerSummary> {
    if (!isUuid(walletId)) {
      const zero = MoneySum.zero(currency);
      return { entryCount: 0, totalCredits: zero, totalDebits: zero, unbalancedEntries: 0 };
    }
    const em = this.runner.entityManager();
    const [row] = await em.execute<SummaryRow[]>(SUMMARY_SQL, [walletId]);
    if (row === undefined) {
      throw new Error('the ledger summary query returned no row');
    }
    return {
      entryCount: row.entry_count,
      totalCredits: MoneySum.from({ amount: row.total_credits, currency }),
      totalDebits: MoneySum.from({ amount: row.total_debits, currency }),
      unbalancedEntries: row.unbalanced_entries,
    };
  }
}
