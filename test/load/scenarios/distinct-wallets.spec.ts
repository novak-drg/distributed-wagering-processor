import { describe, expect, test } from 'bun:test';
import type { ResolvedOutcome } from '../support/verify.ts';
import { expectedBalances, type SentBet, walletIndexOf } from './distinct-wallets.ts';

const wallets = [
  { id: 'w0', playerId: 'p0', initialBalance: '1000000.00' },
  { id: 'w1', playerId: 'p1', initialBalance: '1000000.00' },
];

const bet = (walletId: string, externalTransactionId: string, status: number, txStatus?: string) =>
  ({
    walletId,
    answer: {
      key: `load:${externalTransactionId}`,
      externalTransactionId,
      status,
      ...(txStatus === undefined ? {} : { transactionStatus: txStatus }),
    },
  }) satisfies SentBet;

describe('walletIndexOf', () => {
  test('client w uses wallets 4w to 4w + 3 in turn', () => {
    expect([0, 1, 2, 3, 4, 5].map((iteration) => walletIndexOf(0, iteration))).toEqual([
      0, 1, 2, 3, 0, 1,
    ]);
    expect([0, 1, 2, 3, 4].map((iteration) => walletIndexOf(2, iteration))).toEqual([
      8, 9, 10, 11, 8,
    ]);
  });
});

describe('expectedBalances', () => {
  test('subtracts 1.00 for every BET known or looked up as PROCESSED', () => {
    const lookups = new Map<string, ResolvedOutcome>([
      ['lost-applied', { found: true, transactionId: 'tx', status: 'PROCESSED' }],
      ['lost-never', { found: false }],
      ['lost-unresolved', { found: 'unknown', httpStatus: 503 }],
    ]);
    const sent = [
      bet('w0', 'a', 200, 'PROCESSED'),
      bet('w0', 'b', 200, 'PROCESSED'),
      bet('w0', 'rejected', 422, 'REJECTED'),
      bet('w1', 'lost-applied', 503),
      bet('w1', 'lost-never', 0),
      bet('w1', 'lost-unresolved', 503),
      bet('w1', 'conflict', 409),
    ];
    expect(expectedBalances(wallets, sent, lookups)).toEqual(
      new Map([
        ['w0', '999998.00'],
        ['w1', '999999.00'],
      ]),
    );
  });

  test('a wallet without BETs keeps its initial balance', () => {
    expect(expectedBalances(wallets, [], new Map())).toEqual(
      new Map([
        ['w0', '1000000.00'],
        ['w1', '1000000.00'],
      ]),
    );
  });
});
