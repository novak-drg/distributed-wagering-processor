import { connect, type Socket } from 'node:net';

// One HTTP/1.1 connection written and read by hand. fetch hides which connection a request goes
// on and when the server ends one; here the test chooses to reuse the connection, as a pool or a
// load balancer does, and sees the server end it.

export interface KeepAliveResponse {
  readonly status: number;
  /** Header names in lower case. */
  readonly headers: Readonly<Record<string, string>>;
  /** The JSON body; {} when there is none. */
  readonly body: Record<string, unknown>;
}

export interface KeepAliveRequest {
  readonly json?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

interface Waiter {
  readonly resolve: (response: KeepAliveResponse) => void;
  readonly reject: (error: Error) => void;
}

export class KeepAliveConnection {
  /** Resolves once the connection is gone, whoever ended it. */
  readonly ended: Promise<void>;
  /** True once the connection is gone. */
  closed = false;
  /** True when the server ended the connection, not destroy(). */
  endedByServer = false;
  private destroyed = false;
  private received = Buffer.alloc(0);
  private readonly waiting: Waiter[] = [];

  private constructor(private readonly socket: Socket) {
    socket.on('data', (chunk: Buffer) => {
      this.received = Buffer.concat([this.received, chunk]);
      this.readResponses();
    });
    // A reset by the server ends the connection too; 'close' follows.
    socket.on('error', () => {});
    this.ended = new Promise((resolve) => {
      socket.once('close', () => {
        this.closed = true;
        this.endedByServer = !this.destroyed;
        for (const waiter of this.waiting.splice(0)) {
          waiter.reject(new Error('the connection ended before the response'));
        }
        resolve();
      });
    });
  }

  /** Connects to `baseUrl` (http://host:port). */
  static open(baseUrl: string): Promise<KeepAliveConnection> {
    const url = new URL(baseUrl);
    return new Promise((resolve, reject) => {
      const socket = connect(Number(url.port), url.hostname);
      socket.once('connect', () => resolve(new KeepAliveConnection(socket)));
      socket.once('error', reject);
    });
  }

  /** Sends one request on this connection; rejects if the connection ends before the answer. */
  request(
    method: string,
    path: string,
    options: KeepAliveRequest = {},
  ): Promise<KeepAliveResponse> {
    if (this.closed) {
      return Promise.reject(new Error('the connection has ended'));
    }
    const body = options.json === undefined ? '' : JSON.stringify(options.json);
    const headers: Record<string, string> = {
      host: 'localhost',
      ...options.headers,
      ...(options.json === undefined
        ? {}
        : {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(body)),
          }),
    };
    const head = Object.entries(headers)
      .map(([name, value]) => `${name}: ${value}\r\n`)
      .join('');
    return new Promise((resolve, reject) => {
      this.waiting.push({ resolve, reject });
      this.socket.write(`${method} ${path} HTTP/1.1\r\n${head}\r\n${body}`);
    });
  }

  destroy(): void {
    this.destroyed = true;
    this.socket.destroy();
  }

  /** Every complete response received goes to the oldest request without one. */
  private readResponses(): void {
    for (;;) {
      const headEnd = this.received.indexOf('\r\n\r\n');
      if (headEnd < 0) {
        return;
      }
      const [statusLine = '', ...headerLines] = this.received
        .subarray(0, headEnd)
        .toString('latin1')
        .split('\r\n');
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
      const text = this.received.subarray(bodyStart, bodyEnd).toString('utf8');
      this.received = this.received.subarray(bodyEnd);
      this.waiting.shift()?.resolve({
        status: Number(statusLine.split(' ')[1]),
        headers,
        body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>),
      });
    }
  }
}
