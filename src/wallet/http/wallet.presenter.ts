import { errorResult } from '../../http/error-body.ts';
import type { HttpResult } from '../../http/http-result.ts';
import { encodeLedgerCursor } from '../../http/ledger-cursor.ts';
import type { MoneyProps } from '../../shared/money.ts';
import type {
  LedgerPageOutcome,
  OpenWalletOutcome,
  ReconcileWalletOutcome,
} from '../application/wallet.contract.ts';
import type { LedgerDirection } from '../domain/ledger-direction.ts';
import type { Wallet } from '../domain/wallet.ts';
import type { WalletLedgerEntry } from '../domain/wallet-ledger-entry.ts';

export interface WalletBody {
  id: string;
  playerId: string;
  balance: MoneyProps;
  version: number;
}

export interface LedgerItemBody {
  id: string;
  transactionId: string;
  direction: LedgerDirection;
  money: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  walletVersion: number;
  createdAt: string;
}

export interface LedgerPageBody {
  walletId: string;
  items: LedgerItemBody[];
  /** Null on the last page. */
  nextCursor: string | null;
}

export interface ReconciliationBody {
  walletId: string;
  storedBalance: MoneyProps;
  calculatedBalance: MoneyProps;
  difference: MoneyProps;
  consistent: boolean;
  checkedEntries: number;
  unbalancedEntries: number;
}

const walletNotFound = (): HttpResult =>
  errorResult(404, 'WALLET_NOT_FOUND', 'the wallet does not exist');

function walletBody(wallet: Wallet): WalletBody {
  return {
    id: wallet.id,
    playerId: wallet.playerId,
    balance: wallet.balance.toJSON(),
    version: wallet.version,
  };
}

function ledgerItem(entry: WalletLedgerEntry): LedgerItemBody {
  return {
    id: entry.id,
    transactionId: entry.transactionId,
    direction: entry.direction,
    money: entry.money.toJSON(),
    balanceBefore: entry.balanceBefore.toJSON(),
    balanceAfter: entry.balanceAfter.toJSON(),
    walletVersion: entry.walletVersion,
    createdAt: entry.createdAt.toISOString(),
  };
}

/** 201 with the new wallet, or 409 WALLET_ALREADY_EXISTS. */
export function presentOpenOutcome(outcome: OpenWalletOutcome): HttpResult {
  switch (outcome.type) {
    case 'OPENED':
      return { status: 201, body: walletBody(outcome.wallet) };
    case 'ALREADY_EXISTS':
      return errorResult(
        409,
        'WALLET_ALREADY_EXISTS',
        'a wallet for this player and currency already exists',
      );
  }
}

/** 200 with the wallet, or 404 WALLET_NOT_FOUND. */
export function presentWallet(wallet: Wallet | undefined): HttpResult {
  return wallet === undefined ? walletNotFound() : { status: 200, body: walletBody(wallet) };
}

/**
 * 200 with one ledger page, or 404 WALLET_NOT_FOUND. The cursor points after the last item, in
 * this wallet's ledger only.
 */
export function presentLedgerPage(outcome: LedgerPageOutcome): HttpResult {
  if (outcome.type === 'WALLET_NOT_FOUND') {
    return walletNotFound();
  }
  const last = outcome.entries.at(-1);
  if (outcome.hasMore && last === undefined) {
    throw new Error('a ledger page with more entries after it cannot be empty');
  }
  const body: LedgerPageBody = {
    walletId: outcome.walletId,
    items: outcome.entries.map(ledgerItem),
    nextCursor:
      outcome.hasMore && last !== undefined
        ? encodeLedgerCursor(outcome.walletId, last.walletVersion)
        : null,
  };
  return { status: 200, body };
}

/** 200 with the report, also when it is divergent; or 404 WALLET_NOT_FOUND. */
export function presentReconciliation(outcome: ReconcileWalletOutcome): HttpResult {
  if (outcome.type === 'WALLET_NOT_FOUND') {
    return walletNotFound();
  }
  const { report } = outcome;
  const body: ReconciliationBody = {
    walletId: report.walletId,
    storedBalance: report.storedBalance.toJSON(),
    calculatedBalance: report.calculatedBalance.toJSON(),
    difference: report.difference.toJSON(),
    consistent: report.consistent,
    checkedEntries: report.checkedEntries,
    unbalancedEntries: report.unbalancedEntries,
  };
  return { status: 200, body };
}
