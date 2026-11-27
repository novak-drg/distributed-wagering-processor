import type { ScenarioName } from './args.ts';
import type { EnvironmentRecord } from './environment.ts';
import { bucketQuantile, type HistogramDelta } from './metrics.ts';
import type {
  BlockReport,
  CheckResult,
  LoadReport,
  OutboxGaugeSample,
  RepetitionReport,
} from './report.ts';
import { type LatencySummary, NO_SPREAD, type Spread, spread } from './stats.ts';

// The Markdown rendering of a report, written in Portuguese for whoever reads the results. Only
// aggregates reach it: counts, durations, rates and the ids of wallets a failed check names. A value
// that was never measured is written as "não medido", never as zero. The same text comes out of the
// in-memory report and of report.json read back: NaN and Infinity become null there, and both
// read as "not a number" here.

const NOT_MEASURED = 'não medido';
const NO_SAMPLE = 'sem amostra';
const PASS = '✓';
const FAIL = '✗';

/** The share of one core above which the generator itself may have limited the load. */
const GENERATOR_CPU_WARNING_PERCENT = 70;

/** Most gauge readings written per repetition; more are thinned evenly, the last one kept. */
const MAX_GAUGE_ROWS = 10;

/** Lock wait thresholds of the conflict table, in seconds; each is a bucket bound of the histogram. */
const LOCK_WAIT_THRESHOLDS_SECONDS = [0.005, 0.05, 0.5, 2.5] as const;

const SCENARIO_LABELS: Readonly<Record<ScenarioName, string>> = {
  distinct: 'carteiras distintas (distinct)',
  hot: 'carteira quente (hot)',
  mixed: 'mistura com replays, conflitos e reversão (mixed)',
  queue: 'entrada pela fila (queue)',
};

// ---------------------------------------------------------------------------------------------
// Formatting

const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/** Decimal comma, no thousands separator. */
function decimal(value: number, digits: number): string {
  return value.toFixed(digits).replace('.', ',');
}

function fixed(value: unknown, digits: number, missing = NOT_MEASURED): string {
  return isNumber(value) ? decimal(value, digits) : missing;
}

function percent(fraction: unknown, missing = NOT_MEASURED): string {
  return isNumber(fraction) ? `${decimal(fraction * 100, 2)} %` : missing;
}

function seconds(ms: unknown, digits = 1): string {
  return isNumber(ms) ? decimal(ms / 1000, digits) : NOT_MEASURED;
}

/** "median (min–max)" of a statistic across repetitions. */
function spreadCell(value: Spread | undefined, digits: number, missing: string): string {
  if (!value || !isNumber(value.median)) {
    return missing;
  }
  return `${decimal(value.median, digits)} (${fixed(value.min, digits)}–${fixed(value.max, digits)})`;
}

/** The spread of the numbers that exist among `values`; no spread when there is none. */
function spreadOfNumbers(values: readonly unknown[]): Spread {
  const present = values.filter(isNumber);
  return present.length === 0 ? NO_SPREAD : spread(present);
}

function latencyCell(
  summary: LatencySummary | undefined,
  key: 'p50' | 'p95' | 'p99' | 'max',
): string {
  if (!summary || !isNumber(summary.count)) {
    return NOT_MEASURED;
  }
  const value = summary[key];
  return summary.count === 0 || !isNumber(value) ? NO_SAMPLE : decimal(value, 2);
}

const escapeCell = (text: string): string =>
  text.replaceAll('|', '\\|').replaceAll(/\s*\n\s*/g, ' ');

function table(headers: readonly string[], rows: readonly (readonly string[])[]): string[] {
  const line = (cells: readonly string[]): string => `| ${cells.map(escapeCell).join(' | ')} |`;
  return [line(headers), line(headers.map(() => '---')), ...rows.map(line), ''];
}

const plural = (count: number, one: string, many: string): string =>
  `${count} ${count === 1 ? one : many}`;

const checkMark = (passed: boolean): string => (passed ? PASS : FAIL);

