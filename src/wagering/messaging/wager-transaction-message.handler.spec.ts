import { describe, expect, it } from 'bun:test';
import {
  DEAD_LETTER_DETAIL_MAX_LENGTH,
  type QueueMessage,
} from '../../messaging/application/queue-message.ts';
import type { ApplicationLogger, LogFields } from '../../shared/application-logger.ts';
import {
  InvalidCommandError,
  PersistenceError,
  TransientFailureError,
} from '../../shared/errors.ts';
import type { CounterName, MetricLabels, Metrics } from '../../shared/metrics.ts';
import { Money } from '../../shared/money.ts';
import type {
  ApplyContext,
  ApplyWagerTransaction,
  ApplyWagerTransactionOutcome,
  SubmitWagerTransactionCommand,
} from '../application/apply-wager-transaction.contract.ts';
import {
  WAGER_TRANSACTIONS_CONSUMER,
  WagerTransactionMessageHandler,
} from './wager-transaction-message.handler.ts';

interface Execution {
  readonly command: SubmitWagerTransactionCommand;
  readonly context: ApplyContext;
}

/** A use case that records every call and answers with `answer`. */
function fakeApply(answer: () => Promise<ApplyWagerTransactionOutcome>) {
  const executions: Execution[] = [];
  const apply: ApplyWagerTransaction = {
    execute: (command, context) => {
      executions.push({ command, context });
      return answer();
    },
  };
  return { apply, executions };
}

function fakeMetrics() {
  const increments: { name: CounterName; labels?: MetricLabels }[] = [];
  const metrics: Metrics = {
    increment: (name, labels) => {
      increments.push({ name, labels });
    },
    observe: () => {},
  };
  return { metrics, increments };
}

interface LogLine {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly fields: LogFields;
  readonly message: string;
}

function fakeLogger() {
  const lines: LogLine[] = [];
  const keep =
    (level: LogLine['level']) =>
    (fields: LogFields, message: string): void => {
      lines.push({ level, fields, message });
    };
  const logger: ApplicationLogger = {
    debug: keep('debug'),
    info: keep('info'),
    warn: keep('warn'),
    error: keep('error'),
  };
  return { logger, lines };
}

const DATA = {
  providerId: 'provider-a',
  externalTransactionId: 'transaction-123',
  idempotencyKey: 'provider-a:transaction-123',
  playerId: 'player-1',
  walletId: '0192f291-27dd-7d3f-8071-5f8685deef37',
  roundId: 'round-987',
  gameId: 'fortune-chimp',
  kind: 'BET',
  money: { amount: '25.00', currency: 'BRL' },
};

function queueMessage(body: unknown): QueueMessage {
  return {
    brokerMessageId: 'broker-1',
    body: typeof body === 'string' ? body : JSON.stringify(body),
    receiveCount: 1,
    correlationId: 'correlation-1',
  };
}

function envelope(data: Record<string, unknown> = DATA): Record<string, unknown> {
  return {
    messageId: 'msg-123',
    type: 'WagerTransactionRequested',
    occurredAt: '2026-07-29T15:00:00.000Z',
    data,
  };
}

const DUPLICATE: () => Promise<ApplyWagerTransactionOutcome> = async () => ({
  type: 'DUPLICATE_DELIVERY',
});

