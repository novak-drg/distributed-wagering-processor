import { describe, expect, it } from 'bun:test';
import { DEFAULT_OPTIONS } from './args.ts';
import type { EnvironmentRecord } from './environment.ts';
import type { HistogramDelta } from './metrics.ts';
import {
  type BlockReport,
  blockReport,
  type CheckResult,
  type HotClientsReport,
  type LoadReport,
  type RepetitionReport,
  runPassed,
} from './report.ts';
import { publisherBehind, renderMarkdown } from './report-markdown.ts';

const environment: EnvironmentRecord = {
  os: { platform: 'linux', release: '6.8.0', arch: 'x64' },
  cpu: { model: 'Example CPU', logicalCores: 8 },
  memoryBytes: 16 * 1024 ** 3,
  bun: { version: '1.4.4', revision: '38afee6c84fcf48c0edb2466aa4b27d287a59c30' },
  docker: {
    serverVersion: '29.8.0',
    cpus: 8,
    memoryBytes: 8 * 1024 ** 3,
    operatingSystem: 'Docker Desktop',
  },
  runningContainers: 4,
  postgres: {
    version: 'PostgreSQL 17.12 on x86_64-pc-linux-musl, compiled by gcc',
    maxConnections: 100,
  },
  ministackVersion: '1.5.44',
  code: { commit: 'c28338ebbb95e10152c014aa3fe86813bd57bb32', uncommittedChanges: false },
  versions: { '@nestjs/core': '12.6.3', pg: '8.23.1' },
  configuration: {
    poolMaxConnections: 20,
    poolAcquireTimeoutMs: 5000,
    transactionRunner: {
      lockTimeoutMs: 5000,
      statementTimeoutMs: 15000,
      idleInTransactionTimeoutMs: 30000,
    },
    outboxPublisher: { batchSize: 10, idleDelayMs: 500 },
    consumer: { maxMessages: 10, waitTimeSeconds: 5 },
    instanceLogLevel: 'info',
    sqsMaxReceiveCount: 10,
  },
  databaseRoundTripMs: 0.56,
};

const BOUNDS = [
  0.001,
  0.0025,
  0.005,
  0.01,
  0.025,
  0.05,
  0.1,
  0.25,
  0.5,
  1,
  2.5,
  5,
  10,
  Number.POSITIVE_INFINITY,
];

/** A histogram from the observations of each bucket, the +Inf one last. */
function histogram(perBucket: readonly number[], sum: number): HistogramDelta {
  let running = 0;
  const cumulative = perBucket.map((count) => {
    running += count;
    return running;
  });
  return { bounds: BOUNDS, cumulative, sum, count: running };
}

/** What a repetition that never read /metrics carries: NaN where a number is missing. */
const UNREAD: HistogramDelta = { bounds: [], cumulative: [], sum: Number.NaN, count: Number.NaN };

const latency = (count: number, base: number): RepetitionReport['latency'] =>
  count === 0
    ? { count: 0 }
    : { count, p50: base, p95: base * 2, p99: base * 3, max: base * 4, mean: base * 1.1 };

const passingChecks: CheckResult[] = [
  { name: 'balance equals ledger', passed: true, detail: '32 wallets, 0 differ' },
  {
    name: 'no duplicated debit',
    passed: true,
    detail: '0 wallets with debits unlike their transactions',
  },
  { name: 'no deadlock', passed: true, detail: '0 deadlocks' },
];

function repetition(overrides: Partial<RepetitionReport> = {}): RepetitionReport {
  return {
    repetition: 1,
    windowMs: 8000,
    throughputPerSecond: 812.4,
    latency: latency(6499, 38.69),
    byStatus: { '200': 6499 },
    byCode: {},
    errorRate: 0,
    inFlightAtEnd: 32,
    generatorCpuPercent: 14.2,
    sqlCommitsPerSecond: 1624,
    deadlocks: 0,
    transientFailures: {},
    lockWait: histogram([6000, 300, 100, 50, 30, 10, 5, 3, 1, 0, 0, 0, 0, 0], 1.5),
    outbox: {
      lag: latency(12998, 250),
      drainMs: 1200.4,
      pendingMax: 120,
      oldestAgeMaxSeconds: 0.7,
      publishLag: histogram([0, 0, 0, 0, 100, 400, 800, 900, 100, 0, 0, 0, 0, 0], 80),
      gaugeSeries: [
        { atMs: 1000, pending: 20, oldestAgeSeconds: 0.1 },
        { atMs: 2000, pending: 120, oldestAgeSeconds: 0.7 },
        { atMs: 3000, pending: 60, oldestAgeSeconds: 0.4 },
      ],
    },
    checks: passingChecks,
    ...overrides,
  };
}

