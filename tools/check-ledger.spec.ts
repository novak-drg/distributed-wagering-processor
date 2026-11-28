import { describe, expect, it } from 'bun:test';
import { DriverException } from '@mikro-orm/core';
import { ConfigError, loadConfig } from '../src/config/env.schema.ts';
import {
  buildMikroOrmOptions,
  KEEPALIVE_INITIAL_DELAY_MS,
  POOL_MAX_CONNECTIONS,
} from '../src/database/mikro-orm.config.ts';
import { TimeoutClosingClient } from '../src/database/timeout-closing-client.ts';
import { MoneySum } from '../src/shared/money-sum.ts';
import { checkLedgerBooks } from '../src/wallet/application/check-ledger-books.ts';
import type { CurrencyBooks, LedgerBooks } from '../src/wallet/domain/ledger-books.ts';
import {
  checkLedger,
  EXIT_CODES,
  failureFields,
  LEDGER_CHECK_CONNECT_TIMEOUT_MS,
  LEDGER_CHECK_QUERY_TIMEOUT_MS,
  LEDGER_CHECK_STATEMENT_TIMEOUT_MS,
  type LedgerCheckWriters,
  ledgerCheckOrmOptions,
  ledgerCheckOutput,
} from './check-ledger.ts';

function money(amount: string, currency: string): MoneySum {
  return MoneySum.from({ amount, currency });
}

function currencyBooks(
  currency: string,
  [walletCredits, walletDebits]: readonly [string, string],
  funding: string,
  stakes: string,
  stored: string,
  divergentWallets = 0,
): CurrencyBooks {
  const zero = money('0.00', currency);
  return {
    currency,
    wallets: { credits: money(walletCredits, currency), debits: money(walletDebits, currency) },
    accounts: {
      FUNDING: { credits: zero, debits: money(funding, currency) },
      STAKES: { credits: money(stakes, currency), debits: zero },
      PAYOUTS: { credits: zero, debits: zero },
    },
    storedBalances: money(stored, currency),
    divergentWallets,
  };
}

const ZERO_SIDE = { credits: '0.00', debits: '0.00' };

describe('ledgerCheckOutput', () => {
  it('prints balanced books as aggregates by currency, account and side, amounts as text', () => {
    const books: LedgerBooks = {
      currencies: [currencyBooks('BRL', ['100.00', '25.00'], '100.00', '25.00', '75.00')],
      unbalancedEntries: 0,
    };

    const output = ledgerCheckOutput(books, checkLedgerBooks(books));

    expect(output).toEqual({
      balanced: true,
      unbalancedEntries: 0,
      currencies: [
        {
          currency: 'BRL',
          wallets: { credits: '100.00', debits: '25.00' },
          accounts: {
            FUNDING: { credits: '0.00', debits: '100.00' },
            STAKES: { credits: '25.00', debits: '0.00' },
            PAYOUTS: ZERO_SIDE,
          },
          storedBalances: '75.00',
          divergentWallets: 0,
          total: '0.00',
          storedBalancesMatch: true,
          balanced: true,
        },
      ],
    });
    expect(JSON.stringify(output)).not.toMatch(/:\s*-?\d+\.\d+[,}]/);
  });

  it('prints open books with the signed total of the currency that does not close', () => {
    // USD: a BET of 5.00 without its STAKES credit.
    const books: LedgerBooks = {
      currencies: [
        currencyBooks('BRL', ['100.00', '25.00'], '100.00', '25.00', '75.00'),
        currencyBooks('USD', ['50.00', '5.00'], '50.00', '0.00', '45.00'),
      ],
      unbalancedEntries: 1,
    };

    const output = ledgerCheckOutput(books, checkLedgerBooks(books));

    expect(output.balanced).toBe(false);
    expect(output.unbalancedEntries).toBe(1);
    expect(
      output.currencies.map(({ currency, total, balanced }) => ({ currency, total, balanced })),
    ).toEqual([
      { currency: 'BRL', total: '0.00', balanced: true },
      { currency: 'USD', total: '-5.00', balanced: false },
    ]);
  });

  it('prints the count of divergent wallets, which opens the books although every sum closes', () => {
    // Two wallets whose stored balances differ from their entries by +10.00 and -10.00.
    const books: LedgerBooks = {
      currencies: [currencyBooks('BRL', ['100.00', '25.00'], '100.00', '25.00', '75.00', 2)],
      unbalancedEntries: 0,
    };

    const output = ledgerCheckOutput(books, checkLedgerBooks(books));

    expect(output.balanced).toBe(false);
    expect(output.currencies[0]).toMatchObject({
      storedBalances: '75.00',
      divergentWallets: 2,
      total: '0.00',
      storedBalancesMatch: false,
      balanced: false,
    });
  });

  it('prints totals beyond the range of Money exactly, as text', () => {
    // Three wallets opened at 99999999999999999.99, then a BET of 25.00.
    const books: LedgerBooks = {
      currencies: [
        currencyBooks(
          'BRL',
          ['299999999999999999.97', '25.00'],
          '299999999999999999.97',
          '25.00',
          '299999999999999974.97',
        ),
      ],
      unbalancedEntries: 0,
    };

    const output = ledgerCheckOutput(books, checkLedgerBooks(books));

    expect(output.balanced).toBe(true);
    expect(output.currencies[0]).toMatchObject({
      wallets: { credits: '299999999999999999.97', debits: '25.00' },
      accounts: { FUNDING: { credits: '0.00', debits: '299999999999999999.97' } },
      storedBalances: '299999999999999974.97',
      total: '0.00',
      storedBalancesMatch: true,
    });
    expect(JSON.stringify(output)).not.toMatch(/:\s*-?\d+\.\d+[,}]/);
  });

  it('prints an empty database as balanced books without currencies', () => {
    const books: LedgerBooks = { currencies: [], unbalancedEntries: 0 };

    expect(ledgerCheckOutput(books, checkLedgerBooks(books))).toEqual({
      balanced: true,
      unbalancedEntries: 0,
      currencies: [],
    });
  });

  it('refuses a check that misses a currency of the books', () => {
    const books: LedgerBooks = {
      currencies: [currencyBooks('BRL', ['1.00', '0.00'], '1.00', '0.00', '1.00')],
      unbalancedEntries: 0,
    };

    expect(() =>
      ledgerCheckOutput(books, { currencies: [], unbalancedEntries: 0, balanced: true }),
    ).toThrow('the check has no result for a currency of the books');
  });
});

