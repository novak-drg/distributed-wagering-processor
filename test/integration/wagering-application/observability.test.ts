import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { seriesKey } from '../../../src/platform/in-memory-metrics.ts';
import type {
  ApplyContext,
  ApplyWagerTransactionOutcome,
  SubmitWagerTransactionCommand,
} from '../../../src/wagering/application/apply-wager-transaction.contract.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId } from '../support/fixtures.ts';
import { markSensitiveAmount } from '../support/log-hygiene.ts';
import {
  brl,
  CONSUMER,
  command,
  createHarness,
  type Harness,
  type LogLine,
  newKey,
  newWallet,
  PROVIDER,
  type WalletRef,
} from './support.ts';

// Balances and amounts these tests expect: no log line may hold them.
markSensitiveAmount('37.19', '475.15', '512.34');

// Section 12 for the use case: one log line per outcome with the identifiers and nothing
// sensitive, and the counters and the latency histogram of each outcome.

const OPENING_BALANCE = '512.34';
const BET_AMOUNT = '37.19';
const BALANCE_AFTER_BET = '475.15';
const CORRELATION_ID = 'correlation-observability';

let db: TestDatabase;
let harness: Harness;
let wallet: WalletRef;
let secretKey: string;
const outcomes: ApplyWagerTransactionOutcome[] = [];
const commands: SubmitWagerTransactionCommand[] = [];
let messageId: string;

beforeAll(async () => {
  db = await createTestDatabase();
  harness = createHarness(db);
  wallet = await newWallet(db, OPENING_BALANCE);
  secretKey = newKey('secret-key');
  messageId = `msg-${newId()}`;
  const http: ApplyContext = { correlationId: CORRELATION_ID };
  const queue: ApplyContext = {
    correlationId: CORRELATION_ID,
    causationId: messageId,
    inbox: { consumerName: CONSUMER, messageId },
  };

  const bet = command(wallet, { idempotencyKey: secretKey, money: brl(BET_AMOUNT) });
  const runs: [SubmitWagerTransactionCommand, ApplyContext][] = [
    [bet, http],
    [bet, http],
    [command(wallet, { money: brl('9999.00') }), http],
    [
      command(wallet, {
        kind: WagerTransactionKind.Refund,
        referenceExternalTransactionId: `ext-${newId()}`,
      }),
      http,
    ],
    [{ ...bet, money: brl('1.00') }, http],
    [{ ...bet, idempotencyKey: newKey('secret-other') }, http],
    [command({ id: newId(), playerId: wallet.playerId }), http],
    [command(wallet, { money: brl('1.00') }), queue],
  ];
  for (const [cmd, context] of runs) {
    commands.push(cmd);
    outcomes.push(await harness.useCase.execute(cmd, context));
  }
  const last = runs.at(-1);
  if (last !== undefined) {
    commands.push(last[0]);
    outcomes.push(await harness.useCase.execute(last[0], last[1]));
  }
});

afterAll(async () => {
  await db?.drop();
});

function transactionIdOf(outcome: ApplyWagerTransactionOutcome | undefined): string | undefined {
  return outcome?.type === 'RESULT' ? outcome.transaction.id : undefined;
}

function line(index: number): LogLine {
  const found = harness.logger.lines[index];
  if (found === undefined) {
    throw new Error(`no log line ${index}`);
  }
  return found;
}