const distinctBlock = blockReport({
  scenario: 'distinct',
  instances: 1,
  concurrency: 32,
  repetitions: [
    repetition(),
    repetition({
      repetition: 2,
      throughputPerSecond: 790.9,
      outbox: { ...repetition().outbox, gaugeSeries: undefined },
    }),
  ],
});

const hotBlock = blockReport({
  scenario: 'hot',
  instances: 3,
  concurrency: 64,
  repetitions: [
    repetition({
      throughputPerSecond: 128,
      byStatus: { '200': 1000, '503': 3 },
      byCode: { TEMPORARILY_UNAVAILABLE: 3 },
      errorRate: 0.003,
      lockWait: histogram([0, 0, 0, 0, 0, 0, 0, 100, 600, 200, 80, 18, 2, 0], 400),
      transientFailures: { LOCK_TIMEOUT: 2, DEADLOCK: 1 },
    }),
  ],
});

const unreadBlock = blockReport({
  scenario: 'mixed',
  instances: 1,
  concurrency: 32,
  repetitions: [
    repetition({
      lockWait: UNREAD,
      outbox: {
        lag: latency(0, 0),
        drainMs: 500,
        pendingMax: Number.NaN,
        oldestAgeMaxSeconds: Number.NaN,
        publishLag: UNREAD,
      },
      checks: [
        ...passingChecks,
        {
          name: 'answers match the database',
          passed: false,
          detail: '2 answers differ, e.g. 0190aaaa-0000-7000-8000-000000000001',
        },
      ],
    }),
  ],
});

const queueBlock = blockReport({
  scenario: 'queue',
  instances: 3,
  repetitions: [
    repetition({
      throughputPerSecond: 910,
      latency: { count: 0 },
      byStatus: {},
      inFlightAtEnd: 0,
      queue: {
        sent: 500,
        duplicatesSent: 50,
        duplicateDeliveries: 50,
        deadLettered: 0,
        retries: 0,
        sendMs: 120.5,
        drainMs: 600.2,
        timeToApply: latency(500, 300),
        handling: histogram([0, 0, 0, 0, 100, 300, 100, 0, 0, 0, 0, 0, 0, 0], 20),
      },
    }),
  ],
});

const failedBlock = blockReport({
  scenario: 'mixed',
  instances: 3,
  concurrency: 64,
  repetitions: [],
  failure: 'Error: an instance exited before the load ended',
});

function report(blocks: readonly BlockReport[], finalChecks: readonly CheckResult[]): LoadReport {
  return {
    runId: '83c998c7',
    startedAt: '2026-11-27T12:22:48.170Z',
    finishedAt: '2026-11-27T12:23:39.086Z',
    environment,
    options: DEFAULT_OPTIONS,
    blocks,
    finalChecks,
    passed: runPassed(blocks, finalChecks),
  };
}

const finalChecks: CheckResult[] = [
  { name: 'balance equals ledger', passed: true, detail: '800 wallets, 0 differ' },
  { name: 'inbox processed', passed: true, detail: '0 messages unprocessed' },
];

const passingReport = report([distinctBlock, hotBlock, queueBlock], finalChecks);
const failingReport = report(
  [distinctBlock, unreadBlock, failedBlock],
  [
    ...finalChecks,
    { name: 'nothing left pending', passed: false, detail: '3 transactions pending' },
  ],
);

