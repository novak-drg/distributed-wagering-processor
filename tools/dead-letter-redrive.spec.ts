import { describe, expect, it } from 'bun:test';
import type { Message } from '@aws-sdk/client-sqs';
import { ConfigError } from '../src/config/env.schema.ts';
import { deadLetterMessage } from '../src/messaging/sqs/dead-letter.ts';
import {
  DeadLetterNotDeletedError,
  EXIT_CODES,
  failureOf,
  parseLimit,
  reasonOf,
  redriveInput,
  UNKNOWN_REASON,
  UsageError,
} from './dead-letter-redrive.ts';

const QUEUE_URL = 'http://sqs.local/000000000000/wager-transactions.fifo';
const BODY = '{"messageId":"msg-1","data":{"playerId":"player-secret","amount":"25.00"}}';

/** A dead letter as a receive returns it: the copy the consumer sends, with `reason`. */
function deadLetter(reason: string): Message {
  const input = deadLetterMessage(
    'http://sqs.local/000000000000/wager-transactions-dlq.fifo',
    {
      brokerMessageId: 'source-1',
      body: BODY,
      groupId: 'wallet-7',
      receiveCount: 10,
      correlationId: 'correlation-1',
      queueName: 'wager-transactions.fifo',
    },
    reason,
    'LOCK_TIMEOUT',
    new Date('2026-01-01T00:00:00.000Z'),
  );
  return {
    MessageId: 'dead-1',
    ReceiptHandle: 'handle-1',
    Body: input.MessageBody,
    Attributes: { MessageGroupId: input.MessageGroupId },
    MessageAttributes: input.MessageAttributes,
  };
}

describe('parseLimit', () => {
  it('moves at most 10 messages by default, or --limit', () => {
    expect(parseLimit([])).toBe(10);
    expect(parseLimit(['--limit', '250'])).toBe(250);
  });

  it.each([
    ['--limit=0'],
    ['--limit=-1'],
    ['--limit=1.5'],
    ['--limit=player-secret'],
    ['--limit'],
    ['--player-secret'],
    ['player-secret'],
  ])('refuses %p without repeating it', (arg) => {
    expect(() => parseLimit([arg])).toThrow(
      new UsageError('the only option is --limit <n>, with n a positive integer'),
    );
  });
});

describe('reasonOf', () => {
  it('reads the reason the consumer wrote on its copy', () => {
    expect(reasonOf(deadLetter('RETRIES_EXHAUSTED'))).toBe('RETRIES_EXHAUSTED');
  });

  it('counts a copy without a reason, or with one that is not a code, as UNKNOWN', () => {
    expect(reasonOf({ MessageId: 'dead-1', Body: BODY })).toBe(UNKNOWN_REASON);
    expect(reasonOf(deadLetter('player-secret 25.00'))).toBe(UNKNOWN_REASON);
  });
});

describe('redriveInput', () => {
  it('keeps the body, the group and the trace attributes, under a new deduplication id', () => {
    const message = deadLetter('RETRIES_EXHAUSTED');
    const traced: Message = {
      ...message,
      MessageAttributes: {
        ...message.MessageAttributes,
        traceparent: { DataType: 'String', StringValue: '00-trace-span-01' },
      },
    };

    expect(redriveInput(QUEUE_URL, traced, 'new-id')).toEqual({
      QueueUrl: QUEUE_URL,
      MessageBody: BODY,
      MessageGroupId: 'wallet-7',
      MessageDeduplicationId: 'new-id',
      MessageAttributes: {
        correlationId: { DataType: 'String', StringValue: 'correlation-1' },
        traceparent: { DataType: 'String', StringValue: '00-trace-span-01' },
      },
    });
  });

  it('sends no attributes when the dead letter has none of them', () => {
    expect(redriveInput(QUEUE_URL, { Body: BODY }, 'new-id')).not.toHaveProperty(
      'MessageAttributes',
    );
  });
});

describe('failureOf', () => {
  it('names the rule broken by the arguments or the configuration, with exit code 2', () => {
    expect(failureOf(new ConfigError(['SQS_WAGER_DLQ_NAME: is required']))).toEqual({
      line: JSON.stringify({
        level: 'error',
        msg: 'dlq redrive failed',
        errorName: 'ConfigError',
        reason: 'Invalid configuration:\n  - SQS_WAGER_DLQ_NAME: is required',
      }),
      code: EXIT_CODES.usage,
    });
  });

  it('keeps the name and code of any other error, never its message or stack, with exit code 1', () => {
    const error = Object.assign(new Error('connect ECONNREFUSED secret-value'), {
      code: 'ECONNREFUSED',
    });

    expect(failureOf(error)).toEqual({
      line: '{"level":"error","msg":"dlq redrive failed","errorName":"Error","code":"ECONNREFUSED"}',
      code: EXIT_CODES.failed,
    });
  });

  it('says that a message was sent and not deleted, with the name and code of the failed delete, with exit code 1', () => {
    const deleteError = Object.assign(new Error('socket hang up secret-value'), {
      name: 'TimeoutError',
      code: 'ECONNRESET',
    });

    const failure = failureOf(new DeadLetterNotDeletedError(deleteError));

    expect(failure.code).toBe(EXIT_CODES.failed);
    expect(JSON.parse(failure.line)).toEqual({
      level: 'error',
      msg: 'dlq redrive failed',
      errorName: 'DeadLetterNotDeleted',
      reason:
        'sent back to the wager queue but not deleted from the DLQ; running again is safe: the message has one effect',
      causeName: 'TimeoutError',
      causeCode: 'ECONNRESET',
    });
    expect(failure.line).not.toContain('secret-value');
    expect(failure.line).not.toContain('stack');
  });

  it('tells a finished run, a failed one and bad input apart', () => {
    expect(EXIT_CODES).toEqual({ done: 0, failed: 1, usage: 2 });
  });
});