describe('WagerTransactionMessageHandler', () => {
  it('dead-letters a body that is not JSON without calling the use case', async () => {
    const { apply, executions } = fakeApply(DUPLICATE);
    const handler = new WagerTransactionMessageHandler(
      apply,
      fakeMetrics().metrics,
      fakeLogger().logger,
    );

    expect(await handler.handle(queueMessage('{"messageId": '))).toEqual({
      action: 'DEAD_LETTER',
      reason: 'INVALID_MESSAGE',
      detail: 'body: is not valid JSON',
    });
    expect(executions).toEqual([]);
  });

  it('dead-letters an invalid envelope with every field and rule, never the values', async () => {
    const { apply, executions } = fakeApply(DUPLICATE);
    const handler = new WagerTransactionMessageHandler(
      apply,
      fakeMetrics().metrics,
      fakeLogger().logger,
    );
    const body = { ...envelope({ ...DATA, roundId: '   ' }), type: 'Other', secret: 'value-9' };

    const disposition = await handler.handle(queueMessage(body));

    expect(disposition).toEqual({
      action: 'DEAD_LETTER',
      reason: 'INVALID_MESSAGE',
      detail:
        'type: must be one of: WagerTransactionRequested; data.roundId: must not be blank; secret: is not an allowed field',
    });
    expect(JSON.stringify(disposition)).not.toContain('value-9');
    expect(JSON.stringify(disposition)).not.toContain('Other');
    expect(executions).toEqual([]);
  });

  it('lists the first 20 problems of an envelope with 20000 extra fields, says how many more, and stays within the dead-letter limit', async () => {
    const { apply, executions } = fakeApply(DUPLICATE);
    const handler = new WagerTransactionMessageHandler(
      apply,
      fakeMetrics().metrics,
      fakeLogger().logger,
    );
    const extra = Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`field${i}`, i]));

    const disposition = await handler.handle(queueMessage({ ...envelope(), ...extra }));

    expect(disposition.action).toBe('DEAD_LETTER');
    const detail = disposition.action === 'DEAD_LETTER' ? (disposition.detail ?? '') : '';
    expect(detail.length).toBeLessThanOrEqual(DEAD_LETTER_DETAIL_MAX_LENGTH);
    expect(detail.split('; ')).toEqual([
      ...Array.from({ length: 20 }, (_, i) => `field${i}: is not an allowed field`),
      'and 19980 more',
    ]);
    expect(executions).toEqual([]);
  });

  it('cuts a detail longer than the dead-letter limit', async () => {
    const { apply } = fakeApply(async () => {
      throw new InvalidCommandError(`x${'y'.repeat(DEAD_LETTER_DETAIL_MAX_LENGTH * 2)}`);
    });
    const handler = new WagerTransactionMessageHandler(
      apply,
      fakeMetrics().metrics,
      fakeLogger().logger,
    );
    const longField = { ...envelope(), [`f${'k'.repeat(90)}`]: 1, [`g${'k'.repeat(90)}`]: 1 };
    const many = Object.fromEntries(
      Array.from({ length: 19 }, (_, i) => [`h${i}${'k'.repeat(90)}`, i]),
    );

    const invalid = await handler.handle(queueMessage({ ...longField, ...many }));
    const failed = await handler.handle(queueMessage(envelope()));

    for (const disposition of [invalid, failed]) {
      expect(disposition.action).toBe('DEAD_LETTER');
      const detail = disposition.action === 'DEAD_LETTER' ? (disposition.detail ?? '') : '';
      expect(detail).toHaveLength(DEAD_LETTER_DETAIL_MAX_LENGTH);
    }
  });

  it('applies the command with the inbox, causation and correlation of the message', async () => {
    const { apply, executions } = fakeApply(DUPLICATE);
    const handler = new WagerTransactionMessageHandler(
      apply,
      fakeMetrics().metrics,
      fakeLogger().logger,
    );

    await handler.handle(queueMessage(envelope()));

    expect(executions).toHaveLength(1);
    const [execution] = executions;
    expect(execution?.context).toEqual({
      correlationId: 'correlation-1',
      causationId: 'msg-123',
      inbox: { consumerName: WAGER_TRANSACTIONS_CONSUMER, messageId: 'msg-123' },
    });
    expect(execution?.command).toEqual({
      idempotencyKey: 'provider-a:transaction-123',
      providerId: 'provider-a',
      externalTransactionId: 'transaction-123',
      playerId: 'player-1',
      walletId: '0192f291-27dd-7d3f-8071-5f8685deef37',
      roundId: 'round-987',
      gameId: 'fortune-chimp',
      kind: 'BET',
      money: Money.from({ amount: '25.00', currency: 'BRL' }),
    } as SubmitWagerTransactionCommand);
    expect(execution?.command).not.toHaveProperty('referenceExternalTransactionId');
    expect(WAGER_TRANSACTIONS_CONSUMER).toBe('wager-transactions-consumer');
  });

  it('passes a reference on', async () => {
    const { apply, executions } = fakeApply(DUPLICATE);
    const handler = new WagerTransactionMessageHandler(
      apply,
      fakeMetrics().metrics,
      fakeLogger().logger,
    );

    await handler.handle(
      queueMessage(envelope({ ...DATA, kind: 'REFUND', referenceExternalTransactionId: 'bet-1' })),
    );

    expect(executions[0]?.command.referenceExternalTransactionId).toBe('bet-1');
  });

  it('maps the outcome with the messageId of the body', async () => {
    const { apply } = fakeApply(async () => ({ type: 'WALLET_NOT_FOUND' }));
    const handler = new WagerTransactionMessageHandler(
      apply,
      fakeMetrics().metrics,
      fakeLogger().logger,
    );

    expect(await handler.handle(queueMessage(envelope()))).toEqual({
      action: 'DEAD_LETTER',
      reason: 'WALLET_NOT_FOUND',
      messageId: 'msg-123',
    });
  });

  it('retries a transient failure, counts it by reason and logs no error', async () => {
    const { apply } = fakeApply(async () => {
      throw new TransientFailureError('LOCK_TIMEOUT', '55P03');
    });
    const { metrics, increments } = fakeMetrics();
    const { logger, lines } = fakeLogger();
    const handler = new WagerTransactionMessageHandler(apply, metrics, logger);

    expect(await handler.handle(queueMessage(envelope()))).toEqual({
      action: 'RETRY',
      reason: 'LOCK_TIMEOUT',
      messageId: 'msg-123',
    });
    expect(increments).toEqual([
      { name: 'transient_failures_total', labels: { reason: 'LOCK_TIMEOUT' } },
    ]);
    expect(lines).toEqual([]);
  });

  it('dead-letters an invalid command, counts no transient failure and logs no error', async () => {
    const { apply } = fakeApply(async () => {
      throw new InvalidCommandError('BET does not take a reference');
    });
    const { metrics, increments } = fakeMetrics();
    const { logger, lines } = fakeLogger();
    const handler = new WagerTransactionMessageHandler(apply, metrics, logger);

    expect(await handler.handle(queueMessage(envelope()))).toEqual({
      action: 'DEAD_LETTER',
      reason: 'INVALID_COMMAND',
      detail: 'BET does not take a reference',
      messageId: 'msg-123',
    });
    expect(increments).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('retries an unexpected error as such and logs its stack frames, never its message', async () => {
    const marker = 'marker-7731';
    const { apply } = fakeApply(async () => {
      throw new TypeError(`cannot read ${marker}\n  ${marker} at line two`);
    });
    const { logger, lines } = fakeLogger();
    const handler = new WagerTransactionMessageHandler(apply, fakeMetrics().metrics, logger);

    expect(await handler.handle(queueMessage(envelope()))).toEqual({
      action: 'RETRY',
      reason: 'UNEXPECTED_ERROR',
      detail: 'TypeError',
      messageId: 'msg-123',
    });
    expect(lines).toHaveLength(1);
    const [line] = lines;
    expect(line?.level).toBe('error');
    expect(line?.message).toBe('queue message handler failed');
    expect(line?.fields).toMatchObject({
      brokerMessageId: 'broker-1',
      messageId: 'msg-123',
      receiveCount: 1,
      errorName: 'TypeError',
    });
    const stack = String(line?.fields.stack);
    expect(stack.split('\n').every((frame) => frame.trimStart().startsWith('at '))).toBe(true);
    expect(JSON.stringify(lines)).not.toContain(marker);
  });

  it('logs a persistence error with its code and constraint, never its message', async () => {
    const { apply } = fakeApply(async () => {
      throw new PersistenceError({ code: '23514', constraint: 'wallets_balance_check' });
    });
    const { logger, lines } = fakeLogger();
    const handler = new WagerTransactionMessageHandler(apply, fakeMetrics().metrics, logger);

    expect(await handler.handle(queueMessage(envelope()))).toEqual({
      action: 'DEAD_LETTER',
      reason: 'PERSISTENCE_ERROR',
      detail: 'code 23514, constraint wallets_balance_check',
      messageId: 'msg-123',
    });
    expect(lines.map(({ level, message }) => [level, message])).toEqual([
      ['error', 'queue message handler failed'],
    ]);
    expect(lines[0]?.fields).toMatchObject({
      errorName: 'PersistenceError',
      code: '23514',
      constraint: 'wallets_balance_check',
    });
    expect(lines[0]?.fields).not.toHaveProperty('message');
  });
});
