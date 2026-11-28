import net from 'node:net';

// Proxies a test puts between the code and the compose infrastructure, to make one dependency
// fail in a chosen way, or stop at a chosen call, while the rest keeps working. Each test starts
// its own and stops it.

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
  /** The X-Amz-Target header without its "AmazonSQS." prefix, such as "DeleteMessage". */
  readonly action: string;
  readonly mode: SqsCallMode;
  /** The JSON request body. */
  readonly input: Readonly<Record<string, unknown>>;
  /** The broker's JSON answer; absent until it came, and for good on a call never forwarded. */
  readonly response?: Readonly<Record<string, unknown>>;
  /** The broker's status, set with `response`. */
  readonly status?: number;
}

/** Which call to hold: the first one of `action` on the queue named `queueName`. */
export interface HoldRule {
  readonly action: 'DeleteMessage' | 'SendMessageBatch';
  /**
   * before-forward: the broker does not see the call. after-forward: the broker answered, and the
   * caller does not learn it. Either way until the call is released, if ever.
   */
  readonly when: 'before-forward' | 'after-forward';
  /** Only calls whose QueueUrl ends with "/" + queueName. */
  readonly queueName: string;
}

/** A call the proxy holds and never answers, unless the test releases it. */
export interface HeldCall {
  /** The name of the proxy that holds it: the instance it stands in front of. */
  readonly instance: string;
  /** That proxy; still the right one after an instance of the same name is started again. */
  readonly proxy: SqsProxy;
  /** The call as recorded; `response` and `status` are set only for an after-forward hold. */
  readonly call: SqsCall;
  /**
   * Resolves when the caller's connection goes away: its process died, or the caller gave up on
   * the call at its own deadline. It does not prove a death; the exit of the process does.
   */
  readonly callerGone: Promise<void>;
  /**
   * Lets the call go on: held before-forward, it is forwarded and its caller gets the broker's
   * answer; held after-forward, its caller gets the answer held.
   */
  release(): void;
}

export interface Hold {
  /** Resolves with the call, once one matches. */
  readonly held: Promise<HeldCall>;
  /** Disarms the rule if no call matched it yet. */
  cancel(): void;
}

/** Shared by holds armed together: the first of them to match takes it; the others never match. */
export interface HoldTurn {
  taken: boolean;
}

export interface SqsProxyOptions {
  /** Shown in HeldCall.instance; defaults to "sqs". */
  readonly name?: string;
  /** Where calls go; defaults to the MiniStack published by docker-compose.yml. */
  readonly target?: string;
}

const TARGET_PREFIX = 'AmazonSQS.';

/** Headers of the broker's answer that describe its framing, which the proxy sends anew. */
const FRAMING_HEADERS = ['content-length', 'content-encoding', 'transfer-encoding', 'connection'];

interface RecordedCall {
  readonly action: string;
  readonly mode: SqsCallMode;
  readonly input: Readonly<Record<string, unknown>>;
  response?: Readonly<Record<string, unknown>>;
  status?: number;
}

interface ArmedHold {
  readonly rule: HoldRule;
  readonly turn: HoldTurn;
  readonly resolve: (held: HeldCall) => void;
}

/** The JSON object in `text`, or undefined when there is none. */
function jsonObjectOf(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Resolves when the client of a request disconnects. */
function goneWith(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
    } else {
      signal.addEventListener('abort', () => resolve(), { once: true });
    }
  });
}

/**
 * An HTTP proxy to MiniStack that passes, fails or never answers each SQS action (the
 * X-Amz-Target of the JSON protocol), as the test sets it, records every call with the broker's
 * answer, and can hold one chosen call without ever answering it. Point SQS_ENDPOINT at `url`.
 */
export class SqsProxy {
  readonly name: string;
  readonly calls: SqsCall[] = [];
  private readonly target: string;
  private readonly modes = new Map<string, SqsCallMode>();
  private readonly holds = new Set<ArmedHold>();
  /** Calls forwarded and not answered yet. */
  private readonly atBroker = new Set<RecordedCall>();
  private readonly server: ReturnType<typeof Bun.serve>;