describe('failureFields', () => {
  it('keeps the name and code of a connection error, never its message', () => {
    const error = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5442 secret-value'), {
      code: 'ECONNREFUSED',
    });

    const fields = failureFields(error);

    expect(fields).toEqual({ errorName: 'Error', code: 'ECONNREFUSED' });
    expect(JSON.stringify(fields)).not.toContain('secret-value');
  });

  it('keeps the configuration problems, which name variables only', () => {
    const fields = failureFields(new ConfigError(['DATABASE_PORT: must be an integer']));

    expect(fields).toEqual({
      errorName: 'ConfigError',
      reason: 'Invalid configuration:\n  - DATABASE_PORT: must be an integer',
    });
  });
});

const config = loadConfig({
  NODE_ENV: 'test',
  PORT: '3000',
  LOG_LEVEL: 'silent',
  SERVICE_NAME: 'wagering-processor',
  DATABASE_HOST: 'localhost',
  DATABASE_PORT: '5432',
  DATABASE_NAME: 'wagering',
  DATABASE_USER: 'wagering',
  DATABASE_PASSWORD: 'wagering',
  AWS_REGION: 'us-east-1',
  AWS_ACCESS_KEY_ID: 'test',
  AWS_SECRET_ACCESS_KEY: 'test',
  SQS_ENDPOINT: 'http://localhost:4566',
  SQS_WAGER_QUEUE_NAME: 'wager-transactions.fifo',
  SQS_WAGER_DLQ_NAME: 'wager-transactions-dlq.fifo',
  SQS_EVENTS_QUEUE_NAME: 'wager-events.fifo',
  SQS_MAX_RECEIVE_COUNT: '10',
  AUTH_MODE: 'anonymous',
});

