import type { ScenarioName } from './args.ts';
import type { CpuReport, CpuShare } from './cpu.ts';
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
const NOT_APPLICABLE = '—';
const NOT_COMPARABLE = 'não comparável';
const SINGLE_REPETITION = '1 repetição: sem dispersão';
const PASS = '✓';
const FAIL = '✗';

/** The share of one core above which the generator itself may have limited the load. */
const GENERATOR_CPU_WARNING_PERCENT = 70;

/** Most gauge readings written per repetition; more are thinned evenly, the last one kept. */
const MAX_GAUGE_ROWS = 10;

/** The gauge reading due at the end of the window lands a little after it; it still belongs to it. */
const WINDOW_END_TOLERANCE_MS = 500;

/** Lock wait thresholds of the conflict table, in seconds; each is a bucket bound of the histogram. */
const LOCK_WAIT_THRESHOLDS_SECONDS = [0.005, 0.05, 0.5, 2.5] as const;

const LOCK_WAIT_LABEL = 'espera por trava medida na instância (inclui fila do laço de eventos)';

/**
 * Events of a window above which the emulator's send cost is a sizeable part of their outbox lag:
 * MiniStack rebuilds the queue's deduplication cache on every send, about 6 ms per batch of 10
 * once some 5 000 messages were sent to it.
 */
const EMULATOR_BOUND_EVENTS = 5_000;
const EMULATOR_BOUND = 'inclui o limite do emulador';

const SCENARIO_LABELS: Readonly<Record<ScenarioName, string>> = {
  distinct: 'carteiras distintas (distinct)',
  hot: 'carteira quente (hot)',
  'hot-cold': 'carteiras frias ao lado de uma quente (hot-cold)',
  mixed: 'mistura com replays, conflitos e reversão (mixed)',
  queue: 'entrada pela fila (queue)',
};

// ---------------------------------------------------------------------------------------------
// Formatting

