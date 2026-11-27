import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import type { TCPSocketListener } from 'bun';
import { waitForSessionsGone } from '../../processes/support/database-sessions.ts';
import { type Instance, startInstance } from '../../processes/support/instances.ts';
import { ApiClient, CURRENCY, GAME, IDEMPOTENCY_KEY, PROVIDER, ROUND } from '../api/support.ts';
import { markGeneratedAmounts, markGeneratedTexts, newId } from '../support/fixtures.ts';
import { pollUntil } from '../support/poll.ts';
import { newTraceparent } from '../support/tracing.ts';
import { expectEveryWalletIntact } from '../wagering-application/support.ts';
import { createWorld, type World } from '../workers/support.ts';

// The real entry point in a child process, with tracing on and a collector that takes every
// connection and closes it without an answer: each export fails. The application goes on
// answering, and its console holds nothing but its own JSON lines.

setDefaultTimeout(60_000);

const NAME = 'tracing-collector-down';
const EXPORT_TIMEOUT_MS = 20_000;

/** A collector that is there and answers nothing: counts each connection and closes it at once. */
interface DeadCollector {
  readonly url: string;
  readonly connections: () => number;
  stop(): void;
}

function startDeadCollector(): DeadCollector {
  let connections = 0;
  const listener: TCPSocketListener = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(socket) {
        connections += 1;
        socket.end();
      },
      data() {},
    },
  });
  return {
    url: `http://127.0.0.1:${listener.port}`,
    connections: () => connections,
    stop: () => listener.stop(true),
  };
}

let collector: DeadCollector;
let world: World;
let instance: Instance;
let api: ApiClient;

beforeAll(async () => {
  collector = startDeadCollector();
  world = await createWorld();
  instance = await startInstance({
    name: NAME,
    env: {
      DATABASE_NAME: world.db.name,
      ...world.queues.env,
      OTEL_EXPORTER_OTLP_ENDPOINT: collector.url,
    },
  });
  api = new ApiClient(instance.baseUrl);
});

afterAll(async () => {
  try {
    await instance?.kill();
    if (world !== undefined) {
      await waitForSessionsGone(world.db, [NAME]);
    }
  } finally {
    try {
      await world?.close();
    } finally {
      collector?.stop();
    }
  }
});

/** POST /wallets for a new player; the response must be 201. */
async function openWallet(balance: string): Promise<{ id: string; playerId: string }> {
  const playerId = `player-${newId()}`;
  markGeneratedTexts(playerId);
  markGeneratedAmounts(balance);
  const response = await api.post('/wallets', {
    playerId,
    initialBalance: { amount: balance, currency: CURRENCY },
  });
  expect(response.status).toBe(201);
  return { id: String(response.body.id), playerId };
}

/** A BET over HTTP with a traceparent of its own; resolves with the status and the trace id. */
async function placeBet(
  wallet: { id: string; playerId: string },
  amount: string,
): Promise<{ status: number; traceId: string }> {
  const externalTransactionId = `ext-${newId()}`;
  const key = `${PROVIDER}:${externalTransactionId}`;
  markGeneratedTexts(key);
  markGeneratedAmounts(amount);
  const caller = newTraceparent();
  const response = await api.post(
    '/wagering/transactions',
    {
      providerId: PROVIDER,
      externalTransactionId,
      playerId: wallet.playerId,
      walletId: wallet.id,
      roundId: ROUND,
      gameId: GAME,
      kind: 'BET',
      money: { amount, currency: CURRENCY },
    },
    { [IDEMPOTENCY_KEY]: key, traceparent: caller.header },
  );
  return { status: response.status, traceId: caller.traceId };
}

/** Polls until the collector has taken more than `count` connections. */
function waitForExportsPast(count: number): Promise<number> {
  return pollUntil(
    `an export attempt past ${count}`,
    async () => (collector.connections() > count ? collector.connections() : undefined),
    { timeoutMs: EXPORT_TIMEOUT_MS, intervalMs: 25 },
  );
}

describe('an instance whose collector answers nothing', () => {
  it('logs that tracing started, with the origin of the endpoint', () => {
    expect(instance.withMessage('tracing started')).toEqual([
      expect.objectContaining({ level: 'info', otlpEndpoint: collector.url }),
    ]);
  });

  it('keeps answering while its exports fail, and writes only JSON lines', async () => {
    markGeneratedAmounts('80.00', '70.00');
    const wallet = await openWallet('100.00');
    const first = await placeBet(wallet, '20.00');
    expect(first.status).toBe(200);
    // Tracing is on in the child: its line carries the trace the caller sent.
    await instance.waitForLog(
      'the line of the first bet with its trace id',
      (record) => record.msg === 'wager transaction handled' && record.traceId === first.traceId,
    );

    const failed = await waitForExportsPast(0);
    const second = await placeBet(wallet, '10.00');
    expect(second.status).toBe(200);
    await waitForExportsPast(failed);

    // Still answering after the failed exports.
    expect((await api.get('/health/ready')).status).toBe(200);
    const read = await api.get(`/wallets/${wallet.id}`);
    expect(read.status).toBe(200);
    expect(read.body.balance).toEqual({ amount: '70.00', currency: CURRENCY });
    expect(await expectEveryWalletIntact(world.db)).toBe(1);

    expect(instance.running).toBe(true);
    expect(instance.rawStdout).toEqual([]);
    expect(instance.stderr()).toBe('');
    expect(
      instance.logs.filter((record) => ['warn', 'error', 'fatal'].includes(String(record.level))),
    ).toEqual([]);
  });
});