describe('renderMarkdown', () => {
  it('writes the header, environment, method, summary, blocks and checks in order', () => {
    const markdown = renderMarkdown(passingReport);

    const positions = [
      '# Relatório do teste de carga',
      '## 2. Ambiente',
      '## 3. Metodologia',
      '## 4. Resumo',
      '## 5. Blocos',
      '## 6. Corretude',
    ].map((heading) => markdown.indexOf(heading));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(markdown).toContain('`83c998c7`');
    expect(markdown).toContain('commit `c28338e`, árvore limpa');
    expect(markdown).toContain('(duração: 51 s)');
    expect(markdown).toContain('✓ aprovado');
  });

  it('names the environment with units and the honest caveats', () => {
    const markdown = renderMarkdown(passingReport);

    expect(markdown).toContain('| Memória | 16,0 GiB |');
    expect(markdown).toContain('| Ida e volta ao banco | 0,56 ms');
    expect(markdown).toContain('| Containers rodando na máquina | 4 |');
    expect(markdown).toContain('| MiniStack | 1.5.44 |');
    expect(markdown).toContain('mesma máquina');
  });

  it('states the method and labels the approximate numbers as approximate', () => {
    const markdown = renderMarkdown(passingReport);

    expect(markdown).toContain('laço fechado');
    expect(markdown).toContain('*coordinated omission*');
    expect(markdown).toContain('posto mais próximo');
    expect(markdown).toContain('Quantis de histograma são aproximados');
    expect(markdown).toContain('Janela medida: 8 s');
    expect(markdown).toContain('Aquecimento: 2 s');
  });

  it('writes one summary row per block with the median and the range of the repetitions', () => {
    const markdown = renderMarkdown(passingReport);

    expect(markdown).toContain('| 1 | distinct | 1 | 32 | 2 | 802 (791–812) |');
    // One repetition has no spread: the value alone, never "128 (128–128)".
    expect(markdown).toContain('| 2 | hot | 3 | 64 | 1 repetição: sem dispersão | 128 |');
    expect(markdown).toContain('| 3 | queue | 3 | — | 1 repetição: sem dispersão | 910 |');
    expect(markdown).toContain('| 0,30 |');
    expect(markdown).not.toContain('(128–128)');
  });

  it('counts 503 and LOCK_TIMEOUT of a block in the summary', () => {
    const markdown = renderMarkdown(passingReport);

    const row = markdown.split('\n').find((line) => line.startsWith('| 2 | hot |'));
    expect(row).toBeDefined();
    const cells = (row as string).split(' | ');
    expect(cells).toContain('3');
    expect(cells).toContain('2');
  });

  it('writes bucket quantiles as upper bounds and says they are approximate', () => {
    const markdown = renderMarkdown(passingReport);

    expect(markdown).toContain('| ≤ 500 | ≤ 2500 | ≤ 5000 |');
    expect(markdown).toContain('p99 (ms, aprox.)');
    expect(markdown).toContain('limites superiores');
  });

  it('writes a quantile above the last finite bound as greater than it', () => {
    const above = report(
      [
        blockReport({
          scenario: 'hot',
          instances: 1,
          concurrency: 32,
          repetitions: [
            repetition({ lockWait: histogram([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 10], 200) }),
          ],
        }),
      ],
      finalChecks,
    );

    expect(renderMarkdown(above)).toContain('> 10000');
  });

  it('shows the lock wait share above 5 ms, 50 ms, 500 ms and 2,5 s', () => {
    const markdown = renderMarkdown(passingReport);

    for (const limit of ['5 ms', '50 ms', '500 ms', '2500 ms']) {
      expect(markdown).toContain(`Acima de ${limit}`);
    }
    expect(markdown).toContain('| 1 | 1000 |');
  });

  it('writes the exact outbox lag, the drain and the gauge series', () => {
    const markdown = renderMarkdown(passingReport);

    expect(markdown).toContain('Lag exato pelo banco');
    expect(markdown).toContain('| 1 | 12998 | 250,00 | 500,00 | 750,00 | 1000,00 | 1200 |');
    expect(markdown).toContain('3 leituras');
    expect(markdown).toContain('1 s → 20 pendentes, mais antigo 0,1 s');
  });

  it('writes a missing gauge series as not measured, never as zero', () => {
    const markdown = renderMarkdown(passingReport);

    expect(markdown).toContain('- Repetição 2: série dos gauges não medida.');
  });

  it('writes metrics that were never read as not measured, never as zero', () => {
    const markdown = renderMarkdown(failingReport);
    const section = markdown.slice(
      markdown.indexOf('### Bloco 2'),
      markdown.indexOf('### Bloco 3'),
    );

    expect(section).toContain('| 1 | 0 | não medido | 0 |');
    expect(section).toContain('| 1 | não medido | não medido | não medido | não medido |');
    expect(section).toContain(
      '| 1 | não medido | não medido | não medido | não medido | não medido | não medido |',
    );
    expect(section).not.toContain('nenhuma |');
    const summaryRow = markdown.split('\n').find((line) => line.startsWith('| 2 | mixed |'));
    expect(summaryRow).toContain('não medido');
  });

  it('writes a window without samples as no sample, not as zero latency', () => {
    const markdown = renderMarkdown(failingReport);

    expect(markdown).toContain('sem amostra');
  });

  it('writes the queue block with its counters and the time to apply', () => {
    const markdown = renderMarkdown(passingReport);
    const section = markdown.slice(
      markdown.indexOf('### Bloco 3'),
      markdown.indexOf('## 6. Corretude'),
    );

    expect(section).toContain('Vazão (msg/s)');
    expect(section).toContain('| 1 | 500 | 50 | 50 | 0 | 0 | 121 | 600 |');
    expect(section).toContain('Tempo até aplicar p50 (ms)');
    expect(section).toContain('sobretudo tempo em fila');
    expect(section).toContain('| 1 | 500 | 300,00 | 600,00 | 900,00 | 1200,00 | 40,00 |');
    expect(section).not.toContain('Respostas por status HTTP');
  });

  it('shows a block that did not finish as a failure, never hides it', () => {
    const markdown = renderMarkdown(failingReport);

    expect(markdown).toContain('✗ FALHA: o bloco não terminou.');
    expect(markdown).toContain('Error: an instance exited before the load ended');
    expect(markdown).toContain('Nenhuma repetição foi concluída; nada deste bloco foi medido.');
    const row = markdown.split('\n').find((line) => line.startsWith('| 3 | mixed |'));
    expect(row).toContain('0 (bloco incompleto)');
    expect(row).toContain('✗ falha');
    expect(row).not.toContain('| 0 (0');
    expect(markdown).toContain(
      '- ✗ Bloco 3 não terminou: Error: an instance exited before the load ended',
    );
  });

  it('marks every check with a tick or a cross and lists the failures with their detail', () => {
    const markdown = renderMarkdown(failingReport);

    expect(markdown).toContain('✗ reprovado (2 conferências falharam; 1 bloco não terminou)');
    expect(markdown).toContain('| balance equals ledger | ✓ | ✓ | 32 wallets, 0 differ |');
    expect(markdown).toContain(
      '| answers match the database | ✗ | 2 answers differ, e.g. 0190aaaa-0000-7000-8000-000000000001 |',
    );
    expect(markdown).toContain(
      '- ✗ Bloco 2, repetição 1, answers match the database: 2 answers differ',
    );
    expect(markdown).toContain('| nothing left pending | ✗ | 3 transactions pending |');
    expect(markdown).toContain(
      '- ✗ Conferência final, nothing left pending: 3 transactions pending',
    );
  });

  it('says there was no failure when every check passed', () => {
    const markdown = renderMarkdown(passingReport);

    expect(markdown).toContain('Nenhuma falha.');
    expect(markdown).not.toMatch(/\| ✗|- ✗/);
    expect(markdown).toContain('| inbox processed | ✓ | 0 messages unprocessed |');
  });

  it('warns when the generator may have limited the load', () => {
    const busy = report(
      [
        blockReport({
          scenario: 'distinct',
          instances: 1,
          concurrency: 8,
          repetitions: [repetition({ generatorCpuPercent: 82 })],
        }),
      ],
      finalChecks,
    );

    expect(renderMarkdown(busy)).toContain('o gerador passou de 70% de um núcleo');
    expect(renderMarkdown(passingReport)).not.toContain('o gerador passou de 70%');
  });

  it('writes the same text for a report read back from report.json', () => {
    for (const original of [passingReport, failingReport]) {
      const readBack = JSON.parse(JSON.stringify(original)) as LoadReport;

      expect(renderMarkdown(readBack)).toBe(renderMarkdown(original));
    }
  });

  it('never prints a raw NaN, null, undefined or Infinity', () => {
    for (const original of [passingReport, failingReport]) {
      const readBack = JSON.parse(JSON.stringify(original)) as LoadReport;
      for (const markdown of [renderMarkdown(original), renderMarkdown(readBack)]) {
        expect(markdown).not.toMatch(/\b(NaN|null|undefined|Infinity)\b/);
      }
    }
  });

  it('reports an environment that could not be read as unavailable', () => {
    const blind = report([distinctBlock], finalChecks);
    const markdown = renderMarkdown({
      ...blind,
      environment: {
        ...environment,
        docker: null,
        runningContainers: null,
        ministackVersion: null,
        code: { commit: null, uncommittedChanges: null },
      },
    });

    expect(markdown).toContain('| Docker | indisponível |');
    expect(markdown).toContain('| Containers rodando na máquina | indisponível |');
    expect(markdown).toContain('| MiniStack | indisponível |');
    expect(markdown).toContain('fora de um repositório git');
  });

  it('leaves out the method of a scenario the run did not include', () => {
    const httpOnly = renderMarkdown({
      ...passingReport,
      options: { ...DEFAULT_OPTIONS, scenarios: ['distinct'] },
    });
    const withQueue = renderMarkdown(passingReport);

    expect(httpOnly).not.toContain('- **Fila:**');
    expect(withQueue).toContain('- **Fila:**');
  });

  it('keeps table cells on one line even when a detail has a pipe or a line break', () => {
    const odd = report(
      [
        blockReport({
          scenario: 'distinct',
          instances: 1,
          concurrency: 8,
          repetitions: [
            repetition({ checks: [{ name: 'odd', passed: false, detail: 'a | b\nc' }] }),
          ],
        }),
      ],
      finalChecks,
    );

    expect(renderMarkdown(odd)).toContain('| odd | ✗ | a \\| b c |');
  });

  it('carries no amount, player id or key: only aggregates and what the checks name', () => {
    const markdown = renderMarkdown(passingReport);

    expect(markdown).not.toMatch(/R\$|BRL|playerId|idempotency|Authorization/i);
  });
});

