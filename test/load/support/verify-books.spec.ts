import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Money } from '../../../src/shared/money.ts';
import type {
  CurrencyBooks,
  LedgerBooks,
  SideTotals,
} from '../../../src/wallet/domain/ledger-books.ts';
import { SystemAccount } from '../../../src/wallet/domain/system-account.ts';
import { createTestDatabase, type TestDatabase } from '../../integration/support/database.ts';
import {
  insertProcessedTransaction,
  openWallet,
  sqlOf,
} from '../../integration/support/fixtures.ts';
import { doubleEntryBalanced, doubleEntryResult } from './verify.ts';

// The books check on its own: pure cases by hand, and a database where a movement is committed
// without its counterpart, which only happens with the user triggers switched off.

const money = (amount: string) => Money.from({ amount, currency: 'BRL' });
const side = (credits: string, debits: string): SideTotals => ({
  credits: money(credits),
  debits: money(debits),
});

function currencyBooks(overrides: Partial<CurrencyBooks> = {}): CurrencyBooks {
  return {
    currency: 'BRL',
    wallets: side('100.00', '0.00'),
    accounts: {
      [SystemAccount.Funding]: side('0.00', '100.00'),
      [SystemAccount.Stakes]: side('0.00', '0.00'),
      [SystemAccount.Payouts]: side('0.00', '0.00'),
    },
    storedBalances: money('100.00'),
    divergentWallets: 0,
    ...overrides,
  };
}

const booksOf = (currency: CurrencyBooks, unbalancedEntries = 0): LedgerBooks => ({
  currencies: [currency],
  unbalancedEntries,
});

describe('doubleEntryResult', () => {
  test('passes for books that close', () => {
    const result = doubleEntryResult(booksOf(currencyBooks()));
    expect(result.passed).toBe(true);
    expect(result.detail).toBe('1 currencies, 0 entries without counterpart, 0 not closing');
  });

  test('fails with the total of the currency that does not close', () => {
    const result = doubleEntryResult(
      booksOf(
        currencyBooks({ wallets: side('130.00', '0.00'), storedBalances: money('130.00') }),
        1,
      ),
    );
    expect(result.passed).toBe(false);
    expect(result.detail).toBe(
      '1 currencies, 1 entries without counterpart, 1 not closing (BRL total 30.00, 0 divergent wallets)',
    );
  });

  test('fails on divergent wallets even when the totals cancel out', () => {
    const result = doubleEntryResult(booksOf(currencyBooks({ divergentWallets: 2 })));
    expect(result.passed).toBe(false);
    expect(result.detail).toContain('BRL total 0.00, 2 divergent wallets');
  });
});

describe('doubleEntryBalanced on a database', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  test('passes for a wallet opened the way the schema demands', async () => {
    await openWallet(db, { balance: '100.00' });
    expect((await doubleEntryBalanced(db)).passed).toBe(true);
  });

  test('catches a movement committed without its counterpart, without naming a wallet', async () => {
    const { wallet } = await openWallet(db, { balance: '50.00' });
    await db.runner.run(async () => {
      const em = db.runner.transactionalEntityManager();
      const sql = sqlOf(em);
      await sql('ALTER TABLE wallets DISABLE TRIGGER USER');
      await sql('ALTER TABLE wallet_ledger_entries DISABLE TRIGGER USER');
      await insertProcessedTransaction(
        db,
        {
          walletId: wallet.id,
          playerId: wallet.playerId,
          kind: 'WIN',
          amount: '30.00',
          withoutCounterpart: true,
        },
        em,
      );
      await sql('ALTER TABLE wallet_ledger_entries ENABLE TRIGGER USER');
      await sql('ALTER TABLE wallets ENABLE TRIGGER USER');
    });

    const result = await doubleEntryBalanced(db);
    expect(result.passed).toBe(false);
    expect(result.detail).toContain('1 entries without counterpart');
    expect(result.detail).toContain('BRL total 30.00, 0 divergent wallets');
    expect(result.detail).not.toContain(wallet.id);
    expect(result.detail).not.toContain(wallet.playerId);
  });
});
