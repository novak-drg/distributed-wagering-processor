import { describe, expect, it } from 'bun:test';
import { GetQueueUrlCommand, type SQSClient } from '@aws-sdk/client-sqs';
import { HEALTH_APPLICATION_NAME, healthPoolOptions, SqsChecker } from './checkers.ts';

const CONNECTION = {
  host: 'db.internal',
  port: 6543,
  database: 'wagering',
  user: 'app',
  password: 'secret-password-1234',
};

describe('healthPoolOptions', () => {
  it('opens one connection to the database of the ORM, named apart from the requests', () => {
    expect(healthPoolOptions(CONNECTION, 2_000)).toMatchObject({
      host: 'db.internal',
      port: 6543,
      database: 'wagering',
      user: 'app',
      password: 'secret-password-1234',
      max: 1,
      application_name: 'wagering-health',
    });
    expect(HEALTH_APPLICATION_NAME).toBe('wagering-health');
  });

  it('bounds the connection, the statement and the answer by the check timeout', () => {
    expect(healthPoolOptions(CONNECTION, 750)).toMatchObject({
      connectionTimeoutMillis: 750,
      statement_timeout: 750,
      query_timeout: 750,
    });
  });

  it.each([0, -1, 1.5, Number.NaN])('refuses a timeout of %p', (timeoutMs) => {
    expect(() => healthPoolOptions(CONNECTION, timeoutMs)).toThrow(RangeError);
  });
});

describe('SqsChecker', () => {
  it('passes the signal of the check to every GetQueueUrl call', async () => {
    const calls: { name: string | undefined; abortSignal: AbortSignal | undefined }[] = [];
    const client = {
      send: async (command: GetQueueUrlCommand, options?: { abortSignal?: AbortSignal }) => {
        calls.push({ name: command.input.QueueName, abortSignal: options?.abortSignal });
        return {};
      },
    } as unknown as SQSClient;
    const controller = new AbortController();

    await new SqsChecker(client, ['wager.fifo', 'dlq.fifo', 'events.fifo']).check(
      controller.signal,
    );

    expect(calls.map((call) => call.name)).toEqual(['wager.fifo', 'dlq.fifo', 'events.fifo']);
    for (const call of calls) {
      expect(call.abortSignal).toBe(controller.signal);
    }
  });
});