describe('renderMarkdown: what each number counts', () => {
  const one = (block: BlockReport): string => renderMarkdown(report([block], finalChecks));
  const blockText = (markdown: string): string =>
    markdown.slice(markdown.indexOf('## 5. Blocos'), markdown.indexOf('## 6. Corretude'));

  it('states the three rules of the window in the method', () => {
    const markdown = renderMarkdown(passingReport);

    expect(markdown).toContain(
      'pedidos concluídos dentro da janela ÷ duração da janela, qualquer que seja o instante em que começaram',
    );
    expect(markdown).toContain(
      'todo pedido iniciado dentro da janela, com o desfecho dos que ainda estavam em voo quando ela fechou',
    );
    expect(markdown).toContain('a segunda depois de o sistema ficar quieto');
  });

  it('never turns a missing number into zero: deadlocks, 503 of the queue, an error rate without requests', () => {
    const missing = report(
      [
        blockReport({
          scenario: 'distinct',
          instances: 1,
          concurrency: 8,
          repetitions: [
            repetition({
              deadlocks: Number.NaN,
              latency: { count: 0 },
              byStatus: {},
              errorRate: Number.NaN,
            }),
          ],
        }),
        queueBlock,
      ],
      finalChecks,
    );
    const readBack = JSON.parse(JSON.stringify(missing)) as LoadReport;
    const markdown = renderMarkdown(readBack);

    const distinct = markdown.split('\n').find((line) => line.startsWith('| 1 | distinct |'));
    expect(distinct?.split(' | ')[12]).toBe('não medido');
    expect(distinct).toContain('sem amostra');
    const queue = markdown.split('\n').find((line) => line.startsWith('| 2 | queue |'));
    expect(queue?.split(' | ')[10]).toBe('—');
    expect(blockText(markdown)).toContain('| 1 | 8,0 | 812 | sem amostra |');
  });

  it('names the queue rate the share not applied and its retries informative', () => {
    const markdown = renderMarkdown(passingReport);

    expect(markdown).toContain('Taxa de erro (%; na fila, fração não aplicada)');
    expect(blockText(markdown)).toContain('Fração não aplicada');
    expect(markdown).toContain('Retentativas (informativo)');
    expect(markdown).toContain('As retentativas de entrega são informativas');
  });

  it('writes a bucket bound as it is: 2,5 ms, not 3', () => {
    const markdown = one(
      blockReport({
        scenario: 'distinct',
        instances: 1,
        concurrency: 8,
        repetitions: [
          repetition({ lockWait: histogram([0, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 0.02) }),
        ],
      }),
    );

    expect(markdown).toContain('| ≤ 2,5 | ≤ 2,5 | ≤ 2,5 |');
    expect(markdown).not.toContain('≤ 3 ');
  });

  it('never writes -0 for a reading taken just before the window opened', () => {
    const markdown = one(
      blockReport({
        scenario: 'distinct',
        instances: 1,
        concurrency: 8,
        repetitions: [
          repetition({
            outbox: {
              ...repetition().outbox,
              gaugeSeries: [
                { atMs: -1, pending: 5, oldestAgeSeconds: -0.0001 },
                { atMs: 999, pending: 3, oldestAgeSeconds: 0.2 },
              ],
            },
          }),
        ],
      }),
    );

    expect(markdown).toContain('0 s → 5 pendentes, mais antigo 0,0 s');
    expect(markdown).not.toMatch(/-0(?![\d,])/);
  });

  it('gives the mixed block operations per second and HTTP requests per second', () => {
    const markdown = one(
      blockReport({
        scenario: 'mixed',
        instances: 1,
        concurrency: 32,
        repetitions: [repetition({ throughputPerSecond: 600, httpRequestsPerSecond: 615 })],
      }),
    );

    expect(markdown).toContain('Vazão (operações/s; um par disputado conta como uma operação)');
    expect(markdown).toContain('| Pedidos HTTP/s |');
    expect(blockText(markdown)).toContain('| 1 | 8,0 | 600 | 615 |');
    expect(markdown).toContain('um reembolso disputado são dois pedidos HTTP');
  });

  it('labels the gauge maxima as the highest of the readings every second', () => {
    expect(renderMarkdown(passingReport)).toContain('Pendentes, máximo das leituras a cada 1 s');
  });

  it('warns when the pending outbox grew over the window and ended at its highest', () => {
    const growing = [
      { atMs: 0, pending: 100, oldestAgeSeconds: 0.1 },
      { atMs: 1000, pending: 200, oldestAgeSeconds: 1.1 },
      { atMs: 2000, pending: 300, oldestAgeSeconds: 2.1 },
    ];
    expect(publisherBehind(growing, 8000)).toEqual({ from: 100, to: 300 });
    // Up then down again: the publisher caught up.
    expect(publisherBehind(repetition().outbox.gaugeSeries, 8000)).toBeUndefined();
    // The reading due at the end of the window, a little late, still counts: here it fell again.
    expect(
      publisherBehind([...growing, { atMs: 3012, pending: 250, oldestAgeSeconds: 2.5 }], 3000),
    ).toBeUndefined();
    // Readings after the window do not count.
    expect(
      publisherBehind([...growing, { atMs: 9000, pending: 400, oldestAgeSeconds: 3 }], 2500),
    ).toEqual({ from: 100, to: 300 });

    const markdown = one(
      blockReport({
        scenario: 'distinct',
        instances: 3,
        concurrency: 64,
        repetitions: [repetition({ outbox: { ...repetition().outbox, gaugeSeries: growing } })],
      }),
    );
    expect(markdown).toContain(
      'o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 100 para 300 na repetição 1',
    );
    expect(markdown).toContain('o lag da outbox depende da duração da janela');
    expect(renderMarkdown(passingReport)).not.toContain('a vazão de escrita neste bloco');
  });

  it('shows the publish lag quantiles only when the histogram counts the events of the exact lag', () => {
    const exact = latency(2300, 250);
    const same = one(
      blockReport({
        scenario: 'distinct',
        instances: 1,
        concurrency: 8,
        repetitions: [repetition({ outbox: { ...repetition().outbox, lag: exact } })],
      }),
    );
    expect(same).toContain('| 1 | 2300 | 2300 | ≤ 100 | ≤ 250 | ≤ 500 |');

    const other = renderMarkdown(passingReport);
    expect(other).toContain(
      '| 1 | 2300 | 12998 | não comparável | não comparável | não comparável |',
    );
  });

  it('puts the distinct block with as many instances and clients beside the hot one', () => {
    const baseline = blockReport({
      scenario: 'distinct',
      instances: 3,
      concurrency: 64,
      repetitions: [repetition()],
    });
    const markdown = renderMarkdown(report([baseline, hotBlock], finalChecks));

    expect(markdown).toContain(
      'Linha de base, sem disputa por construção (bloco 1, `distinct` com 3 instâncias e 64 clientes): repetição 1: média 0,23 ms, p99 ≤ 10 ms.',
    );
    expect(renderMarkdown(passingReport)).toContain('Sem linha de base: nenhum bloco `distinct`');
    expect(markdown).toContain(
      'espera por trava medida na instância (inclui fila do laço de eventos)',
    );
  });

  it('repeats the warning of a busy generator in the summary', () => {
    const markdown = one(
      blockReport({
        scenario: 'distinct',
        instances: 1,
        concurrency: 8,
        repetitions: [repetition({ generatorCpuPercent: 82 })],
      }),
    );
    const summary = markdown.slice(markdown.indexOf('## 4. Resumo'), markdown.indexOf('## 5.'));

    expect(summary).toContain(
      '**Atenção:** o gerador passou de 70% de um núcleo em alguma repetição do bloco 1',
    );
  });

  it('details a check by the repetition that failed it', () => {
    const markdown = one(
      blockReport({
        scenario: 'distinct',
        instances: 1,
        concurrency: 8,
        repetitions: [
          repetition({ checks: [{ name: 'some check', passed: true, detail: 'first, fine' }] }),
          repetition({
            repetition: 2,
            checks: [{ name: 'some check', passed: false, detail: 'second, broken' }],
          }),
        ],
      }),
    );

    expect(markdown).toContain('| some check | ✓ | ✗ | second, broken |');
  });

  it('summarizes the completions of each second of the window', () => {
    const markdown = one(
      blockReport({
        scenario: 'distinct',
        instances: 1,
        concurrency: 32,
        repetitions: [repetition({ throughputSeries: [800, 830, 780, 790] })],
      }),
    );

    expect(markdown).toContain(
      '- Repetição 1 (4 segundos): primeiro segundo 800, último 790, mínimo 780, máximo 830.',
    );
    expect(renderMarkdown(passingReport)).toContain('- Repetição 1: série não medida.');
  });

  it('shows the CPU of the host and of each instance, and not measured when it was not read', () => {
    const markdown = one(
      blockReport({
        scenario: 'distinct',
        instances: 1,
        concurrency: 32,
        repetitions: [
          repetition({
            cpu: {
              host: { percentOfCore: 400, percentOfMachine: 12.5 },
              instances: [
                { name: 'load-instance-1', percentOfCore: 150, percentOfMachine: 4.6875 },
                {
                  name: 'load-instance-2',
                  percentOfCore: Number.NaN,
                  percentOfMachine: Number.NaN,
                },
              ],
            },
          }),
        ],
      }),
    );

    expect(markdown).toContain('| Repetição | Host | load-instance-1 | load-instance-2 |');
    expect(markdown).toContain('| 1 | 400,0 / 12,5 | 150,0 / 4,7 | não medido |');
  });

  it('says why the events queue is recreated and that the emulator still bounds a busy window', () => {
    const markdown = renderMarkdown(passingReport);

    expect(markdown).toContain('reconstrói o cache de deduplicação dos últimos 5 minutos');
    expect(markdown).toContain('2,6 ms numa fila nova, 28 ms depois de 20 mil enviadas e 110 ms');
    expect(markdown).toContain('recria a fila de eventos do grupo entre as repetições');
    expect(markdown).toContain(
      'mais de 5000 eventos na janela dizem "inclui o limite do emulador"',
    );
  });

  it('marks the lag of a window with more than 5000 events as bounded by the emulator', () => {
    const busy = repetition({ outbox: { ...repetition().outbox, lag: latency(5001, 250) } });
    const quiet = repetition({
      repetition: 2,
      outbox: { ...repetition().outbox, lag: latency(5000, 250) },
    });
    const markdown = one(
      blockReport({ scenario: 'distinct', instances: 3, concurrency: 64, repetitions: [busy] }),
    );
    const calm = one(
      blockReport({ scenario: 'distinct', instances: 3, concurrency: 64, repetitions: [quiet] }),
    );

    const summary = (text: string) =>
      text.split('\n').find((line) => line.startsWith('| 1 | distinct |'));
    expect(summary(markdown)).toContain('| 750 (inclui o limite do emulador) |');
    expect(markdown).toContain('| 1 | 5001 | 250,00 | 500,00 | 750,00 | 1000,00 | 1200 |');
    expect(markdown).toMatch(/\| 1 \| 5001 \|[^\n]*\| inclui o limite do emulador \|/);
    expect(summary(calm)).toContain('| 750 |');
    expect(calm).not.toMatch(/\| 2 \| 5000 \|[^\n]*inclui o limite do emulador/);
  });

  it('shows how long recreating the events queue took before each repetition', () => {
    const block = blockReport({
      scenario: 'distinct',
      instances: 3,
      concurrency: 64,
      repetitions: [
        repetition(),
        repetition({ repetition: 2, eventsQueueRecreateMs: 5.14 }),
        repetition({ repetition: 3, eventsQueueRecreateMs: Number.NaN }),
      ],
    });
    const markdown = one(block);
    const readBack = renderMarkdown(
      JSON.parse(JSON.stringify(report([block], finalChecks))) as LoadReport,
    );

    expect(markdown).toContain('Fila de eventos recriada antes (ms)');
    expect(markdown).toMatch(/\| 1 \| 12998 \|[^\n]*\| — \(primeira do grupo\) \|/);
    expect(markdown).toMatch(/\| 2 \| 12998 \|[^\n]*\| 5,1 \|/);
    expect(markdown).toMatch(
      /\| 3 \| 12998 \|[^\n]*\| não recriada \(havia evento sem publicar\) \|/,
    );
    expect(readBack).toBe(markdown);
  });
});

describe('renderMarkdown: a hot wallet beside cold ones', () => {
  const hotClients = (overrides: Partial<HotClientsReport> = {}): HotClientsReport => ({
    concurrency: 60,
    throughputPerSecond: 93.6,
    latency: latency(760, 640),
    byStatus: { '200': 758, '503': 2 },
    byCode: { TEMPORARILY_UNAVAILABLE: 2 },
    errorRate: 2 / 760,
    completedInWindow: 749,
    inFlightAtEnd: 60,
    ...overrides,
  });
  const baseline = blockReport({
    scenario: 'hot-cold',
    instances: 1,
    concurrency: 4,
    repetitions: [
      repetition({ throughputPerSecond: 250.2, latency: latency(2002, 15.5) }),
      repetition({ repetition: 2, throughputPerSecond: 245.1, latency: latency(1961, 16.2) }),
    ],
  });
  const contended = blockReport({
    scenario: 'hot-cold',
    instances: 1,
    concurrency: 64,
    repetitions: [
      repetition({
        throughputPerSecond: 8.9,
        latency: latency(72, 450.25),
        byStatus: { '200': 71, '503': 1 },
        byCode: { TEMPORARILY_UNAVAILABLE: 1 },
        errorRate: 1 / 72,
        transientFailures: { POOL_EXHAUSTED: 3 },
        hot: hotClients(),
      }),
      repetition({
        repetition: 2,
        throughputPerSecond: 9.1,
        latency: latency(74, 440.5),
        hot: hotClients({ throughputPerSecond: 95.4, latency: latency(770, 630) }),
      }),
    ],
  });
  const markdown = renderMarkdown(report([baseline, contended], finalChecks));
  const rowOf = (start: string): string[] => {
    const row = markdown.split('\n').find((line) => line.startsWith(start));
    expect(row).toBeDefined();
    return (row as string).split(' | ');
  };

  it("gives the hot wallet's clients their own median and range in the block", () => {
    expect(contended.hot?.throughput).toEqual({ median: 94.5, min: 93.6, max: 95.4 });
    expect(contended.hot?.p50).toEqual({ median: 635, min: 630, max: 640 });
    expect(contended.throughput).toEqual({ median: 9, min: 8.9, max: 9.1 });
    expect(baseline.hot).toBeUndefined();
  });

  it('writes the cold and the hot clients of a contended block as two summary rows', () => {
    expect(rowOf('| 1 | hot-cold | 1 | 4 |')[5]).toBe('248 (245–250)');
    const cold = rowOf('| 2 | hot-cold: frias | 1 | 4 |');
    expect(cold[6]).toBe('445,38 (440,50–450,25)');
    expect(cold[10]).toBe('1');
    const hot = rowOf('| 2 | hot-cold: quente | 1 | 60 |');
    expect(hot[5]).toBe('95 (94–95)');
    expect(hot[6]).toBe('635,00 (630,00–640,00)');
    expect(hot[10]).toBe('4');
    expect(hot.slice(11)).toEqual(['—', '—', '—', '—', '— |']);
  });

  it('puts the cold wallets beside their baseline and the hot wallet in the block', () => {
    const cells = (label: string): string[] => rowOf(`| ${label} |`).slice(1);
    expect(cells('frias, sem a carteira quente (linha de base)').slice(0, 4)).toEqual([
      '1',
      '4',
      '248 (245–250)',
      '15,85 (15,50–16,20)',
    ]);
    expect(cells('frias, com a carteira quente').slice(0, 4)).toEqual([
      '2',
      '4',
      '9 (9–9)',
      '445,38 (440,50–450,25)',
    ]);
    expect(cells('carteira quente')).toEqual([
      '2',
      '60',
      '95 (94–95)',
      '635,00 (630,00–640,00)',
      '1270,00 (1260,00–1280,00)',
      '1905,00 (1890,00–1920,00)',
      '0,26 (0,26–0,26)',
      '4 |',
    ]);
    expect(markdown).toContain('#### Clientes da carteira quente (60)');
    expect(markdown).toContain(
      '| 1 | 94 | 640,00 | 1280,00 | 1920,00 | 2560,00 | 760 | 749 | 60 |',
    );
    expect(markdown).toContain('200 × 758; 503 × 2 | TEMPORARILY_UNAVAILABLE × 2 |');
  });

  it('says where the numbers of the whole block are and what a cold 503 can come from', () => {
    expect(markdown).toContain('**Hot-cold:** os primeiros 4 clientes de um bloco');
    expect(markdown).toContain('ficam na linha "frias"');
    expect(markdown).toContain('um 503 de uma fria não vem de espera pela trava dela');
    expect(markdown).toContain('POOL_EXHAUSTED × 3');
  });

  it('says so when the run has no baseline for the cold wallets', () => {
    const alone = renderMarkdown(report([contended], finalChecks));
    expect(alone).toContain('Sem linha de base: nenhum bloco `hot-cold` sem carteira quente');
    expect(alone).not.toContain('frias, sem a carteira quente');
  });

  it('writes the same text for a report read back from report.json', () => {
    const blocks = [baseline, contended];
    const readBack = renderMarkdown(
      JSON.parse(JSON.stringify(report(blocks, finalChecks))) as LoadReport,
    );
    expect(readBack).toBe(markdown);
  });
});