function countsText(counts: Readonly<Record<string, number>> | undefined, empty: string): string {
  const entries = Object.entries(counts ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return entries.length === 0
    ? empty
    : entries.map(([key, count]) => `${key} × ${count}`).join('; ');
}

// ---------------------------------------------------------------------------------------------
// Histograms of the instances' /metrics: bucket counts, so every quantile is an upper estimate

interface Buckets {
  readonly delta: HistogramDelta;
  /** Last finite upper bound, in seconds. */
  readonly lastFiniteBound: number;
}

/** The histogram when it was read; undefined when its numbers are missing (null after JSON). */
function readBuckets(histogram: HistogramDelta | undefined): Buckets | undefined {
  if (
    !histogram ||
    !isNumber(histogram.count) ||
    !isNumber(histogram.sum) ||
    histogram.bounds.length === 0 ||
    histogram.bounds.length !== histogram.cumulative.length
  ) {
    return undefined;
  }
  const bounds = histogram.bounds.map((bound) =>
    isNumber(bound) ? bound : Number.POSITIVE_INFINITY,
  );
  const finite = bounds.filter(isNumber);
  return {
    delta: { ...histogram, bounds },
    lastFiniteBound: finite.length === 0 ? 0 : (finite[finite.length - 1] as number),
  };
}

/** "≤ 250" in milliseconds, or "> 10000" when the quantile falls above the last finite bound. */
function quantileCell(buckets: Buckets | undefined, q: number): string {
  if (!buckets) {
    return NOT_MEASURED;
  }
  if (buckets.delta.count === 0) {
    return NO_SAMPLE;
  }
  const bound = bucketQuantile(buckets.delta, q);
  if (bound === undefined) {
    return NO_SAMPLE;
  }
  return Number.isFinite(bound)
    ? `≤ ${decimal(bound * 1000, 0)}`
    : `> ${decimal(buckets.lastFiniteBound * 1000, 0)}`;
}

/** The share of observations above a bucket bound; exact for the bounds the histogram has. */
function shareAbove(buckets: Buckets | undefined, thresholdSeconds: number): string {
  if (!buckets) {
    return NOT_MEASURED;
  }
  const { bounds, cumulative, count } = buckets.delta;
  if (count === 0) {
    return NO_SAMPLE;
  }
  const index = bounds.findIndex((bound) => Math.abs(bound - thresholdSeconds) < 1e-9);
  const atBound = cumulative[index];
  return index < 0 || !isNumber(atBound) ? NOT_MEASURED : percent((count - atBound) / count);
}

function meanMs(buckets: Buckets | undefined): string {
  if (!buckets) {
    return NOT_MEASURED;
  }
  const { sum, count } = buckets.delta;
  return count === 0 ? NO_SAMPLE : decimal((sum / count) * 1000, 2);
}

/** Whether a repetition read the instances' /metrics: the lock wait histogram is there. */
const metricsRead = (rep: RepetitionReport): boolean => readBuckets(rep.lockWait) !== undefined;

// ---------------------------------------------------------------------------------------------
// Header and environment

const GIB = 1024 ** 3;

function describeDocker(environment: EnvironmentRecord): string {
  const { docker } = environment;
  if (!docker) {
    return 'indisponível';
  }
  return `${docker.serverVersion}, ${docker.operatingSystem}, ${docker.cpus} CPUs, ${decimal(docker.memoryBytes / GIB, 1)} GiB`;
}

function failedChecks(report: LoadReport): number {
  const inBlocks = report.blocks.flatMap((block) => block.repetitions.flatMap((rep) => rep.checks));
  return [...inBlocks, ...report.finalChecks].filter((check) => !check.passed).length;
}

function header(report: LoadReport): string[] {
  const started = Date.parse(report.startedAt);
  const finished = Date.parse(report.finishedAt);
  const duration =
    Number.isFinite(started) && Number.isFinite(finished)
      ? ` (duração: ${decimal((finished - started) / 1000, 0)} s)`
      : '';
  const { commit, uncommittedChanges } = report.environment.code;
  const code =
    commit === null
      ? 'fora de um repositório git'
      : `commit \`${commit.slice(0, 7)}\`${uncommittedChanges === true ? ', com mudanças não commitadas' : uncommittedChanges === false ? ', árvore limpa' : ''}`;
  const incomplete = report.blocks.filter((block) => block.failure !== undefined).length;
  const result = report.passed
    ? `${PASS} aprovado`
    : `${FAIL} reprovado (${plural(failedChecks(report), 'conferência falhou', 'conferências falharam')}; ${plural(incomplete, 'bloco não terminou', 'blocos não terminaram')})`;
  return [
    '# Relatório do teste de carga',
    '',
    `- **Execução:** \`${report.runId}\``,
    `- **Início:** ${report.startedAt}`,
    `- **Fim:** ${report.finishedAt}${duration}`,
    `- **Código:** ${code}`,
    `- **Resultado:** ${result}`,
    '',
    'O resultado depende só da corretude (seção 6). Não há meta de vazão: um número baixo não reprova a execução.',
    '',
  ];
}

function environmentSection(environment: EnvironmentRecord): string[] {
  const { cpu, os, bun, postgres, configuration: config } = environment;
  const versions = Object.entries(environment.versions)
    .map(([name, version]) => `${name} ${version}`)
    .join(', ');
  const rows: (readonly [string, string])[] = [
    ['Sistema', `${os.platform} ${os.release} (${os.arch})`],
    ['CPU', `${cpu.model}, ${cpu.logicalCores} núcleos lógicos`],
    ['Memória', `${decimal(environment.memoryBytes / GIB, 1)} GiB`],
    ['Bun', `${bun.version} (${bun.revision.slice(0, 9)})`],
    ['Docker', describeDocker(environment)],
    [
      'Containers rodando na máquina',
      environment.runningContainers === null
        ? 'indisponível'
        : String(environment.runningContainers),
    ],
    ['PostgreSQL', `${postgres.version.split(',')[0]}; max_connections ${postgres.maxConnections}`],
    ['MiniStack', environment.ministackVersion ?? 'indisponível'],
    ['Bibliotecas', versions === '' ? 'indisponível' : versions],
    [
      'Ida e volta ao banco',
      `${fixed(environment.databaseRoundTripMs, 2)} ms (mediana de \`SELECT 1\` a partir do gerador)`,
    ],
    [
      'Pool de conexões por instância',
      `${config.poolMaxConnections} conexões; espera máxima por conexão ${config.poolAcquireTimeoutMs} ms`,
    ],
    [
      'Transação',
      `lock_timeout ${config.transactionRunner.lockTimeoutMs} ms; statement_timeout ${config.transactionRunner.statementTimeoutMs} ms; idle_in_transaction_session_timeout ${config.transactionRunner.idleInTransactionTimeoutMs} ms`,
    ],
    [
      'Publisher da outbox',
      `lote de ${config.outboxPublisher.batchSize} eventos; pausa ociosa de ${config.outboxPublisher.idleDelayMs} ms`,
    ],
    [
      'Consumidor da fila',
      `${config.consumer.maxMessages} mensagens por recebimento; espera longa de ${config.consumer.waitTimeSeconds} s`,
    ],
    ['Nível de log das instâncias', config.instanceLogLevel],
    ['Tentativas de entrega antes da DLQ', String(config.sqsMaxReceiveCount)],
  ];
  return [
    '## 2. Ambiente',
    '',
    ...table(
      ['Item', 'Valor'],
      rows.map(([item, value]) => [item, value]),
    ),
    'Gerador de carga, instâncias da aplicação, PostgreSQL e MiniStack rodam na mesma máquina e disputam a mesma CPU. As instâncias são processos no host, não containers. O MiniStack emula o SQS: o que ele sustenta não diz nada sobre a AWS.',
    '',
  ];
}

// ---------------------------------------------------------------------------------------------
// Methodology

function methodology(report: LoadReport): string[] {
  const { options } = report;
  const hasHttp = options.scenarios.some((scenario) => scenario !== 'queue');
  const hasQueue = options.scenarios.includes('queue');
  const clients =
    options.concurrency === undefined
      ? 'o do plano de cada bloco'
      : `${options.concurrency} (o mesmo em todos os blocos HTTP)`;
  const lines = [
    '## 3. Metodologia',
    '',
    '**Parâmetros desta execução**',
    '',
    `- Cenários: ${options.scenarios.join(', ')}.`,
    `- Grupos de instâncias: ${options.instanceGroups.join(', ')}.`,
    ...(hasHttp
      ? [
          `- Clientes por bloco HTTP: ${clients}.`,
          `- Aquecimento: ${options.warmupSeconds} s, sem medição. Janela medida: ${options.durationSeconds} s.`,
        ]
      : []),
    `- Repetições por bloco: ${options.repetitions}, cada uma com carteiras novas.`,
    ...(hasQueue ? [`- Mensagens por repetição da fila: ${options.messages}.`] : []),
    ...(options.scenarios.includes('mixed')
      ? [`- Semente do cenário misto: ${options.seed}.`]
      : []),
    `- Nível de log das instâncias: ${options.logLevel}.`,
    '',
    '**Como cada número é medido**',
    '',
  ];
  if (hasHttp) {
    lines.push(
      '- **Modelo de carga: laço fechado.** Cada cliente manda um pedido, espera a resposta e manda o próximo, sem pausa. Sob saturação, a latência medida soma o tempo de serviço e a fila dos outros clientes. Um laço fechado não mede o que um sistema aberto, com chegadas independentes das respostas, sofreria acima da capacidade (*coordinated omission*): as latências sob saturação são, por isso, otimistas em relação a esse cenário. O bloco de 1 cliente, quando o plano o inclui, mostra a latência sem fila.',
      '- **Janela:** só os pedidos que começaram e terminaram dentro da janela medida entram nas amostras. Os que ainda estavam em voo no fim são contados à parte, sem serem descartados em silêncio, e resolvidos nas conferências de corretude.',
      '- **Latência:** `performance.now()` do cliente, antes do `fetch` e depois de ler o corpo inteiro da resposta. Os percentis p50, p95 e p99 são exatos sobre todas as amostras de cada repetição, pelo método do posto mais próximo (a amostra de posto `ceil(q × n)`), sem histograma nem amostragem.',
      '- **Entre repetições:** as tabelas-resumo mostram a mediana das repetições e, entre parênteses, o mínimo e o máximo. Amostras de repetições diferentes nunca são misturadas.',
      '- **Vazão:** pedidos concluídos dentro da janela ÷ duração da janela, por repetição. **Transações SQL por segundo:** diferença de `xact_commit` de `pg_stat_database` do banco da execução; o PostgreSQL publica os contadores de um processo ocupado cerca de uma vez por segundo, então o valor é aproximado.',
      '- **Taxa de erro:** pedidos com status fora dos esperados do cenário ÷ pedidos da janela. Os 503 (falha transitória, que o provedor deve reenviar) aparecem separados.',
    );
  }
  lines.push(
    '- **Conflitos de concorrência:** com trava pessimista, o conflito normal é espera, não erro. O relatório mostra três formas: conflito que virou falha (`transient_failures_total` por motivo, somado entre as instâncias, e os 503 do cliente); conflito que virou espera (`wallet_lock_wait_seconds`: contagem, média, fração acima de 5 ms, 50 ms, 500 ms e 2,5 s e quantis); e deadlocks no banco (`pg_stat_database.deadlocks`, aproximado por repetição e exato na conferência final). A espera por uma conexão do pool não aparece em nenhuma métrica: a latência do cliente a soma à espera pela trava.',
    '- **Outbox lag:** exato, pelo banco: `published_at − occurred_at` de cada evento ocorrido na janela, lido depois de o sistema ficar quieto (os dois instantes são gravados pelas instâncias, no mesmo relógio). O esvaziamento é o tempo do fim da janela até não restar evento sem publicar. Os gauges `outbox_pending_messages` e `outbox_oldest_pending_age_seconds` são lidos do `/metrics` de uma instância a cada segundo durante a janela (são globais: não se somam entre instâncias).',
    '- **Quantis de histograma são aproximados:** o histograma só guarda contagens por faixa (bucket); o quantil é o menor limite de faixa sob o qual cai a fração pedida, ou seja, um limite superior (`≤`). Vale para a espera de trava, o lag de publicação e o tempo de tratamento por mensagem.',
  );
  if (hasQueue) {
    lines.push(
      '- **Fila:** a vazão é mensagens aplicadas ÷ (último processamento na inbox − primeiro envio). O tempo até aplicar é `processed_at` da inbox menos o instante de envio do lote da mensagem; como a fila é despejada de uma vez, é sobretudo tempo em fila e não latência de tratamento. O envio e a medição têm o teto do MiniStack, não o da aplicação.',
    );
  }
  lines.push(
    '- **Corretude:** depois de cada repetição o gerador espera o sistema ficar quieto e confere o banco (seção 6). Qualquer conferência que falhe reprova a execução, mas a execução continua até o fim.',
    '',
  );
  return lines;
}

// ---------------------------------------------------------------------------------------------
// Summary table

function blockTitle(block: BlockReport, index: number): string {
  const instances = block.instances === 1 ? '1 instância' : `${block.instances} instâncias`;
  const clients =
    block.concurrency === undefined
      ? ''
      : `, ${block.concurrency} ${block.concurrency === 1 ? 'cliente' : 'clientes'}`;
  return `Bloco ${index + 1}: ${SCENARIO_LABELS[block.scenario]}, ${instances}${clients}`;
}

const blockOk = (block: BlockReport): boolean =>
  block.failure === undefined &&
  block.repetitions.every((rep) => rep.checks.every((check) => check.passed));

/** The metric's total across the repetitions; not measured when any repetition did not read it. */
function totalOf(block: BlockReport, amountOf: (rep: RepetitionReport) => number): string {
  if (block.repetitions.length === 0 || !block.repetitions.every(metricsRead)) {
    return NOT_MEASURED;
  }
  return String(block.repetitions.reduce((sum, rep) => sum + amountOf(rep), 0));
}

function summarySection(report: LoadReport): string[] {
  const rows = report.blocks.map((block, index) => {
    const empty = block.repetitions.length === 0 ? NOT_MEASURED : NO_SAMPLE;
    const total503 = block.repetitions.reduce((sum, rep) => sum + (rep.byStatus['503'] ?? 0), 0);
    return [
      String(index + 1),
      block.scenario,
      String(block.instances),
      block.concurrency === undefined ? '—' : String(block.concurrency),
      block.failure === undefined
        ? String(block.repetitions.length)
        : `${block.repetitions.length} (bloco incompleto)`,
      spreadCell(block.throughput, 0, empty),
      spreadCell(block.p50, 2, empty),
      spreadCell(block.p95, 2, empty),
      spreadCell(block.p99, 2, empty),
      spreadCell(scaled(block.errorRate, 100), 2, empty),
      block.repetitions.length === 0 ? NOT_MEASURED : String(total503),
      totalOf(block, (rep) => rep.transientFailures.LOCK_TIMEOUT ?? 0),
      block.repetitions.length === 0
        ? NOT_MEASURED
        : String(
            block.repetitions.reduce(
              (sum, rep) => sum + (isNumber(rep.deadlocks) ? rep.deadlocks : 0),
              0,
            ),
          ),
      spreadCell(block.outboxLagP99, 0, empty),
      spreadCell(spreadOfNumbers(block.repetitions.map((rep) => rep.outbox.drainMs)), 0, empty),
      block.failure !== undefined ? `${FAIL} falha` : checkMark(blockOk(block)),
    ];
  });
  return [
    '## 4. Resumo',
    '',
    'Mediana das repetições e, entre parênteses, o mínimo e o máximo.',
    '',
    ...table(
      [
        'Bloco',
        'Cenário',
        'Instâncias',
        'Clientes',
        'Repetições',
        'Vazão (req/s; msg/s na fila)',
        'p50 (ms)',
        'p95 (ms)',
        'p99 (ms)',
        'Taxa de erro (%)',
        '503 (total)',
        'LOCK_TIMEOUT (total)',
        'Deadlocks (total, aprox.)',
        'Outbox lag p99 (ms)',
        'Esvaziamento da outbox (ms)',
        'Corretude',
      ],
      rows,
    ),
    'Na fila, a vazão é de mensagens por segundo e não há latência de pedido: o tempo até aplicar fica na seção do bloco. As latências de blocos saturados incluem a fila dos clientes (laço fechado, seção 3).',
    '',
  ];
}

/** The spread times `factor`; a missing number (null after JSON) stays missing instead of becoming 0. */
function scaled(value: Spread, factor: number): Spread {
  const times = (number: unknown): number => (isNumber(number) ? number * factor : Number.NaN);
  return { median: times(value.median), min: times(value.min), max: times(value.max) };
}

// ---------------------------------------------------------------------------------------------
// One section per block

function repetitionsTable(block: BlockReport): string[] {
  const isQueue = block.scenario === 'queue';
  const unit = isQueue ? 'msg/s' : 'req/s';
  const rows = block.repetitions.map((rep) => [
    String(rep.repetition),
    seconds(rep.windowMs),
    fixed(rep.throughputPerSecond, 0),
    ...(isQueue
      ? []
      : [
          latencyCell(rep.latency, 'p50'),
          latencyCell(rep.latency, 'p95'),
          latencyCell(rep.latency, 'p99'),
          latencyCell(rep.latency, 'max'),
          isNumber(rep.latency?.count) ? String(rep.latency.count) : NOT_MEASURED,
          fixed(rep.inFlightAtEnd, 0),
        ]),
    percent(rep.errorRate),
    fixed(rep.generatorCpuPercent, 1),
    fixed(rep.sqlCommitsPerSecond, 0),
  ]);
  return [
    ...table(
      [
        'Repetição',
        isQueue ? 'Duração (s)' : 'Janela (s)',
        `Vazão (${unit})`,
        ...(isQueue
          ? []
          : ['p50 (ms)', 'p95 (ms)', 'p99 (ms)', 'Máximo (ms)', 'Amostras', 'Em voo no fim']),
        'Taxa de erro',
        'CPU do gerador (% de um núcleo)',
        'Transações SQL/s (aprox.)',
      ],
      rows,
    ),
    ...(block.repetitions.some((rep) => rep.generatorCpuPercent > GENERATOR_CPU_WARNING_PERCENT)
      ? [
          `Atenção: o gerador passou de ${GENERATOR_CPU_WARNING_PERCENT}% de um núcleo em alguma repetição; ele pode ter limitado a vazão deste bloco.`,
          '',
        ]
      : []),
  ];
}

function errorsTable(block: BlockReport): string[] {
  return table(
    ['Repetição', 'Respostas por status HTTP', 'Erros por código'],
    block.repetitions.map((rep) => [
      String(rep.repetition),
      countsText(rep.byStatus, 'nenhuma resposta'),
      countsText(rep.byCode, 'nenhum'),
    ]),
  );
}

function transientText(rep: RepetitionReport): string {
  return metricsRead(rep) ? countsText(rep.transientFailures, 'nenhuma') : NOT_MEASURED;
}

function conflictsTables(block: BlockReport): string[] {
  const failures = table(
    [
      'Repetição',
      '503 vistos pelo cliente',
      'Falhas transitórias por motivo (servidor)',
      'Deadlocks no banco (aprox.)',
    ],
    block.repetitions.map((rep) => [
      String(rep.repetition),
      String(rep.byStatus['503'] ?? 0),
      transientText(rep),
      fixed(rep.deadlocks, 0),
    ]),
  );
  const waits = table(
    [
      'Repetição',
      'Esperas de trava',
      'Média (ms)',
      ...LOCK_WAIT_THRESHOLDS_SECONDS.map((limit) => `Acima de ${decimal(limit * 1000, 0)} ms`),
      'p50 (ms, aprox.)',
      'p95 (ms, aprox.)',
      'p99 (ms, aprox.)',
    ],
    block.repetitions.map((rep) => {
      const buckets = readBuckets(rep.lockWait);
      return [
        String(rep.repetition),
        buckets ? String(buckets.delta.count) : NOT_MEASURED,
        meanMs(buckets),
        ...LOCK_WAIT_THRESHOLDS_SECONDS.map((limit) => shareAbove(buckets, limit)),
        quantileCell(buckets, 0.5),
        quantileCell(buckets, 0.95),
        quantileCell(buckets, 0.99),
      ];
    }),
  );
  return [
    '#### Conflitos de concorrência',
    '',
    'Conflito que virou falha:',
    '',
    ...failures,
    'Conflito que virou espera (`wallet_lock_wait_seconds`; quantis pelas faixas do histograma, limites superiores):',
    '',
    ...waits,
    ...(block.scenario === 'hot'
      ? [
          'Neste bloco todos os clientes disputam uma carteira. Parte da espera de um pedido é pela conexão do pool, que nenhuma métrica separa: a latência do cliente soma as duas esperas, e `wallet_lock_wait_seconds` enxerga só a da trava.',
          '',
        ]
      : []),
  ];
}

/** At most MAX_GAUGE_ROWS readings, evenly spaced, the last one always kept. */
function thin(series: readonly OutboxGaugeSample[]): readonly OutboxGaugeSample[] {
  if (series.length <= MAX_GAUGE_ROWS) {
    return series;
  }
  const step = (series.length - 1) / (MAX_GAUGE_ROWS - 1);
  return Array.from(
    { length: MAX_GAUGE_ROWS },
    (_, index) => series[Math.round(index * step)] as OutboxGaugeSample,
  );
}

function gaugeSeriesLines(block: BlockReport): string[] {
  return block.repetitions.map((rep) => {
    const series = rep.outbox.gaugeSeries;
    if (series === undefined || series.length === 0) {
      return `- Repetição ${rep.repetition}: série dos gauges não medida.`;
    }
    const shown = thin(series)
      .map(
        (sample) =>
          `${seconds(sample.atMs, 0)} s → ${fixed(sample.pending, 0)} pendentes, mais antigo ${fixed(sample.oldestAgeSeconds, 1)} s`,
      )
      .join('; ');
    const thinned = series.length > MAX_GAUGE_ROWS ? `, ${MAX_GAUGE_ROWS} mostradas` : '';
    return `- Repetição ${rep.repetition} (${series.length} leituras${thinned}): ${shown}.`;
  });
}

function outboxTables(block: BlockReport): string[] {
  const exact = table(
    [
      'Repetição',
      'Eventos na janela',
      'p50 (ms)',
      'p95 (ms)',
      'p99 (ms)',
      'Máximo (ms)',
      'Esvaziamento (ms)',
    ],
    block.repetitions.map((rep) => [
      String(rep.repetition),
      isNumber(rep.outbox.lag?.count) ? String(rep.outbox.lag.count) : NOT_MEASURED,
      latencyCell(rep.outbox.lag, 'p50'),
      latencyCell(rep.outbox.lag, 'p95'),
      latencyCell(rep.outbox.lag, 'p99'),
      latencyCell(rep.outbox.lag, 'max'),
      fixed(rep.outbox.drainMs, 0),
    ]),
  );
  const gauges = table(
    [
      'Repetição',
      'Pendentes, máximo na janela',
      'Evento pendente mais antigo, máximo (s)',
      'Lag de publicação p50 (ms, aprox.)',
      'p95 (ms, aprox.)',
      'p99 (ms, aprox.)',
    ],
    block.repetitions.map((rep) => {
      const buckets = readBuckets(rep.outbox.publishLag);
      return [
        String(rep.repetition),
        fixed(rep.outbox.pendingMax, 0),
        fixed(rep.outbox.oldestAgeMaxSeconds, 1),
        quantileCell(buckets, 0.5),
        quantileCell(buckets, 0.95),
        quantileCell(buckets, 0.99),
      ];
    }),
  );
  return [
    '#### Outbox',
    '',
    'Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto):',
    '',
    ...exact,
    'Gauges lidos durante a janela e histograma `outbox_publish_lag_seconds` (aproximado, pelas faixas):',
    '',
    ...gauges,
    'Série dos gauges (um ponto por segundo de janela):',
    '',
    ...gaugeSeriesLines(block),
    '',
  ];
}

function queueTables(block: BlockReport): string[] {
  const queued = block.repetitions.filter((rep) => rep.queue !== undefined);
  if (queued.length === 0) {
    return [];
  }
  const counters = table(
    [
      'Repetição',
      'Mensagens enviadas',
      'Duplicatas enviadas',
      'Entregas duplicadas vistas (`duplicate_deliveries_total`)',
      'Mensagens na DLQ',
      'Retries',
      'Envio (ms)',
      'Esvaziamento (ms)',
    ],
    queued.map((rep) => {
      const queue = rep.queue as NonNullable<RepetitionReport['queue']>;
      return [
        String(rep.repetition),
        fixed(queue.sent, 0),
        fixed(queue.duplicatesSent, 0),
        fixed(queue.duplicateDeliveries, 0),
        fixed(queue.deadLettered, 0),
        fixed(queue.retries, 0),
        fixed(queue.sendMs, 0),
        fixed(queue.drainMs, 0),
      ];
    }),
  );
  const timing = table(
    [
      'Repetição',
      'Mensagens com tempo',
      'Tempo até aplicar p50 (ms)',
      'p95 (ms)',
      'p99 (ms)',
      'Máximo (ms)',
      'Tratamento por mensagem, média (ms)',
      'p50 (ms, aprox.)',
      'p95 (ms, aprox.)',
      'p99 (ms, aprox.)',
    ],
    queued.map((rep) => {
      const queue = rep.queue as NonNullable<RepetitionReport['queue']>;
      const handling = readBuckets(queue.handling);
      return [
        String(rep.repetition),
        isNumber(queue.timeToApply?.count) ? String(queue.timeToApply.count) : NOT_MEASURED,
        latencyCell(queue.timeToApply, 'p50'),
        latencyCell(queue.timeToApply, 'p95'),
        latencyCell(queue.timeToApply, 'p99'),
        latencyCell(queue.timeToApply, 'max'),
        meanMs(handling),
        quantileCell(handling, 0.5),
        quantileCell(handling, 0.95),
        quantileCell(handling, 0.99),
      ];
    }),
  );
  return [
    '#### Fila',
    '',
    ...counters,
    'O tempo até aplicar (relógio do host: instante de `processed_at` da inbox menos o envio do lote) é sobretudo tempo em fila, porque a fila é despejada de uma vez. O tratamento por mensagem vem do histograma `queue_message_handling_seconds` e é aproximado pelas faixas.',
    '',
    ...timing,
  ];
}

function blockSection(block: BlockReport, index: number): string[] {
  const lines = [`### ${blockTitle(block, index)}`, ''];
  if (block.failure !== undefined) {
    lines.push(
      `**${FAIL} FALHA: o bloco não terminou.** ${block.failure}`,
      '',
      block.repetitions.length === 0
        ? 'Nenhuma repetição foi concluída; nada deste bloco foi medido.'
        : `Só ${block.repetitions.length} repetição(ões) foi(ram) concluída(s); os números abaixo são só delas.`,
      '',
    );
  }
  if (block.repetitions.length === 0) {
    return lines;
  }
  const isQueue = block.scenario === 'queue';
  lines.push('#### Repetições', '', ...repetitionsTable(block));
  if (!isQueue) {
    lines.push('#### Erros por status e código', '', ...errorsTable(block));
  }
  lines.push(...conflictsTables(block), ...outboxTables(block), ...queueTables(block));
  return lines;
}

// ---------------------------------------------------------------------------------------------
// Correctness

/** Check names in the order they first appear across the repetitions. */
function checkNames(block: BlockReport): string[] {
  const names = new Set<string>();
  for (const rep of block.repetitions) {
    for (const check of rep.checks) {
      names.add(check.name);
    }
  }
  return [...names];
}

function checkMatrix(block: BlockReport): string[] {
  const rows = checkNames(block).map((name) => {
    const found = block.repetitions.map((rep) => rep.checks.find((check) => check.name === name));
    const detail = found.find(
      (check) => check?.detail !== undefined && check.detail !== '',
    )?.detail;
    return [
      name,
      ...found.map((check) => (check === undefined ? '—' : checkMark(check.passed))),
      detail ?? '',
    ];
  });
  return table(
    [
      'Conferência',
      ...block.repetitions.map((rep) => `Rep. ${rep.repetition}`),
      'Detalhe (primeira repetição com detalhe)',
    ],
    rows,
  );
}

function failureLines(report: LoadReport): string[] {
  const lines: string[] = [];
  report.blocks.forEach((block, index) => {
    if (block.failure !== undefined) {
      lines.push(`- ${FAIL} Bloco ${index + 1} não terminou: ${block.failure}`);
    }
    for (const rep of block.repetitions) {
      for (const check of rep.checks.filter((candidate) => !candidate.passed)) {
        lines.push(
          `- ${FAIL} Bloco ${index + 1}, repetição ${rep.repetition}, ${check.name}: ${check.detail ?? 'sem detalhe'}`,
        );
      }
    }
  });
  for (const check of report.finalChecks.filter((candidate) => !candidate.passed)) {
    lines.push(`- ${FAIL} Conferência final, ${check.name}: ${check.detail ?? 'sem detalhe'}`);
  }
  return lines;
}

function finalChecksTable(checks: readonly CheckResult[]): string[] {
  if (checks.length === 0) {
    return ['Nenhuma conferência final registrada.', ''];
  }
  return table(
    ['Conferência', 'Resultado', 'Detalhe'],
    checks.map((check) => [check.name, checkMark(check.passed), check.detail ?? '']),
  );
}

function correctnessSection(report: LoadReport): string[] {
  const failures = failureLines(report);
  const lines = [
    '## 6. Corretude',
    '',
    `${PASS} a conferência passou; ${FAIL} falhou; — não rodou nessa repetição (o bloco não chegou lá). O detalhe traz só contagens e ids de carteira, nunca valores.`,
    '',
    failures.length === 0 ? 'Nenhuma falha.' : '**Falhas:**',
    '',
    ...failures,
    ...(failures.length === 0 ? [] : ['']),
  ];
  report.blocks.forEach((block, index) => {
    lines.push(`### ${blockTitle(block, index)}`, '');
    lines.push(
      ...(block.repetitions.length === 0
        ? [`${FAIL} Nenhuma repetição concluída.`, '']
        : checkMatrix(block)),
    );
  });
  lines.push(
    '### Conferências finais (banco inteiro)',
    '',
    ...finalChecksTable(report.finalChecks),
  );
  return lines;
}

// ---------------------------------------------------------------------------------------------

/** The Markdown rendering of a report: environment, method, summary, one section per block, checks. */
export function renderMarkdown(report: LoadReport): string {
  const lines = [
    ...header(report),
    '## 1. Visão geral',
    '',
    'Teste de carga da API de apostas contra instâncias, banco e filas criados só para esta execução e apagados no fim. Cada bloco roda um cenário numa quantidade de instâncias, com repetições; no fim de cada repetição o sistema é conferido contra o banco.',
    '',
    ...environmentSection(report.environment),
    ...methodology(report),
    ...summarySection(report),
    '## 5. Blocos',
    '',
    ...report.blocks.flatMap(blockSection),
    ...correctnessSection(report),
  ];
  return `${lines
    .join('\n')
    .replaceAll(/\n{3,}/g, '\n\n')
    .trimEnd()}\n`;
}
