import { describe, expect, it } from 'bun:test';
import { DEFAULT_OPTIONS } from './args.ts';
import type { EnvironmentRecord } from './environment.ts';
import type { HistogramDelta } from './metrics.ts';
import {
  type BlockReport,
  blockReport,
  type CheckResult,
  type LoadReport,
  type RepetitionReport,
  runPassed,
} from './report.ts';
import { renderMarkdown } from './report-markdown.ts';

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
    expect(markdown).toContain('| 2 | hot | 3 | 64 | 1 | 128 (128–128) |');
    expect(markdown).toContain('| 3 | queue | 3 | — | 1 | 910 (910–910) |');
    expect(markdown).toContain('| 0,30 (0,30–0,30) |');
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