describe('ledgerCheckOrmOptions', () => {
  it('gives the connection deadlines of its own: to open, per statement on the server, per answer', () => {
    expect(ledgerCheckOrmOptions(config).driverOptions).toEqual({
      Client: TimeoutClosingClient,
      connectionTimeoutMillis: LEDGER_CHECK_CONNECT_TIMEOUT_MS,
      query_timeout: LEDGER_CHECK_QUERY_TIMEOUT_MS,
      statement_timeout: LEDGER_CHECK_STATEMENT_TIMEOUT_MS,
      keepAlive: true,
      keepAliveInitialDelayMillis: KEEPALIVE_INITIAL_DELAY_MS,
    });
    expect([LEDGER_CHECK_CONNECT_TIMEOUT_MS, LEDGER_CHECK_STATEMENT_TIMEOUT_MS]).toEqual([
      5_000, 30_000,
    ]);
  });

  it('waits for an answer longer than the statement may run, so the server cancels it first', () => {
    expect(LEDGER_CHECK_QUERY_TIMEOUT_MS).toBeGreaterThan(LEDGER_CHECK_STATEMENT_TIMEOUT_MS);
  });

  it('keeps everything else of the application options', () => {
    const { driverOptions: _own, ...rest } = ledgerCheckOrmOptions(config);
    const { driverOptions: _app, ...app } = buildMikroOrmOptions(config);

    expect(rest).toEqual(app);
    expect(rest.pool).toEqual({ max: POOL_MAX_CONNECTIONS });
  });
});

/** Writers that keep every line, for the assertions. */
function capture(): LedgerCheckWriters & { outLines: string[]; errLines: string[] } {
  const outLines: string[] = [];
  const errLines: string[] = [];
  return {
    outLines,
    errLines,
    out: (line) => outLines.push(line),
    err: (line) => errLines.push(line),
  };
}

/** The error `pg` raises for a server ErrorResponse, as MikroORM wraps it. */
function serverError(code: string, message: string): DriverException {
  return new DriverException(
    Object.assign(new Error(message), { name: 'error', severity: 'ERROR', code }),
  );
}

describe('checkLedger', () => {
  const closed: LedgerBooks = {
    currencies: [currencyBooks('BRL', ['100.00', '25.00'], '100.00', '25.00', '75.00')],
    unbalancedEntries: 0,
  };

  it('prints the books on the output and exits with 0 when they close', async () => {
    const writers = capture();

    expect(await checkLedger(async () => closed, writers)).toBe(EXIT_CODES.balanced);
    expect(writers.outLines.map((line) => JSON.parse(line).balanced)).toEqual([true]);
    expect(writers.errLines).toEqual([]);
  });

  it('prints the books and exits with 0 when totals beyond the range of Money close', async () => {
    const writers = capture();
    const large: LedgerBooks = {
      currencies: [
        currencyBooks(
          'BRL',
          ['199999999999999999.98', '0.00'],
          '199999999999999999.98',
          '0.00',
          '199999999999999999.98',
        ),
      ],
      unbalancedEntries: 0,
    };

    expect(await checkLedger(async () => large, writers)).toBe(EXIT_CODES.balanced);
    expect(writers.outLines.map((line) => JSON.parse(line).currencies[0].storedBalances)).toEqual([
      '199999999999999999.98',
    ]);
    expect(writers.errLines).toEqual([]);
  });

  it('exits with 1 when a wallet diverges', async () => {
    const writers = capture();
    const open: LedgerBooks = {
      currencies: [currencyBooks('BRL', ['100.00', '25.00'], '100.00', '25.00', '75.00', 1)],
      unbalancedEntries: 0,
    };

    expect(await checkLedger(async () => open, writers)).toBe(EXIT_CODES.unbalanced);
    expect(writers.outLines).toHaveLength(1);
  });

  it.each([
    [
      'the statement timeout',
      serverError('57014', 'canceling statement due to statement timeout secret-value'),
      { errorName: 'DriverException', code: '57014' },
    ],
    [
      'the connection timeout',
      new DriverException(
        new Error('Connection terminated due to connection timeout secret-value'),
      ),
      { errorName: 'DriverException' },
    ],
    [
      'the answer timeout',
      new DriverException(new Error('Query read timeout secret-value')),
      { errorName: 'DriverException' },
    ],
  ])(
    'exits with 2 when %s runs out, with one error line and no message',
    async (_label, error, fields) => {
      const writers = capture();

      expect(await checkLedger(() => Promise.reject(error), writers)).toBe(EXIT_CODES.failed);
      expect(writers.outLines).toEqual([]);
      expect(writers.errLines.map((line) => JSON.parse(line))).toEqual([
        { level: 'error', msg: 'ledger check failed', ...fields },
      ]);
      expect(writers.errLines.join('')).not.toContain('secret-value');
      expect(writers.errLines.join('')).not.toContain('timeout');
    },
  );
});

describe('EXIT_CODES', () => {
  it('tells closed books, open books and a failed check apart', () => {
    expect(EXIT_CODES).toEqual({ balanced: 0, unbalanced: 1, failed: 2 });
  });
});