const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/** Decimal comma, no thousands separator, and never "-0". */
function decimal(value: number, digits: number): string {
  const rounded = Number(value.toFixed(digits)) + 0;
  return rounded.toFixed(digits).replace('.', ',');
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

/** A bucket bound in milliseconds as it is, without rounding: 2,5 stays 2,5. */
function boundMs(boundSeconds: number): string {
  return String(Number((boundSeconds * 1000).toFixed(6))).replace('.', ',');
}

/** "median (min–max)" of a statistic across repetitions; only the value with one repetition. */
function spreadCell(
  value: Spread | undefined,
  digits: number,
  missing: string,
  single = false,
): string {
  if (!value || !isNumber(value.median)) {
    return missing;
  }
  if (single) {
    return decimal(value.median, digits);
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

/** The error rate of a repetition: no sample when no request started in its window. */
function errorRateCell(rep: RepetitionReport): string {
  if (isNumber(rep.errorRate)) {
    return percent(rep.errorRate);
  }
  return rep.latency?.count === 0 ? NO_SAMPLE : NOT_MEASURED;
}

/** Clients on the hot wallet of a hot-cold block; undefined for a block without them. */
function hotClientsOf(block: BlockReport): number | undefined {
  return block.repetitions.find((rep) => rep.hot !== undefined)?.hot?.concurrency;
}

/** Clients on cold wallets of a hot-cold block: all of them in the baseline. */
const coldClientsOf = (block: BlockReport): number =>
  (block.concurrency ?? 0) - (hotClientsOf(block) ?? 0);

/** 503 answers over every repetition of a block; in hot-cold, to the cold wallets' clients. */
const requests503 = (block: BlockReport): number =>
  block.repetitions.reduce((sum, rep) => sum + (rep.byStatus['503'] ?? 0), 0);

/** 503 answers to the hot wallet's clients over every repetition of a block. */
const hot503 = (block: BlockReport): number =>
  block.repetitions.reduce((sum, rep) => sum + (rep.hot?.byStatus['503'] ?? 0), 0);

/** Whether the repetition's window had enough events for the emulator to bound their lag. */
const emulatorBound = (rep: RepetitionReport): boolean =>
  isNumber(rep.outbox.lag?.count) && rep.outbox.lag.count > EMULATOR_BOUND_EVENTS;

/** How long recreating the events queue before the repetition took. */
function recreateCell(rep: RepetitionReport): string {
  if (rep.eventsQueueRecreateMs === undefined) {
    return `${NOT_APPLICABLE} (primeira do grupo)`;
  }
  return isNumber(rep.eventsQueueRecreateMs)
    ? decimal(rep.eventsQueueRecreateMs, 1)
    : 'não recriada (havia evento sem publicar)';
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
  return Number.isFinite(bound) ? `≤ ${boundMs(bound)}` : `> ${boundMs(buckets.lastFiniteBound)}`;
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
      `${config.consumer.receivers} laços de recebimento, uma mensagem por recebimento; espera longa de ${config.consumer.waitTimeSeconds} s`,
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
    'Gerador de carga, instâncias da aplicação, PostgreSQL e MiniStack rodam na mesma máquina e disputam a mesma CPU. As instâncias são processos no host, não containers. O MiniStack emula o SQS: o que ele sustenta não diz nada sobre a AWS. A CPU do host e de cada instância em cada repetição está na seção do bloco.',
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
    `- Grupos de instâncias: ${options.instanceGroups.join(', ')}; cada grupo tem filas próprias, criadas ao subir e apagadas ao descer.`,
    ...(hasHttp
      ? [
          `- Clientes por bloco HTTP: ${clients}.`,
          `- Aquecimento: ${options.warmupSeconds} s, sem medição. Janela medida: ${options.durationSeconds} s.`,
        ]
      : []),
    `- Repetições por bloco: ${options.repetitions}, cada uma com carteiras novas.${options.repetitions === 1 ? ' Com 1 repetição não há dispersão: as tabelas mostram só o valor.' : ''}`,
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
      '- **Vazão:** pedidos concluídos dentro da janela ÷ duração da janela, qualquer que seja o instante em que começaram (um pedido do aquecimento que termina na janela conta).',
      '- **Latência, taxa de erro e desfechos:** todo pedido iniciado dentro da janela, com o desfecho dos que ainda estavam em voo quando ela fechou (o gerador espera por eles), de modo que uma falha lenta, como um 503 depois de 5 s de espera, entra na taxa de erro e na cauda.',
      '- **`/metrics` das instâncias:** a primeira leitura é na abertura da janela e a segunda depois de o sistema ficar quieto, para contar o que os pedidos da janela causaram, inclusive o que foi publicado depois dela (e também o que pedidos do aquecimento causaram depois da abertura).',
      '- **Percentis:** `performance.now()` do cliente, antes do `fetch` e depois de ler o corpo inteiro da resposta. Os percentis p50, p95 e p99 são exatos sobre todas as amostras de cada repetição, pelo método do posto mais próximo (a amostra de posto `ceil(q × n)`), sem histograma nem amostragem.',
      '- **Entre repetições:** as tabelas-resumo mostram a mediana das repetições e, entre parênteses, o mínimo e o máximo. Amostras de repetições diferentes nunca são misturadas.',
      '- **Transações SQL por segundo:** diferença de `xact_commit` de `pg_stat_database` do banco da execução na janela; o PostgreSQL publica os contadores de um processo ocupado cerca de uma vez por segundo, então o valor é aproximado.',
      '- **Taxa de erro:** pedidos iniciados na janela com status fora dos esperados do cenário ÷ pedidos iniciados na janela. Na carteira quente o 503 (falha transitória, que o provedor deve reenviar) conta na taxa de erro; em todos os blocos ele aparece também separado.',
    );
  }
  const contended = report.blocks.find((block) => block.hot !== undefined);
  if (contended !== undefined) {
    lines.push(
      `- **Hot-cold:** os primeiros ${coldClientsOf(contended)} clientes de um bloco usam carteiras só suas, como no \`distinct\` (nunca dois pedidos em voo na mesma carteira); os demais mandam todos os pedidos a uma só carteira, nas mesmas instâncias e na mesma janela (dois laços fechados que abrem e fecham juntos). Todo pedido é um \`BET 1.00\` novo. O bloco sem carteira quente, quando o plano o inclui, é a linha de base das frias: os mesmos clientes nas mesmas instâncias, logo antes. As frias e a quente aparecem separadas; no resumo, a linha "frias" de um bloco é a das carteiras frias e a linha "quente" a da carteira quente, e a taxa de erro de cada uma conta só os pedidos dela. As métricas do servidor (falhas transitórias por motivo, espera de trava, outbox) são por instância e somam as duas.`,
    );
  }
  if (options.scenarios.includes('mixed')) {
    lines.push(
      '- **Mixed:** a vazão é de operações por segundo (um reembolso disputado são dois pedidos HTTP e conta como uma operação); a tabela do bloco mostra também os pedidos HTTP por segundo. As respostas por status são uma por operação (num par disputado, a que não é 200).',
    );
  }
  lines.push(
    `- **Conflitos de concorrência:** com trava pessimista, o conflito normal é espera, não erro. O relatório mostra três formas: conflito que virou falha (\`transient_failures_total\` por motivo, somado entre as instâncias, e os 503 do cliente); conflito que virou espera (\`wallet_lock_wait_seconds\`, ${LOCK_WAIT_LABEL}: contagem, média, fração acima de 5 ms, 50 ms, 500 ms e 2,5 s e quantis); e deadlocks no banco (\`pg_stat_database.deadlocks\`, aproximado por repetição e exato na conferência final). A espera por uma conexão do pool não aparece em nenhuma métrica: a latência do cliente a soma à espera pela trava. Em \`distinct\` não há disputa por construção: o que aparece lá é o piso do instrumento, que serve de linha de base para a carteira quente.`,
    '- **Outbox lag:** exato, pelo banco: `published_at − occurred_at` de cada evento ocorrido na janela, lido depois de o sistema ficar quieto (os dois instantes são gravados pelas instâncias, no mesmo relógio). O esvaziamento é contado do fim da janela (na fila, da última mensagem aplicada) até não restar evento sem publicar; no HTTP inclui o tempo até o último pedido em voo terminar. Os gauges `outbox_pending_messages` e `outbox_oldest_pending_age_seconds` são lidos do `/metrics` de uma instância a cada segundo (são globais: não se somam entre instâncias); o "máximo" é o das leituras, não o de todo instante. Quando os pendentes crescem do começo ao fim da janela, o bloco avisa que o publisher não acompanhou a escrita: nesse regime o lag depende da duração da janela.',
    `- **Fila de eventos e o emulador:** a cada envio para uma fila FIFO, o MiniStack reconstrói o cache de deduplicação dos últimos 5 minutos (uma entrada por mensagem enviada, consumida ou não), então um envio fica mais lento a cada mensagem enviada há pouco à fila: um lote de 10 levou 2,6 ms numa fila nova, 28 ms depois de 20 mil enviadas e 110 ms depois de 40 mil. Por isso a execução recria a fila de eventos do grupo entre as repetições, quando toda a outbox já foi publicada, para que uma repetição não deixe a seguinte mais lenta; nada consome essa fila na execução, e os eventos são conferidos pela tabela \`outbox_messages\`. O tempo de cada recriação está na tabela da outbox do bloco. Dentro de uma repetição, com escrita alta, o lag da outbox continua limitado em parte pelo emulador: as linhas de lag de uma repetição com mais de ${EMULATOR_BOUND_EVENTS} eventos na janela dizem "${EMULATOR_BOUND}".`,
    '- **Quantis de histograma são aproximados:** o histograma só guarda contagens por faixa (bucket); o quantil é o menor limite de faixa sob o qual cai a fração pedida, ou seja, um limite superior (`≤`). Vale para a espera de trava, o lag de publicação e o tempo de tratamento por mensagem. O lag de publicação pelo histograma só é mostrado quando conta os mesmos eventos do lag exato.',
    '- **CPU:** do host (`os.cpus()`) e de cada instância (tempo de processador do processo: `Get-Process` no Windows, `/proc/<pid>/stat` no Linux) entre uma leitura no início e outra no fim da janela (na fila, antes do primeiro envio e depois da última mensagem aplicada), em % de um núcleo e % da máquina; a leitura no Windows abre um processo do PowerShell, que leva uma fração de segundo e entra na CPU do host.',
  );
  if (hasQueue) {
    lines.push(
      '- **Fila:** a vazão é mensagens aplicadas ÷ (último processamento na inbox − primeiro envio). O tempo até aplicar é `processed_at` da inbox menos o instante de envio do lote da mensagem; como a fila é despejada de uma vez, é sobretudo tempo em fila e não latência de tratamento. A "fração não aplicada" é a das mensagens sem transação `PROCESSED`. Retentativas de entrega (`queue_message_retries_total`) são informativas: registradas, não conferidas. O envio e a medição têm o teto do MiniStack, não o da aplicação.',
    );
  }
  lines.push(
    '- **Corretude:** depois de cada repetição o gerador espera o sistema ficar quieto, enquanto houver progresso (eventos publicados, mensagens consumidas ou transações aplicadas), e só desiste depois de 30 s sem progresso nenhum ou de 15 minutos; então confere o banco (seção 6). Um bloco HTTP também exige que ao menos metade dos pedidos iniciados na janela tenha o sucesso esperado para a operação, e todo bloco exige ao menos uma transação aplicada por repetição. Uma conferência que não teve nenhum caso para olhar falha como "not exercised". Qualquer conferência que falhe reprova a execução, mas a execução continua até o fim.',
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

/** The deadlocks of every repetition added; not measured when any of them is missing. */
function deadlocksTotal(block: BlockReport): string {
  const { repetitions } = block;
  if (repetitions.length === 0 || !repetitions.every((rep) => isNumber(rep.deadlocks))) {
    return NOT_MEASURED;
  }
  return String(repetitions.reduce((sum, rep) => sum + rep.deadlocks, 0));
}

function repetitionsCell(block: BlockReport): string {
  const count = block.repetitions.length;
  if (block.failure !== undefined) {
    return `${count} (bloco incompleto)`;
  }
  return count === 1 ? SINGLE_REPETITION : String(count);
}

const generatorBusy = (block: BlockReport): boolean =>
  block.repetitions.some(
    (rep) =>
      isNumber(rep.generatorCpuPercent) && rep.generatorCpuPercent > GENERATOR_CPU_WARNING_PERCENT,
  );

function summarySection(report: LoadReport): string[] {
  const rows = report.blocks.flatMap((block, index) => {
    const empty = block.repetitions.length === 0 ? NOT_MEASURED : NO_SAMPLE;
    const single = block.repetitions.length === 1;
    const isQueue = block.scenario === 'queue';
    const total503 = requests503(block);
    const { hot } = block;
    const hotClients = hotClientsOf(block);
    // The hot wallet's clients of the block, below its cold wallets' row, which keeps the
    // numbers of the whole block.
    const hotRow =
      hot === undefined || hotClients === undefined
        ? []
        : [
            [
              String(index + 1),
              `${block.scenario}: quente`,
              String(block.instances),
              String(hotClients),
              repetitionsCell(block),
              spreadCell(hot.throughput, 0, empty, single),
              spreadCell(hot.p50, 2, empty, single),
              spreadCell(hot.p95, 2, empty, single),
              spreadCell(hot.p99, 2, empty, single),
              spreadCell(scaled(hot.errorRate, 100), 2, empty, single),
              String(hot503(block)),
              ...Array.from({ length: 5 }, () => NOT_APPLICABLE),
            ],
          ];
    const row = [
      String(index + 1),
      hot === undefined ? block.scenario : `${block.scenario}: frias`,
      String(block.instances),
      block.concurrency === undefined
        ? NOT_APPLICABLE
        : String(hot === undefined ? block.concurrency : coldClientsOf(block)),
      repetitionsCell(block),
      spreadCell(block.throughput, 0, empty, single),
      spreadCell(block.p50, 2, empty, single),
      spreadCell(block.p95, 2, empty, single),
      spreadCell(block.p99, 2, empty, single),
      spreadCell(scaled(block.errorRate, 100), 2, empty, single),
      isQueue ? NOT_APPLICABLE : block.repetitions.length === 0 ? NOT_MEASURED : String(total503),
      totalOf(block, (rep) => rep.transientFailures.LOCK_TIMEOUT ?? 0),
      deadlocksTotal(block),
      `${spreadCell(block.outboxLagP99, 0, empty, single)}${block.repetitions.some(emulatorBound) ? ` (${EMULATOR_BOUND})` : ''}`,
      spreadCell(
        spreadOfNumbers(block.repetitions.map((rep) => rep.outbox.drainMs)),
        0,
        empty,
        single,
      ),
      block.failure !== undefined ? `${FAIL} falha` : checkMark(blockOk(block)),
    ];
    return [row, ...hotRow];
  });
  const contended = report.blocks.some((block) => block.hot !== undefined);
  const busy = report.blocks
    .map((block, index) => (generatorBusy(block) ? String(index + 1) : undefined))
    .filter((block): block is string => block !== undefined);
  return [
    '## 4. Resumo',
    '',
    'Mediana das repetições e, entre parênteses, o mínimo e o máximo; um bloco com 1 repetição não tem dispersão e mostra só o valor.',
    '',
    ...table(
      [
        'Bloco',
        'Cenário',
        'Instâncias',
        'Clientes',
        'Repetições',
        'Vazão (req/s; operações/s no mixed; msg/s na fila)',
        'p50 (ms)',
        'p95 (ms)',
        'p99 (ms)',
        'Taxa de erro (%; na fila, fração não aplicada)',
        '503 (total)',
        'LOCK_TIMEOUT (total)',
        'Deadlocks (total, aprox.)',
        'Outbox lag p99 (ms)',
        'Esvaziamento da outbox (ms)',
        'Corretude',
      ],
      rows,
    ),
    'Na fila, a vazão é de mensagens por segundo e não há latência de pedido nem 503: o tempo até aplicar fica na seção do bloco. As latências de blocos saturados incluem a fila dos clientes (laço fechado, seção 3).',
    '',
    ...(contended
      ? [
          'No `hot-cold`, um bloco com carteira quente tem duas linhas: "frias" com os clientes das carteiras frias e "quente" com os da carteira quente, cada uma com os próprios pedidos e 503. `LOCK_TIMEOUT`, deadlocks, outbox e corretude são do bloco inteiro e ficam na linha "frias".',
          '',
        ]
      : []),
    ...(busy.length === 0
      ? []
      : [
          `**Atenção:** o gerador passou de ${GENERATOR_CPU_WARNING_PERCENT}% de um núcleo em alguma repetição ${busy.length === 1 ? 'do bloco' : 'dos blocos'} ${busy.join(', ')}; ele pode ter limitado a vazão ${busy.length === 1 ? 'desse bloco' : 'desses blocos'}.`,
          '',
        ]),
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
  const isMixed = block.scenario === 'mixed';
  const throughputHeader = isQueue
    ? 'Vazão (msg/s)'
    : isMixed
      ? 'Vazão (operações/s; um par disputado conta como uma operação)'
      : 'Vazão (req/s)';
  const rows = block.repetitions.map((rep) => [
    String(rep.repetition),
    seconds(rep.windowMs),
    fixed(rep.throughputPerSecond, 0),
    ...(isMixed ? [fixed(rep.httpRequestsPerSecond, 0)] : []),
    ...(isQueue
      ? []
      : [
          latencyCell(rep.latency, 'p50'),
          latencyCell(rep.latency, 'p95'),
          latencyCell(rep.latency, 'p99'),
          latencyCell(rep.latency, 'max'),
          isNumber(rep.latency?.count) ? String(rep.latency.count) : NOT_MEASURED,
          fixed(rep.completedInWindow, 0),
          fixed(rep.inFlightAtEnd, 0),
        ]),
    errorRateCell(rep),
    fixed(rep.generatorCpuPercent, 1),
    fixed(rep.sqlCommitsPerSecond, 0),
  ]);
  return [
    ...table(
      [
        'Repetição',
        isQueue ? 'Duração (s)' : 'Janela (s)',
        throughputHeader,
        ...(isMixed ? ['Pedidos HTTP/s'] : []),
        ...(isQueue
          ? []
          : [
              'p50 (ms)',
              'p95 (ms)',
              'p99 (ms)',
              'Máximo (ms)',
              'Iniciados na janela (amostras)',
              'Concluídos na janela',
              'Em voo no fim',
            ]),
        isQueue ? 'Fração não aplicada' : 'Taxa de erro',
        'CPU do gerador (% de um núcleo)',
        'Transações SQL/s (aprox.)',
      ],
      rows,
    ),
    ...(generatorBusy(block)
      ? [
          `Atenção: o gerador passou de ${GENERATOR_CPU_WARNING_PERCENT}% de um núcleo em alguma repetição; ele pode ter limitado a vazão deste bloco.`,
          '',
        ]
      : []),
  ];
}

/** First and last second, lowest and highest of the completions per second of each window. */
function throughputSeriesLines(block: BlockReport): string[] {
  const lines = block.repetitions.map((rep) => {
    const series = rep.throughputSeries?.filter(isNumber) ?? [];
    if (series.length === 0) {
      return `- Repetição ${rep.repetition}: série não medida.`;
    }
    const first = series[0] as number;
    const last = series[series.length - 1] as number;
    return `- Repetição ${rep.repetition} (${plural(series.length, 'segundo', 'segundos')}): primeiro segundo ${first}, último ${last}, mínimo ${Math.min(...series)}, máximo ${Math.max(...series)}.`;
  });
  return [
    '#### Vazão por segundo da janela',
    '',
    'Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.',
    '',
    ...lines,
    '',
  ];
}

function cpuCell(share: CpuShare | undefined): string {
  if (!share || !isNumber(share.percentOfCore) || !isNumber(share.percentOfMachine)) {
    return NOT_MEASURED;
  }
  return `${decimal(share.percentOfCore, 1)} / ${decimal(share.percentOfMachine, 1)}`;
}

function cpuTable(block: BlockReport): string[] {
  const reports = block.repetitions.map((rep) => rep.cpu);
  const names = [
    ...new Set(
      reports.flatMap((cpu: CpuReport | undefined) => cpu?.instances.map((i) => i.name) ?? []),
    ),
  ];
  return [
    '#### CPU durante a medição',
    '',
    'Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.',
    '',
    ...table(
      ['Repetição', 'Host', ...names],
      block.repetitions.map((rep) => [
        String(rep.repetition),
        cpuCell(rep.cpu?.host),
        ...names.map((name) => cpuCell(rep.cpu?.instances.find((i) => i.name === name))),
      ]),
    ),
  ];
}

function errorsTable(block: BlockReport): string[] {
  return table(
    ['Repetição', 'Respostas por status HTTP (pedidos iniciados na janela)', 'Erros por código'],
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

/** Mean and bucket p99 of the lock wait of each repetition of a block. */
function lockWaitBaseline(block: BlockReport): string {
  return block.repetitions
    .map((rep) => {
      const buckets = readBuckets(rep.lockWait);
      return `repetição ${rep.repetition}: média ${meanMs(buckets)} ms, p99 ${quantileCell(buckets, 0.99)} ms`;
    })
    .join('; ');
}

/** The hot block's baseline: the distinct block with as many instances and clients, if any. */
function hotBaselineLines(block: BlockReport, blocks: readonly BlockReport[]): string[] {
  const index = blocks.findIndex(
    (candidate) =>
      candidate.scenario === 'distinct' &&
      candidate.instances === block.instances &&
      candidate.concurrency === block.concurrency &&
      candidate.repetitions.length > 0,
  );
  const baseline = blocks[index];
  if (baseline === undefined) {
    return [
      'Sem linha de base: nenhum bloco `distinct` com o mesmo número de instâncias e de clientes nesta execução.',
      '',
    ];
  }
  return [
    `Linha de base, sem disputa por construção (bloco ${index + 1}, \`distinct\` com ${baseline.instances} ${baseline.instances === 1 ? 'instância' : 'instâncias'} e ${baseline.concurrency} clientes): ${lockWaitBaseline(baseline)}. O que passa disso é disputa pela trava.`,
    '',
  ];
}

function conflictsTables(block: BlockReport, blocks: readonly BlockReport[]): string[] {
  const isQueue = block.scenario === 'queue';
  const failures = table(
    [
      'Repetição',
      '503 vistos pelo cliente',
      'Falhas transitórias por motivo (servidor)',
      'Deadlocks no banco (aprox.)',
    ],
    block.repetitions.map((rep) => [
      String(rep.repetition),
      isQueue ? NOT_APPLICABLE : String(rep.byStatus['503'] ?? 0),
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
    'Conflito que virou falha (`transient_failures_total`, da abertura da janela até a quietude depois dela):',
    '',
    ...failures,
    `Conflito que virou espera: ${LOCK_WAIT_LABEL} (\`wallet_lock_wait_seconds\`, da abertura da janela até a quietude depois dela; quantis pelas faixas do histograma, limites superiores):`,
    '',
    ...waits,
    ...(block.scenario === 'hot'
      ? [
          ...hotBaselineLines(block, blocks),
          'Neste bloco todos os clientes disputam uma carteira. Parte da espera de um pedido é pela conexão do pool, que nenhuma métrica separa: a latência do cliente soma as duas esperas, e `wallet_lock_wait_seconds` enxerga só a da trava.',
          '',
        ]
      : []),
    ...(block.hot !== undefined
      ? [
          'Neste bloco as falhas transitórias por motivo e a espera de trava somam as carteiras frias e a quente: as métricas são por instância, não por carteira. Uma carteira fria nunca tem dois pedidos em voo, então um 503 de uma fria não vem de espera pela trava dela: vem do pool (`POOL_EXHAUSTED`) ou do banco. A espera por uma conexão do pool não aparece em nenhuma métrica: está só na latência do cliente.',
          '',
        ]
      : []),
  ];
}

/** The hot-cold block without a hot wallet on as many instances: the cold wallets' baseline. */
function coldBaselineOf(
  block: BlockReport,
  blocks: readonly BlockReport[],
): { readonly index: number; readonly baseline: BlockReport } | undefined {
  const index = blocks.findIndex(
    (candidate) =>
      candidate.scenario === 'hot-cold' &&
      candidate.instances === block.instances &&
      candidate.hot === undefined &&
      candidate.repetitions.length > 0,
  );
  const baseline = blocks[index];
  return baseline === undefined ? undefined : { index, baseline };
}

type RequestSpreads = Pick<BlockReport, 'throughput' | 'p50' | 'p95' | 'p99' | 'errorRate'>;

/** Medians and ranges of a population of clients, for the hot-cold comparison. */
function populationRow(
  label: string,
  blockNumber: number,
  clients: number,
  spreads: RequestSpreads,
  count503: number,
  single: boolean,
): string[] {
  return [
    label,
    String(blockNumber),
    String(clients),
    spreadCell(spreads.throughput, 0, NO_SAMPLE, single),
    spreadCell(spreads.p50, 2, NO_SAMPLE, single),
    spreadCell(spreads.p95, 2, NO_SAMPLE, single),
    spreadCell(spreads.p99, 2, NO_SAMPLE, single),
    spreadCell(scaled(spreads.errorRate, 100), 2, NO_SAMPLE, single),
    String(count503),
  ];
}

/**
 * A hot-cold block with a hot wallet: its cold wallets next to their baseline and to the hot
 * wallet, then the hot wallet's clients repetition by repetition.
 */
function hotColdTables(
  block: BlockReport,
  index: number,
  blocks: readonly BlockReport[],
): string[] {
  const { hot } = block;
  const hotClients = hotClientsOf(block);
  if (hot === undefined || hotClients === undefined) {
    return [];
  }
  const single = block.repetitions.length === 1;
  const found = coldBaselineOf(block, blocks);
  const rows = [
    ...(found === undefined
      ? []
      : [
          populationRow(
            'frias, sem a carteira quente (linha de base)',
            found.index + 1,
            coldClientsOf(found.baseline),
            found.baseline,
            requests503(found.baseline),
            found.baseline.repetitions.length === 1,
          ),
        ]),
    populationRow(
      'frias, com a carteira quente',
      index + 1,
      coldClientsOf(block),
      block,
      requests503(block),
      single,
    ),
    populationRow('carteira quente', index + 1, hotClients, hot, hot503(block), single),
  ];
  const perRepetition = table(
    [
      'Repetição',
      'Vazão (req/s)',
      'p50 (ms)',
      'p95 (ms)',
      'p99 (ms)',
      'Máximo (ms)',
      'Iniciados na janela (amostras)',
      'Concluídos na janela',
      'Em voo no fim',
      'Taxa de erro',
      'Respostas por status HTTP',
      'Erros por código',
    ],
    block.repetitions.map((rep) => {
      const clients = rep.hot;
      if (clients === undefined) {
        return [String(rep.repetition), ...Array.from({ length: 11 }, () => NOT_MEASURED)];
      }
      return [
        String(rep.repetition),
        fixed(clients.throughputPerSecond, 0),
        latencyCell(clients.latency, 'p50'),
        latencyCell(clients.latency, 'p95'),
        latencyCell(clients.latency, 'p99'),
        latencyCell(clients.latency, 'max'),
        isNumber(clients.latency?.count) ? String(clients.latency.count) : NOT_MEASURED,
        fixed(clients.completedInWindow, 0),
        fixed(clients.inFlightAtEnd, 0),
        isNumber(clients.errorRate) ? percent(clients.errorRate) : NO_SAMPLE,
        countsText(clients.byStatus, 'nenhuma resposta'),
        countsText(clients.byCode, 'nenhum'),
      ];
    }),
  );
  return [
    '#### Carteiras frias com e sem a carteira quente',
    '',
    `Mediana das repetições e, entre parênteses, o mínimo e o máximo.${found === undefined ? ' Sem linha de base: nenhum bloco `hot-cold` sem carteira quente com o mesmo número de instâncias nesta execução.' : ' A linha de base são os mesmos clientes das frias, nas mesmas instâncias, sem a carteira quente.'} Num laço fechado a vazão das frias é o número de clientes delas ÷ a latência: ela cai porque cada pedido demora mais.`,
    '',
    ...table(
      [
        'Clientes',
        'Bloco',
        'Número de clientes',
        'Vazão (req/s)',
        'p50 (ms)',
        'p95 (ms)',
        'p99 (ms)',
        'Taxa de erro (%)',
        '503 (total)',
      ],
      rows,
    ),
    `#### Clientes da carteira quente (${hotClients})`,
    '',
    ...perRepetition,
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

/** The pending count went up over the window and ended at its highest: the publisher fell behind. */
export interface PublisherBehind {
  readonly from: number;
  readonly to: number;
}

/**
 * Whether the outbox gauges read during the measured interval grew from the first reading to the
 * last one with the highest reading at the end: then the publisher did not keep up with the writes
 * and the outbox lag depends on how long the window was.
 */
export function publisherBehind(
  series: readonly OutboxGaugeSample[] | undefined,
  windowMs: number,
): PublisherBehind | undefined {
  const inWindow = (series ?? []).filter(
    (sample) =>
      isNumber(sample.pending) &&
      isNumber(sample.atMs) &&
      (!isNumber(windowMs) || sample.atMs <= windowMs + WINDOW_END_TOLERANCE_MS),
  );
  const first = inWindow[0];
  const last = inWindow[inWindow.length - 1];
  if (first === undefined || last === undefined || inWindow.length < 2) {
    return undefined;
  }
  const highest = Math.max(...inWindow.map((sample) => sample.pending));
  return last.pending - first.pending > 0 && last.pending === highest
    ? { from: first.pending, to: last.pending }
    : undefined;
}

function publisherBehindLines(block: BlockReport): string[] {
  const behind = block.repetitions.flatMap((rep) => {
    const found = publisherBehind(rep.outbox.gaugeSeries, rep.windowMs);
    return found === undefined ? [] : [{ repetition: rep.repetition, ...found }];
  });
  if (behind.length === 0) {
    return [];
  }
  const counts = behind
    .map((rep) => `pendentes de ${rep.from} para ${rep.to} na repetição ${rep.repetition}`)
    .join('; ');
  return [
    `**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: ${counts}. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.`,
    '',
  ];
}

function outboxTables(block: BlockReport): string[] {
  const isQueue = block.scenario === 'queue';
  const exact = table(
    [
      'Repetição',
      'Eventos na janela',
      'p50 (ms)',
      'p95 (ms)',
      'p99 (ms)',
      'Máximo (ms)',
      'Esvaziamento (ms)',
      'Fila de eventos recriada antes (ms)',
      'Observação',
    ],
    block.repetitions.map((rep) => [
      String(rep.repetition),
      isNumber(rep.outbox.lag?.count) ? String(rep.outbox.lag.count) : NOT_MEASURED,
      latencyCell(rep.outbox.lag, 'p50'),
      latencyCell(rep.outbox.lag, 'p95'),
      latencyCell(rep.outbox.lag, 'p99'),
      latencyCell(rep.outbox.lag, 'max'),
      fixed(rep.outbox.drainMs, 0),
      recreateCell(rep),
      emulatorBound(rep) ? EMULATOR_BOUND : NOT_APPLICABLE,
    ]),
  );
  const gauges = table(
    [
      'Repetição',
      'Pendentes, máximo das leituras a cada 1 s',
      'Evento pendente mais antigo, máximo das leituras a cada 1 s (s)',
    ],
    block.repetitions.map((rep) => [
      String(rep.repetition),
      fixed(rep.outbox.pendingMax, 0),
      fixed(rep.outbox.oldestAgeMaxSeconds, 1),
    ]),
  );
  const histogram = table(
    [
      'Repetição',
      'Eventos no histograma',
      'Eventos do lag exato',
      'Lag de publicação p50 (ms, aprox.)',
      'p95 (ms, aprox.)',
      'p99 (ms, aprox.)',
    ],
    block.repetitions.map((rep) => {
      const buckets = readBuckets(rep.outbox.publishLag);
      const exactCount = rep.outbox.lag?.count;
      const same = buckets !== undefined && buckets.delta.count === exactCount;
      const quantile = (q: number): string =>
        buckets === undefined ? NOT_MEASURED : same ? quantileCell(buckets, q) : NOT_COMPARABLE;
      return [
        String(rep.repetition),
        buckets ? String(buckets.delta.count) : NOT_MEASURED,
        isNumber(exactCount) ? String(exactCount) : NOT_MEASURED,
        quantile(0.5),
        quantile(0.95),
        quantile(0.99),
      ];
    }),
  );
  return [
    '#### Outbox',
    '',
    `Lag exato pelo banco (\`published_at − occurred_at\` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai ${isQueue ? 'da última mensagem aplicada' : 'do fim da janela (passando pelo último pedido em voo, que termina depois dela)'} até não restar evento sem publicar:`,
    '',
    ...exact,
    ...publisherBehindLines(block),
    'Gauges lidos a cada 1 s (o máximo é o das leituras):',
    '',
    ...gauges,
    'Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:',
    '',
    ...histogram,
    `Série dos gauges (uma leitura por segundo${isQueue ? ', do primeiro envio até a quietude' : ' de janela'}):`,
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
      'Retentativas (informativo)',
      'Envio (ms)',
      'Do último envio à última aplicada (ms)',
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
    'As retentativas de entrega são informativas: registradas, não conferidas. O tempo até aplicar (relógio do host: instante de `processed_at` da inbox menos o envio do lote) é sobretudo tempo em fila, porque a fila é despejada de uma vez. O tratamento por mensagem vem do histograma `queue_message_handling_seconds` e é aproximado pelas faixas.',
    '',
    ...timing,
  ];
}

function blockSection(block: BlockReport, index: number, blocks: readonly BlockReport[]): string[] {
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
  const cold = block.hot === undefined ? '' : ' (clientes das carteiras frias)';
  lines.push(`#### Repetições${cold}`, '', ...repetitionsTable(block));
  if (!isQueue) {
    lines.push(...throughputSeriesLines(block));
    lines.push(`#### Erros por status e código${cold}`, '', ...errorsTable(block));
  }
  lines.push(
    ...hotColdTables(block, index, blocks),
    ...cpuTable(block),
    ...conflictsTables(block, blocks),
    ...outboxTables(block),
    ...queueTables(block),
  );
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

const hasDetail = (check: CheckResult | undefined): check is CheckResult =>
  check?.detail !== undefined && check.detail !== '';

function checkMatrix(block: BlockReport): string[] {
  const rows = checkNames(block).map((name) => {
    const found = block.repetitions.map((rep) => rep.checks.find((check) => check.name === name));
    // The repetition that failed tells what went wrong; without a failure, the first with a detail.
    const failed = found.find((check) => check !== undefined && !check.passed);
    const detail = (failed ?? found.find(hasDetail))?.detail;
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
      'Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)',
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
    `${PASS} a conferência passou; ${FAIL} falhou; — não rodou nessa repetição (o bloco não chegou lá). O detalhe traz só contagens e ids de carteira, nunca valores; "not exercised" quer dizer que a conferência não teve nenhum caso para olhar, e isso é falha.`,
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
    ...report.blocks.flatMap((block, index) => blockSection(block, index, report.blocks)),
    ...correctnessSection(report),
  ];
  return `${lines
    .join('\n')
    .replaceAll(/\n{3,}/g, '\n\n')
    .trimEnd()}\n`;
}
