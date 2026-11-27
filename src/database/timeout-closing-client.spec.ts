import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { Client } from 'pg';
import { TimeoutClosingClient } from './timeout-closing-client.ts';
import { QUERY_READ_TIMEOUT_MESSAGE } from './transient-failures.ts';

// The client is never connected: the query of pg's Client answers as the test sets it.
function clientWhoseQuery(answer: () => unknown) {
  const query = spyOn(Client.prototype, 'query').mockImplementation(answer);
  const client = new TimeoutClosingClient({});
  const end = spyOn(client, 'end').mockResolvedValue(undefined);
  return { client, query, end };
}

const originalQuery = Client.prototype.query;

afterEach(() => {
  mock.restore();
});

describe('TimeoutClosingClient', () => {
  it('closes the connection when a query runs out of query_timeout, and fails with the same error', async () => {
    const timeout = new Error(QUERY_READ_TIMEOUT_MESSAGE);
    const { client, query, end } = clientWhoseQuery(() => Promise.reject(timeout));

    const result = client.query('SELECT 1', []);

    await expect(result as Promise<unknown>).rejects.toBe(timeout);
    expect(query).toHaveBeenCalledWith('SELECT 1', []);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('keeps the connection on any other failure', async () => {
    const failure = Object.assign(new Error('canceling statement due to lock timeout'), {
      code: '55P03',
    });
    const { client, end } = clientWhoseQuery(() => Promise.reject(failure));

    await expect(client.query('SELECT 1') as Promise<unknown>).rejects.toBe(failure);
    expect(end).not.toHaveBeenCalled();
  });

  it('keeps the connection and answers with the result of a query that succeeds', async () => {
    const answer = { rows: [{ one: 1 }] };
    const { client, end } = clientWhoseQuery(() => Promise.resolve(answer));

    expect(await (client.query('SELECT 1') as Promise<unknown>)).toBe(answer);
    expect(end).not.toHaveBeenCalled();
  });

  it('passes a call that returns no promise through unchanged', () => {
    const submitted = { submit: () => {} };
    const { client, end } = clientWhoseQuery(() => submitted);

    expect(client.query(submitted)).toBe(submitted);
    expect(end).not.toHaveBeenCalled();
  });

  it('leaves the query of pg itself in place after each test', () => {
    expect(Client.prototype.query).toBe(originalQuery);
  });
});
