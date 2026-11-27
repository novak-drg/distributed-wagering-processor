import net from 'node:net';

// Proxies a test puts between the code and the compose infrastructure, to make one dependency
// fail in a chosen way while the rest keeps working. Each test starts its own and stops it.

/** What the SQS proxy does with a call of one action. */
export type SqsCallMode =
  /** Forward it and return the answer. */
  | 'pass'
  /** Answer 500 without forwarding it. */
  | 'fail'
  /** Never answer; the caller's deadline ends the call. */
  | 'hang';

/** One call the SQS proxy received. */
export interface SqsCall {
  readonly action: string;
  readonly mode: SqsCallMode;
  /** The JSON request body. */
  readonly input: Readonly<Record<string, unknown>>;
}

/**
 * An HTTP proxy to MiniStack that passes, fails or never answers each SQS action (the
 * X-Amz-Target of the JSON protocol), as the test sets it. Point SQS_ENDPOINT at `url`.
 */
export class SqsProxy {
  readonly calls: SqsCall[] = [];
  private readonly modes = new Map<string, SqsCallMode>();
  private readonly server: ReturnType<typeof Bun.serve>;

  constructor(private readonly target = `http://127.0.0.1:${process.env.SQS_HOST_PORT ?? '4566'}`) {
    this.server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      // A hanging call stays open until its caller gives up.
      idleTimeout: 0,
      fetch: (request) => this.handle(request),
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  /** How calls of `action` (SendMessage, DeleteMessage, ...) are answered from now on. */
  set(action: string, mode: SqsCallMode): void {
    this.modes.set(action, mode);
  }

  /** The calls of `action` received so far, in order. */
  callsOf(action: string): SqsCall[] {
    return this.calls.filter((call) => call.action === action);
  }

  /** Stops listening and closes every open call. */
  stop(): void {
    this.server.stop(true);
  }

  private async handle(request: Request): Promise<Response> {
    const action = (request.headers.get('x-amz-target') ?? '').split('.').pop() ?? '';
    const body = await request.text();
    const mode = this.modes.get(action) ?? 'pass';
    this.calls.push({ action, mode, input: body === '' ? {} : JSON.parse(body) });
    if (mode === 'hang') {
      return new Promise<Response>(() => {});
    }
    if (mode === 'fail') {
      return new Response('{"__type":"InternalFailure","message":"injected by the test"}', {
        status: 500,
        headers: { 'content-type': 'application/x-amz-json-1.0' },
      });
    }
    const url = new URL(request.url);
    const upstream = await fetch(`${this.target}${url.pathname}${url.search}`, {
      method: request.method,
      headers: request.headers,
      body: request.method === 'GET' ? undefined : body,
    });
    return new Response(await upstream.arrayBuffer(), {
      status: upstream.status,
      headers: upstream.headers,
    });
  }
}

/**
 * A TCP proxy to PostgreSQL that can freeze: every connection, open or new, stays open while
 * nothing flows either way, as when the server or the network goes silent. It can also black-hole
 * only the connections open now, as a failover that leaves them half-open while new ones reach the
 * new server. Point DATABASE_PORT at `port` after start().
 */
export class PgProxy {
  private readonly sockets = new Set<net.Socket>();
  /** Sockets whose data is dropped for good. */
  private readonly blackholed = new Set<net.Socket>();
  private frozen = false;
  private readonly server: net.Server;
  private listeningPort = 0;

  constructor(private readonly targetPort = Number(process.env.POSTGRES_HOST_PORT ?? '5432')) {
    this.server = net.createServer((client) => this.connect(client));
  }

  get port(): number {
    return this.listeningPort;
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.listeningPort = (this.server.address() as net.AddressInfo).port;
  }

  /** From now on nothing passes, on open connections and on new ones. */
  freeze(): void {
    this.frozen = true;
    for (const socket of this.sockets) {
      socket.pause();
    }
  }

  /**
   * What either side of a connection open now sends is dropped from now on, and the connection
   * stays open until one side closes it. New connections work.
   */
  blackholeOpen(): void {
    for (const socket of this.sockets) {
      this.blackholed.add(socket);
    }
  }

  /** Traffic flows again, including what was held while frozen. */
  thaw(): void {
    this.frozen = false;
    for (const socket of this.sockets) {
      socket.resume();
    }
  }

  /** Closes every connection and stops listening. */
  async stop(): Promise<void> {
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();
    this.blackholed.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private connect(client: net.Socket): void {
    const upstream = net.connect(this.targetPort, '127.0.0.1');
    for (const socket of [client, upstream]) {
      this.sockets.add(socket);
      const end = (): void => {
        client.destroy();
        upstream.destroy();
        for (const side of [client, upstream]) {
          this.sockets.delete(side);
          this.blackholed.delete(side);
        }
      };
      socket.on('error', end);
      socket.on('close', end);
    }
    this.pipe(client, upstream);
    this.pipe(upstream, client);
    if (this.frozen) {
      client.pause();
      upstream.pause();
    }
  }

  /**
   * Forwards `from` to `to`; data read while frozen goes back to `from` until thaw(), data of a
   * black-holed socket is dropped.
   */
  private pipe(from: net.Socket, to: net.Socket): void {
    from.on('data', (data) => {
      if (this.blackholed.has(from)) {
        return;
      }
      if (this.frozen) {
        from.pause();
        from.unshift(data);
        return;
      }
      to.write(data);
    });
  }
}
