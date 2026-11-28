import { afterEach, describe, expect, it } from 'bun:test';
import type { Server } from 'node:http';
import { type AddressInfo, connect, type Socket } from 'node:net';
import type { ApplicationLogger, LogFields } from '../shared/application-logger.ts';
import { DrainingExpressAdapter } from './draining-express-adapter.ts';

interface Line {
  readonly level: string;
  readonly fields: LogFields;
  readonly message: string;
}

class CapturingLogger implements ApplicationLogger {
  readonly lines: Line[] = [];

  debug(fields: LogFields, message: string): void {
    this.lines.push({ level: 'debug', fields, message });
  }

  info(fields: LogFields, message: string): void {
    this.lines.push({ level: 'info', fields, message });
  }

  warn(fields: LogFields, message: string): void {
    this.lines.push({ level: 'warn', fields, message });
  }

  error(fields: LogFields, message: string): void {
    this.lines.push({ level: 'error', fields, message });
  }
}

interface RawResponse {
  readonly status: number;
  /** Header names in lower case. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** One HTTP/1.1 connection written and read by hand, so that its reuse and its end are visible. */
class RawConnection {
  /** Resolves when the connection ends; `closed` is true from then on. */
  readonly ended: Promise<void>;
  closed = false;
  private received = '';
  private readonly waiting: {
    resolve: (response: RawResponse) => void;
    reject: (error: Error) => void;
  }[] = [];

