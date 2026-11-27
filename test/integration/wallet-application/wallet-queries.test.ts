import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { LedgerPageOutcome } from '../../../src/wallet/application/wallet.contract.ts';
import type { WalletLedgerEntry } from '../../../src/wallet/domain/wallet-ledger-entry.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import {
  insertProcessedTransaction,
  newId,
  openEmptyWallet,
  openWallet,
} from '../support/fixtures.ts';
import { markSensitiveAmount } from '../support/log-hygiene.ts';
import { CURRENCY, failureOf, walletApplication } from './support.ts';

// Balances and amounts these tests expect: no log line may hold them.
markSensitiveAmount('0.00', '5.00', '10.00', '25.00', '40.00', '75.00', '80.00', '90.00', '115.00');

// WalletQueriesService over the real repositories: lookups and ledger pages.

let db: TestDatabase;
/** A wallet with five entries: the opening and four movements, versions 1 to 5. */
let walletId: string;

beforeAll(async () => {
  db = await createTestDatabase();
  const { wallet } = await openWallet(db, { balance: '100.00' });
  walletId = wallet.id;
  for (const [kind, amount] of [
    ['BET', '10.00'],
    ['WIN', '25.00'],
    ['BET', '40.00'],
    ['WIN', '5.00'],
  ] as const) {
    await insertProcessedTransaction(db, {
      walletId: wallet.id,
      playerId: wallet.playerId,
      kind,
      amount,
    });
  }
});

afterAll(async () => {
  await db?.drop();
});

interface Page {
  versions: number[];
  hasMore: boolean;
}

function pageOf(
  outcome: LedgerPageOutcome,
): Page & { walletId: string; entries: WalletLedgerEntry[] } {
  if (outcome.type !== 'PAGE') {
    throw new Error(`expected PAGE, got ${outcome.type}`);
  }
  return {
    walletId: outcome.walletId,
    entries: outcome.entries,
    versions: outcome.entries.map((entry) => entry.walletVersion),
    hasMore: outcome.hasMore,
  };
}

describe('byId', () => {
  it('returns the stored wallet, read inside one run', async () => {
    const { wallet: row } = await openWallet(db, { balance: '42.00' });
    const app = walletApplication(db);

    const wallet = await app.queries.byId(row.id);

    expect(app.runner.runs).toBe(1);
    expect({
      id: wallet?.id,
      playerId: wallet?.playerId,
      currency: wallet?.currency,
      balance: wallet?.balance.toJSON(),
      version: wallet?.version,
    }).toEqual({
      id: row.id,
      playerId: row.playerId,
      currency: CURRENCY,
      balance: { amount: '42.00', currency: CURRENCY },
      version: 1,
    });
  });

  it('returns undefined for an unknown id and for an id that is not a UUID, without failing', async () => {
    const app = walletApplication(db);

    expect(await app.queries.byId(newId())).toBeUndefined();
    expect(await app.queries.byId('not-a-uuid')).toBeUndefined();
    expect(app.runner.runs).toBe(2);
  });
});

describe('ledger', () => {
  it('walks the pages in walletVersion order, with hasMore false only on the last one', async () => {
    const app = walletApplication(db);

    const first = pageOf(await app.queries.ledger(walletId, { limit: 2 }));
    const second = pageOf(await app.queries.ledger(walletId, { afterWalletVersion: 2, limit: 2 }));
    const last = pageOf(await app.queries.ledger(walletId, { afterWalletVersion: 4, limit: 2 }));

    expect(app.runner.runs).toBe(3);
    expect([first, second, last].map(({ versions, hasMore }) => ({ versions, hasMore }))).toEqual([
      { versions: [1, 2], hasMore: true },
      { versions: [3, 4], hasMore: true },
      { versions: [5], hasMore: false },
    ]);
    expect(first.walletId).toBe(walletId);
    // The pages chain: each entry starts where the one before it ended.
    const entries = [...first.entries, ...second.entries, ...last.entries];
    expect(
      entries.map((entry) => [
        entry.direction,
        entry.money.toJSON().amount,
        entry.balanceBefore.toJSON().amount,
        entry.balanceAfter.toJSON().amount,
      ]),
    ).toEqual([
      ['CREDIT', '100.00', '0.00', '100.00'],
      ['DEBIT', '10.00', '100.00', '90.00'],
      ['CREDIT', '25.00', '90.00', '115.00'],
      ['DEBIT', '40.00', '115.00', '75.00'],
      ['CREDIT', '5.00', '75.00', '80.00'],
    ]);
  });

  it('says hasMore false when the page ends exactly at the last entry, and true one entry before', async () => {
    const app = walletApplication(db);

    const exact = pageOf(await app.queries.ledger(walletId, { limit: 5 }));
    const oneShort = pageOf(await app.queries.ledger(walletId, { limit: 4 }));
    const wide = pageOf(await app.queries.ledger(walletId, { limit: 200 }));
    const pastTheEnd = pageOf(
      await app.queries.ledger(walletId, { afterWalletVersion: 5, limit: 2 }),
    );

    expect(exact).toMatchObject({ versions: [1, 2, 3, 4, 5], hasMore: false });
    expect(oneShort).toMatchObject({ versions: [1, 2, 3, 4], hasMore: true });
    expect(wide).toMatchObject({ versions: [1, 2, 3, 4, 5], hasMore: false });
    expect(pastTheEnd).toMatchObject({ versions: [], hasMore: false });
  });

  it('returns an empty page for a wallet without entries', async () => {
    const { wallet } = await openEmptyWallet(db);
    const app = walletApplication(db);

    const page = pageOf(await app.queries.ledger(wallet.id, { limit: 50 }));

    expect(page).toMatchObject({ walletId: wallet.id, versions: [], hasMore: false });
  });

  it('answers WALLET_NOT_FOUND for an unknown id and for an id that is not a UUID', async () => {
    const app = walletApplication(db);

    expect(await app.queries.ledger(newId(), { limit: 50 })).toEqual({ type: 'WALLET_NOT_FOUND' });
    expect(await app.queries.ledger('not-a-uuid', { limit: 50 })).toEqual({
      type: 'WALLET_NOT_FOUND',
    });
    expect(app.runner.runs).toBe(2);
  });

  it('refuses a limit below 1 before any I/O', async () => {
    const app = walletApplication(db);

    expect(await failureOf(app.queries.ledger(walletId, { limit: 0 }))).toBeInstanceOf(RangeError);
    expect(await failureOf(app.queries.ledger(walletId, { limit: 1.5 }))).toBeInstanceOf(
      RangeError,
    );
    expect(app.runner.runs).toBe(0);
  });
});