  constructor(options: SqsProxyOptions = {}) {
    this.name = options.name ?? 'sqs';
    this.target = options.target ?? `http://127.0.0.1:${process.env.SQS_HOST_PORT ?? '4566'}`;
    this.server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      // A hanging or held call stays open until its caller goes away.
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

  /**
   * Holds the next call of a passing action that matches `rule`, and never answers it. Holds that
   * share a `turn` take one call between them (holdFirst).
   */
  hold(rule: HoldRule, turn: HoldTurn = { taken: false }): Hold {
    let resolve: (held: HeldCall) => void = () => {};
    const held = new Promise<HeldCall>((done) => {
      resolve = done;
    });
    const armed: ArmedHold = { rule, turn, resolve };
    this.holds.add(armed);
    return { held, cancel: () => this.holds.delete(armed) };
  }

  /**
   * Calls forwarded that the broker has not answered yet, such as a long poll. A caller that died
   * leaves its long poll open at the broker until the poll's wait ends, and MiniStack can still hand
   * that poll a message, which then stays in flight for its visibility timeout.
   */
  waitingOnBroker(): SqsCall[] {
    return [...this.atBroker];
  }

  /** The body of the message that a ReceiveMessage answer delivered with this receipt handle. */
  bodyOfReceipt(receiptHandle: string): string | undefined {
    for (const call of this.callsOf('ReceiveMessage')) {
      const messages = call.response?.Messages;
      if (!Array.isArray(messages)) {
        continue;
      }
      for (const message of messages as readonly Record<string, unknown>[]) {
        if (message.ReceiptHandle === receiptHandle && typeof message.Body === 'string') {
          return message.Body;
        }
      }
    }
    return undefined;
  }

  /** Stops listening and closes every open call. */
  stop(): void {
    this.holds.clear();
    this.server.stop(true);
  }

  private async handle(request: Request): Promise<Response> {
    const target = request.headers.get('x-amz-target') ?? '';
    const action = target.startsWith(TARGET_PREFIX) ? target.slice(TARGET_PREFIX.length) : target;
    const callerGone = goneWith(request.signal);
    const body = await request.text();
    const mode = this.modes.get(action) ?? 'pass';
    const call: RecordedCall = { action, mode, input: jsonObjectOf(body) ?? {} };
    this.calls.push(call);
    if (mode === 'hang') {
      return new Promise<Response>(() => {});
    }
    if (mode === 'fail') {
      return new Response('{"__type":"InternalFailure","message":"injected by the test"}', {
        status: 500,
        headers: { 'content-type': 'application/x-amz-json-1.0' },
      });
    }
    // A held call waits here until it is released; one never released is never answered.
    await this.takeHold(call, 'before-forward', callerGone);
    const url = new URL(request.url);
    // Not aborted when the caller goes away: the broker keeps a long poll of a dead caller open,
    // and can still hand it a message, so the proxy shows that call open too.
    this.atBroker.add(call);
    let upstream: Response;
    let answer: ArrayBuffer;
    try {
      upstream = await fetch(`${this.target}${url.pathname}${url.search}`, {
        method: request.method,
        headers: request.headers,
        body: request.method === 'GET' ? undefined : body,
      });
      answer = await upstream.arrayBuffer();
    } finally {
      this.atBroker.delete(call);
    }
    call.status = upstream.status;
    call.response = jsonObjectOf(new TextDecoder().decode(answer)) ?? {};
    await this.takeHold(call, 'after-forward', callerGone);
    const headers = new Headers(upstream.headers);
    for (const name of FRAMING_HEADERS) {
      headers.delete(name);
    }
    return new Response(answer, { status: upstream.status, headers });
  }

  /**
   * Resolves at once unless an armed hold takes `call`; then when the call is released. Holds whose
   * turn was taken elsewhere are dropped.
   */
  private takeHold(
    call: RecordedCall,
    when: HoldRule['when'],
    callerGone: Promise<void>,
  ): Promise<void> {
    const queueUrl = call.input.QueueUrl;
    for (const armed of this.holds) {
      if (armed.turn.taken) {
        this.holds.delete(armed);
        continue;
      }
      const { rule } = armed;
      if (
        rule.action === call.action &&
        rule.when === when &&
        typeof queueUrl === 'string' &&
        queueUrl.endsWith(`/${rule.queueName}`)
      ) {
        armed.turn.taken = true;
        this.holds.delete(armed);
        return new Promise<void>((release) => {
          armed.resolve({ instance: this.name, proxy: this, call, callerGone, release });
        });
      }
    }
    return Promise.resolve();
  }
}

/**
 * Arms `rule` on every proxy; the first call that matches on any of them is held, and the rule is
 * disarmed on the others at that moment.
 */
export function holdFirst(proxies: Iterable<SqsProxy>, rule: HoldRule): Promise<HeldCall> {
  const turn: HoldTurn = { taken: false };
  const holds = [...proxies].map((proxy) => proxy.hold(rule, turn));
  if (holds.length === 0) {
    return Promise.reject(new Error('holdFirst needs at least one proxy'));
  }
  return Promise.race(holds.map((hold) => hold.held)).finally(() => {
    for (const hold of holds) {
      hold.cancel();
    }
  });
}

/**
 * A TCP proxy to PostgreSQL that can freeze: every connection, open or new, stays open while
 * nothing flows either way, as when the server or the network goes silent. It can also black-hole
 * only the connections open now, as a failover that leaves them half-open while new ones reach the
 * new server, or go down: every connection is closed until it comes back. Point DATABASE_PORT at
 * `port` after start().
 */
export class PgProxy {
  private readonly sockets = new Set<net.Socket>();
  /** Sockets whose data is dropped for good. */
  private readonly blackholed = new Set<net.Socket>();
  private frozen = false;
  private down = false;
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

  /**
   * The server goes down: every connection open now is closed, and from now on every new one is
   * closed as soon as it arrives, until comeBack().
   */
  goDown(): void {
    this.down = true;
    for (const socket of this.sockets) {
      socket.destroy();
    }
  }

  /** The server is back: new connections reach it again. */
  comeBack(): void {
    this.down = false;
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
    if (this.down) {
      client.destroy();
      return;
    }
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