  private constructor(private readonly socket: Socket) {
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      this.received += chunk;
      this.readResponses();
    });
    // A reset by the server ends the connection too; 'close' follows.
    socket.on('error', () => {});
    this.ended = new Promise((resolve) => {
      socket.once('close', () => {
        this.closed = true;
        for (const waiter of this.waiting.splice(0)) {
          waiter.reject(new Error('the connection ended before the response'));
        }
        resolve();
      });
    });
  }

  static open(port: number): Promise<RawConnection> {
    return new Promise((resolve, reject) => {
      const socket = connect(port, '127.0.0.1');
      socket.once('connect', () => resolve(new RawConnection(socket)));
      socket.once('error', reject);
    });
  }

  get(path: string): Promise<RawResponse> {
    return new Promise((resolve, reject) => {
      this.waiting.push({ resolve, reject });
      this.socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`);
    });
  }

  destroy(): void {
    this.socket.destroy();
  }

  /** Every complete response received, to the requests in the order they were sent. */
  private readResponses(): void {
    for (;;) {
      const headEnd = this.received.indexOf('\r\n\r\n');
      if (headEnd < 0) {
        return;
      }
      const [statusLine = '', ...headerLines] = this.received.slice(0, headEnd).split('\r\n');
      const headers = Object.fromEntries(
        headerLines.map((line) => {
          const colon = line.indexOf(':');
          return [line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()];
        }),
      );
      const bodyStart = headEnd + 4;
      const bodyEnd = bodyStart + Number(headers['content-length'] ?? '0');
      if (this.received.length < bodyEnd) {
        return;
      }
      const body = this.received.slice(bodyStart, bodyEnd);
      this.received = this.received.slice(bodyEnd);
      this.waiting.shift()?.resolve({ status: Number(statusLine.split(' ')[1]), headers, body });
    }
  }
}

interface Running {
  readonly adapter: DrainingExpressAdapter;
  readonly logger: CapturingLogger;
  readonly port: number;
  /** Ends the responses of /held and /started sent so far, in order. */
  answerHeld(): void;
  /** Resolves once that many requests of /held or /started are being handled. */
  heldCount(count: number): Promise<void>;
}

const connections: RawConnection[] = [];
const servers: Server[] = [];

afterEach(() => {
  for (const connection of connections.splice(0)) {
    connection.destroy();
  }
  for (const server of servers.splice(0)) {
    if (server.listening) {
      server.closeAllConnections();
      server.close();
    }
  }
});

async function open(port: number): Promise<RawConnection> {
  const connection = await RawConnection.open(port);
  connections.push(connection);
  return connection;
}

/**
 * The adapter as Nest uses it, listening on a free port: /fast answers at once, /held answers when
 * the test says so, and /started sends its headers at once and the rest of its body when told.
 */
async function listening(timeoutMs?: number): Promise<Running> {
  const logger = new CapturingLogger();
  const adapter = new DrainingExpressAdapter(logger, timeoutMs);
  adapter.initHttpServer({});
  const held: (() => void)[] = [];
  let heldWaiters: { count: number; resolve: () => void }[] = [];
  const hold = (answer: () => void): void => {
    held.push(answer);
    const reached = heldWaiters.filter((waiter) => waiter.count <= held.length);
    heldWaiters = heldWaiters.filter((waiter) => waiter.count > held.length);
    for (const waiter of reached) {
      waiter.resolve();
    }
  };
  adapter.get('/fast', (_request, response) => response.json({ answer: 'fast' }));
  adapter.get('/held', (_request, response) => hold(() => response.json({ answer: 'held' })));
  adapter.get('/started', (_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain', 'content-length': '7' });
    response.write('sta');
    hold(() => response.end('rted'));
  });
  const server = adapter.getHttpServer() as Server;
  servers.push(server);
  await new Promise<void>((resolve) => adapter.listen(0, '127.0.0.1', () => resolve()));
  return {
    adapter,
    logger,
    port: (server.address() as AddressInfo).port,
    answerHeld: () => {
      for (const answer of held.splice(0)) {
        answer();
      }
    },
    heldCount: (count) =>
      count <= held.length
        ? Promise.resolve()
        : new Promise((resolve) => heldWaiters.push({ count, resolve })),
  };
}

function trackClose(adapter: DrainingExpressAdapter): { done: Promise<unknown>; ended(): boolean } {
  let ended = false;
  const done = Promise.resolve(adapter.close()).then(() => {
    ended = true;
  });
  return { done, ended: () => ended };
}

describe('DrainingExpressAdapter.close', () => {
  it('closes an idle keep-alive connection at once and ends without waiting for it', async () => {
    const { adapter, logger, port } = await listening();
    const connection = await open(port);
    const first = await connection.get('/fast');
    expect(first).toMatchObject({ status: 200, headers: { connection: 'keep-alive' } });

    await adapter.close();
    await connection.ended;

    // The answered request is no longer counted as in progress.
    expect(logger.lines).toEqual([
      { level: 'info', fields: { requestsInProgress: 0 }, message: 'http server closing' },
    ]);
  });

  it('lets a request in progress answer normally, with Connection: close, then ends its connection and the close', async () => {
    const { adapter, logger, port, answerHeld, heldCount } = await listening();
    const connection = await open(port);
    const answer = connection.get('/held');
    await heldCount(1);

    const close = trackClose(adapter);
    // No connection is accepted any more, and the close waits for the request.
    await expect(RawConnection.open(port)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    expect(close.ended()).toBe(false);
    expect(connection.closed).toBe(false);

    answerHeld();
    expect(await answer).toEqual({
      status: 200,
      headers: expect.objectContaining({ connection: 'close' }),
      body: '{"answer":"held"}',
    });
    await connection.ended;
    await close.done;
    expect(logger.lines).toEqual([
      { level: 'info', fields: { requestsInProgress: 1 }, message: 'http server closing' },
    ]);
  });

  it('answers with Connection: close a request that arrives on an open connection during the close', async () => {
    const { adapter, port, answerHeld, heldCount } = await listening();
    const connection = await open(port);
    // Its headers went out before the close began: that response stays keep-alive.
    const started = connection.get('/started');
    await heldCount(1);

    const close = trackClose(adapter);
    answerHeld();
    expect(await started).toMatchObject({
      status: 200,
      headers: { connection: 'keep-alive' },
      body: 'started',
    });
    expect(connection.closed).toBe(false);

    // The client reuses the connection, as a pool does.
    expect(await connection.get('/fast')).toMatchObject({
      status: 200,
      headers: { connection: 'close' },
      body: '{"answer":"fast"}',
    });
    await connection.ended;
    await close.done;
  });

  it('closes the connections still open at the deadline, the request in progress included, and ends', async () => {
    const { adapter, logger, port, heldCount } = await listening(100);
    const connection = await open(port);
    const answer = connection.get('/held');
    await heldCount(1);

    const startedAt = performance.now();
    await adapter.close();
    const tookMs = performance.now() - startedAt;

    expect(tookMs).toBeGreaterThanOrEqual(90);
    await expect(answer).rejects.toThrow('the connection ended before the response');
    await connection.ended;
    expect(logger.lines).toEqual([
      { level: 'info', fields: { requestsInProgress: 1 }, message: 'http server closing' },
      {
        level: 'warn',
        fields: { timeoutMs: 100, requestsInProgress: 1 },
        message: 'http server drain timed out',
      },
    ]);
  });

  it('has nothing to close, as the Nest adapter, when no HTTP server was created', () => {
    const logger = new CapturingLogger();
    expect(new DrainingExpressAdapter(logger).close()).toBeUndefined();
    expect(logger.lines).toEqual([]);
  });
});