describe('the log line of each outcome', () => {
  it('is one info line per execution, in order', () => {
    expect(harness.logger.lines.map(({ level, message }) => [level, message])).toEqual(
      outcomes.map(() => ['info', 'wager transaction handled']),
    );
    expect(harness.logger.lines.map((entry) => entry.fields.outcome)).toEqual([
      'RESULT',
      'RESULT',
      'RESULT',
      'RESULT',
      'IDEMPOTENCY_CONFLICT',
      'EXTERNAL_TRANSACTION_CONFLICT',
      'WALLET_NOT_FOUND',
      'RESULT',
      'DUPLICATE_DELIVERY',
    ]);
  });

  it('carries the identifiers, the status and the replay flag of a RESULT', () => {
    const cases: [number, Record<string, unknown>][] = [
      [0, { status: 'PROCESSED', idempotentReplay: false }],
      [1, { status: 'PROCESSED', idempotentReplay: true }],
      [2, { status: 'REJECTED', failureCode: 'INSUFFICIENT_FUNDS', idempotentReplay: false }],
      [3, { status: 'PENDING_REFERENCE', idempotentReplay: false }],
      [7, { status: 'PROCESSED', idempotentReplay: false, messageId }],
    ];
    for (const [index, extra] of cases) {
      const cmd = commands[index] as SubmitWagerTransactionCommand;
      const { durationMs, ...fields } = line(index).fields;
      expect(fields).toEqual({
        transactionId: transactionIdOf(outcomes[index]),
        walletId: cmd.walletId,
        providerId: PROVIDER,
        externalTransactionId: cmd.externalTransactionId,
        kind: cmd.kind,
        outcome: 'RESULT',
        ...extra,
      });
      expect(typeof durationMs).toBe('number');
      expect(durationMs as number).toBeGreaterThanOrEqual(0);
    }
  });

  it('carries the identifiers of the other outcomes, with messageId only from the queue', () => {
    for (const index of [4, 5, 6, 8]) {
      const cmd = commands[index] as SubmitWagerTransactionCommand;
      const { durationMs, ...fields } = line(index).fields;
      expect(fields).toEqual({
        walletId: cmd.walletId,
        providerId: PROVIDER,
        externalTransactionId: cmd.externalTransactionId,
        kind: cmd.kind,
        outcome: outcomes[index]?.type,
        ...(index === 8 ? { messageId } : {}),
      });
      expect(typeof durationMs).toBe('number');
    }
  });

  it('never carries the playerId, an amount, a balance or the idempotency key', () => {
    // durationMs left out: a latency such as 37.19 would otherwise read as an amount.
    const text = JSON.stringify(
      harness.logger.lines.map(({ fields: { durationMs: _durationMs, ...fields }, ...rest }) => ({
        ...rest,
        fields,
      })),
    );
    for (const secret of [
      wallet.playerId,
      OPENING_BALANCE,
      BET_AMOUNT,
      BALANCE_AFTER_BET,
      '9999.00',
      secretKey,
      'secret-other-',
    ]) {
      expect(text).not.toContain(secret);
    }
    for (const entry of harness.logger.lines) {
      for (const field of ['playerId', 'money', 'amount', 'balance', 'idempotencyKey']) {
        expect(Object.keys(entry.fields)).not.toContain(field);
      }
    }
  });
});

describe('metrics', () => {
  it('counts each RESULT by status and replay, each conflict by kind, and duplicates', () => {
    expect(harness.metrics.snapshot().counters).toEqual({
      [seriesKey('duplicate_deliveries_total')]: 1,
      [seriesKey('wager_transactions_total', { status: 'PROCESSED', replay: 'false' })]: 2,
      [seriesKey('wager_transactions_total', { status: 'PROCESSED', replay: 'true' })]: 1,
      [seriesKey('wager_transactions_total', { status: 'REJECTED', replay: 'false' })]: 1,
      [seriesKey('wager_transactions_total', { status: 'PENDING_REFERENCE', replay: 'false' })]: 1,
      [seriesKey('idempotency_conflicts_total', { conflict: 'IDEMPOTENCY_KEY' })]: 1,
      [seriesKey('idempotency_conflicts_total', { conflict: 'EXTERNAL_TRANSACTION_ID' })]: 1,
    });
  });

  it('observes the processing time of every outcome, as logged, in seconds', () => {
    const { histograms } = harness.metrics.snapshot();
    expect(Object.keys(histograms)).toEqual(['wager_transaction_processing_seconds']);
    expect(histograms.wager_transaction_processing_seconds).toEqual(
      harness.logger.lines.map((entry) => (entry.fields.durationMs as number) / 1000),
    );
    expect(histograms.wager_transaction_processing_seconds).toHaveLength(outcomes.length);
  });
});
