# Wagering Processor

Processador distribuído de apostas (wagering), construído para o desafio técnico de Backend da Jungle Gaming. O enunciado completo está em [`docs/CHALLENGE.md`](docs/CHALLENGE.md).

Hoje o repositório contém a aplicação NestJS (configuração validada, logs estruturados, health checks, migrations reversíveis, Docker Compose e CI), o modelo de domínio, a persistência (schema do PostgreSQL, repositórios e estratégia transacional), os casos de uso e a API HTTP (carteiras, transações com `Idempotency-Key`, ledger e reconciliação) e a mensageria: um consumidor da fila SQS de transações, um publisher da outbox para a fila de eventos e um worker que reprocessa as transações que esperam uma referência. Os três rodam em toda instância, junto com a API. A correção com várias instâncias é provada com processos de verdade: três instâncias da aplicação sobre o mesmo banco e as mesmas filas, um processo morto por `SIGKILL` depois do commit e antes do ack, o publisher da outbox morto, o reinício com consistência final e, no Linux, o `SIGTERM` real (`bun run test:processes`). Ainda não há `/metrics` (as métricas são contadas em memória), autenticação real nem teste de carga.

As decisões técnicas, as alternativas descartadas e as limitações estão em [`ARCHITECTURE.md`](ARCHITECTURE.md).

## Pré-requisitos

- Docker com Compose v2.
- Bun 1.4.x, apenas para rodar lint, typecheck, testes e a ferramenta de exemplo no host.

## Como subir

```bash
docker compose up -d --build --wait
```

O comando sobe PostgreSQL, o emulador SQS (MiniStack), um job `setup` que aplica as migrations e cria as três filas (transações, DLQ e eventos), e a aplicação. Não precisa de arquivo `.env`: o ambiente dos containers está escrito no `docker-compose.yml`. Para derrubar tudo e apagar os volumes:

```bash
docker compose down -v
```

As portas publicadas no host podem ser trocadas com `APP_HOST_PORT` (padrão 3000), `POSTGRES_HOST_PORT` (padrão 5432) e `SQS_HOST_PORT` (padrão 4566).

`docker compose stop app` envia `SIGTERM`: o consumidor termina ou devolve à fila as mensagens em andamento, o publisher e o worker terminam a passada em curso, e só então a aplicação fecha o banco. O Compose espera até 30 s (`stop_grace_period`).

### Três instâncias

Para ver a mesma imagem rodando três vezes sobre o mesmo banco e as mesmas filas, suba também as réplicas do profile `replicas`:

```bash
docker compose --profile replicas up -d --build --wait
```

As três respondem em `localhost:3000` (`app`), `localhost:3001` (`app-2`) e `localhost:3002` (`app-3`); as portas do host podem ser trocadas com `APP_HOST_PORT`, `APP_2_HOST_PORT` e `APP_3_HOST_PORT`. Cada instância roda a API e os três workers. Para ver de qual container veio cada linha de log:

```bash
docker compose logs app app-2 app-3
```

Para derrubar, use o mesmo profile; sem ele, as réplicas continuam de pé:

```bash
docker compose --profile replicas down
```

O `docker compose up` sem o profile continua subindo só uma instância (`app`). Por que um profile e não `--scale`, e o que os testes provam com várias instâncias, está em "Várias instâncias e falhas, com processos" em [`ARCHITECTURE.md`](ARCHITECTURE.md).

## Como verificar

```bash
curl -i http://localhost:3000/health/live
# 200  {"status":"ok"}

curl -i http://localhost:3000/health/ready
# 200  {"status":"ok","checks":{"postgres":"up","sqs":"up"}}
```

Se PostgreSQL ou SQS estiver indisponível (ou se faltar uma das três filas), `/health/ready` responde `503` com `{"status":"unavailable","checks":{...}}`, marcando como `down` a dependência que falhou. A aplicação continua de pé e `/health/live` segue respondendo `200`.

Toda resposta traz o header `x-correlation-id` (o valor recebido na requisição, ou um UUID gerado). O mesmo valor aparece em todas as linhas de log da requisição.

## Ver a fila funcionando

`bun run sqs:send-example` envia para a fila `wager-transactions.fifo` uma mensagem `WagerTransactionRequested`, como um provedor de jogos faria. Com a aplicação de pé (`docker compose up -d --build --wait`):

**1. Abra uma carteira** pela API:

```bash
curl -s -X POST http://localhost:3000/wallets -H 'content-type: application/json' \
  -d '{"playerId":"01a21bf3-3c06-707e-a1ce-84da5368bd3d","initialBalance":{"amount":"1000.00","currency":"BRL"}}'
# {"id":"01a21bf3-3c3b-7107-83a9-6fac86d86972","playerId":"01a21bf3-3c06-707e-a1ce-84da5368bd3d","balance":{"amount":"1000.00","currency":"BRL"},"version":1}
```

**2. Envie uma aposta de 25.00 pela fila**, com o `id` e o `playerId` da resposta:

```bash
cp .env.example .env   # uma vez, para o script rodar no host
bun run sqs:send-example -- --wallet 01a21bf3-3c3b-7107-83a9-6fac86d86972 --player 01a21bf3-3c06-707e-a1ce-84da5368bd3d --external demo-bet-1
# {"messageId":"01a21bf3-47ed-7196-bad5-19eb4e188fd3","brokerMessageId":"520210a5-9a7a-48d1-b613-8400dbae8047","externalTransactionId":"demo-bet-1","correlationId":"c517bb19-0d5a-4437-971b-878ef72d969d"}
```

Sem `.env`, o mesmo comando roda dentro do container: `docker compose exec app bun run sqs:send-example -- --wallet <id> --player <playerId> --external demo-bet-1`.

**3. Confira o resultado.** Em poucos segundos o consumidor aplica a mensagem:

```bash
curl -s http://localhost:3000/providers/provider-a/wagering/transactions/demo-bet-1
# {"transactionId":"01a21bf3-4818-7308-b6b4-94fdaafd426f","providerId":"provider-a","externalTransactionId":"demo-bet-1",...,"kind":"BET","money":{"amount":"25.00","currency":"BRL"},"status":"PROCESSED","balance":{"amount":"975.00","currency":"BRL"},"attempts":0,...}

curl -s http://localhost:3000/wallets/01a21bf3-3c3b-7107-83a9-6fac86d86972
# {"id":"01a21bf3-3c3b-7107-83a9-6fac86d86972",...,"balance":{"amount":"975.00","currency":"BRL"},"version":2}
```

A transação está `PROCESSED`, e o saldo caiu de `1000.00` para `975.00`.

**4. Confira a outbox.** O mesmo commit gravou os eventos, e o publisher os envia para `wager-events.fifo` e marca `published_at`:

```bash
docker compose exec postgres psql -U wagering -d wagering \
  -c "select event_type, published_at is not null as published from outbox_messages order by occurred_at desc limit 2"
#         event_type         | published
# ---------------------------+-----------
#  WalletBalanceChanged      | t
#  WagerTransactionProcessed | t
```

Os dois eventos da aposta (`WagerTransactionProcessed` e `WalletBalanceChanged`) têm o mesmo instante, então a ordem das duas linhas pode variar.

**5. Repita a mesma mensagem.** `--repeat 3` envia o mesmo corpo três vezes, cada cópia com um `MessageDeduplicationId` diferente, para que o broker entregue as três. Quem deduplica é a inbox do banco:

```bash
bun run sqs:send-example -- --wallet 01a21bf3-3c3b-7107-83a9-6fac86d86972 --player 01a21bf3-3c06-707e-a1ce-84da5368bd3d --external demo-bet-2 --repeat 3
# três linhas JSON, as três com o mesmo "messageId"

docker compose logs app | grep '"externalTransactionId":"demo-bet-2"' | grep -o '"outcome":"[A-Z_]*"'
# "outcome":"RESULT"
# "outcome":"DUPLICATE_DELIVERY"
# "outcome":"DUPLICATE_DELIVERY"
```

Há uma transação só para `demo-bet-2` e o saldo caiu uma vez (para `950.00`). As duas cópias a mais receberam ack como `DUPLICATE_DELIVERY` e não mudaram nada.

Opções de `sqs:send-example`: `--wallet` e `--player` são obrigatórios; `--kind` (`BET`, `WIN`, `LOSS`, `REFUND` ou `ROLLBACK`, padrão `BET`), `--amount` (padrão `25.00`), `--currency` (padrão `BRL`), `--provider` (padrão `provider-a`), `--external` (padrão `demo-<uuid>`), `--reference` (o `externalTransactionId` da transação referenciada), `--round`, `--game` e `--repeat` (de 1 a 10, padrão 1). A `idempotencyKey` é `{provider}:{external}`. Uma opção desconhecida é recusada. Para ver o worker de referências, envie primeiro um reembolso de uma aposta que ainda não chegou (`--kind REFUND --external demo-refund-1 --reference demo-late-bet`): o `GET` da transação responde `PENDING_REFERENCE`. Depois envie a aposta (`--external demo-late-bet`): na tentativa seguinte do worker (segundos), o reembolso passa a `PROCESSED`. Se a aposta nunca chegar, a transação é rejeitada com `REFERENCE_NOT_FOUND` depois de cerca de 18,5 minutos.

## Scripts

| Script                     | O que faz                                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------ |
| `bun run start`            | Inicia a aplicação (`src/main.ts`).                                                                    |
| `bun run dev`              | Inicia a aplicação com `--watch`.                                                                      |
| `bun run lint`             | Roda o Biome (lint e formatação) sem alterar arquivos.                                                 |
| `bun run lint:fix`         | Roda o Biome aplicando as correções possíveis.                                                         |
| `bun run format`           | Formata o código com o Biome.                                                                          |
| `bun run typecheck`        | Verifica os tipos com `tsc --noEmit`.                                                                  |
| `bun run test`             | Testes unitários (`src/**/*.spec.ts`), sem infraestrutura.                                             |
| `bun run test:integration` | Testes de integração (`test/integration`), exigem a infraestrutura rodando.                            |
| `bun run test:processes`   | Testes com processos de verdade (`test/processes`), exigem PostgreSQL e SQS rodando.                   |
| `bun run check`            | Lint, typecheck e testes unitários em sequência.                                                       |
| `bun run db:migrate`       | Aplica as migrations pendentes.                                                                        |
| `bun run db:rollback`      | Reverte a última migration aplicada.                                                                   |
| `bun run db:status`        | Lista migrations executadas e pendentes.                                                               |
| `bun run sqs:bootstrap`    | Cria as três filas (transações, DLQ e eventos) ou converge os atributos das que existem (idempotente). |
| `bun run sqs:send-example` | Envia uma mensagem de exemplo para a fila de transações (ver "Ver a fila funcionando").                |
| `bun run setup`            | `db:migrate` seguido de `sqs:bootstrap`.                                                               |
| `bun run infra:up`         | Sobe só PostgreSQL e SQS via Compose.                                                                  |
| `bun run infra:down`       | Derruba o Compose e remove os volumes.                                                                 |

Os scripts que rodam no host leem as variáveis de ambiente do processo (Bun carrega o `.env` automaticamente). Para uso local: `cp .env.example .env`.

## Testes

Unitários, sem Docker:

```bash
bun install --frozen-lockfile
bun run test
```

Eles cobrem a configuração, os health checks e o modelo de domínio (`Money`, `Wallet`, ledger, transações, política de referência, hash do payload, eventos, inbox e outbox), os mappers e as funções de apoio da persistência, os esquemas e apresentadores da API, a classificação das mensagens da fila, o consumidor, o publisher da outbox, o worker de referências, o laço dos workers e a ferramenta de exemplo, além do `src/architecture.spec.ts`, que confere as fronteiras de import das camadas.

Integração, contra PostgreSQL e SQS reais em containers:

```bash
bun run infra:up
cp .env.example .env
bun run setup
bun run test:integration
```

Os testes de integração usam as portas publicadas do Compose (`POSTGRES_HOST_PORT` e `SQS_HOST_PORT`, se definidas). Os testes de persistência, de casos de uso, de API e de mensageria criam um banco próprio para cada arquivo de teste (`wagering_test_...`), aplicam as migrations nele e o apagam no fim, então o usuário do banco precisa poder criar bancos (o do Compose pode) e o banco `wagering` não é alterado por eles. Os que usam o SQS criam filas próprias, com nome único, e as removem ao final: não tocam nas filas do projeto.

Com processos de verdade, várias instâncias da aplicação sobre o mesmo banco e as mesmas filas:

```bash
bun run infra:up
bun run test:processes
```

Os testes de `test/processes` sobem a aplicação real em processos separados (três ao mesmo tempo, em vários cenários), matam processos com `SIGKILL` em pontos escolhidos (depois do commit e antes do ack, com o lote de eventos preso) e conferem que as carteiras terminam iguais ao ledger. Exigem só o PostgreSQL e o SQS do Compose no ar (`bun run infra:up`): cada arquivo cria o seu banco e as suas filas, como os de integração, e os apaga ao final. Não rode `bun run test:processes` junto com `bun run test:integration` na mesma máquina: três instâncias abrem até 60 conexões (20 de pool cada), o que, com as dos testes, fica perto do limite de 100 do PostgreSQL. A execução inteira leva cerca de 39 s no Windows (20 testes em 6 arquivos, medidos duas vezes seguidas).

O `SIGTERM` gracioso só é testado no Linux (o CI): no Windows o Bun encerra o processo filho na hora, e esses testes aparecem como pulados. Para ver o encerramento gracioso numa máquina Windows, use o Compose (`docker compose stop app`). Como cada teste funciona, o que prova e o que não cobre está em "Várias instâncias e falhas, com processos" em [`ARCHITECTURE.md`](ARCHITECTURE.md).

## Variáveis de ambiente

Todas são obrigatórias. Uma configuração inválida ou ausente interrompe a inicialização com um único erro listando cada variável problemática e o motivo, sem exibir valores.

| Variável                | Descrição                                                                                                                       | Valor local (`.env.example`)  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `NODE_ENV`              | `development`, `test` ou `production`.                                                                                          | `development`                 |
| `PORT`                  | Porta HTTP da aplicação.                                                                                                        | `3000`                        |
| `LOG_LEVEL`             | `fatal`, `error`, `warn`, `info`, `debug`, `trace` ou `silent`.                                                                 | `info`                        |
| `SERVICE_NAME`          | Valor do campo `service` nos logs.                                                                                              | `wagering-processor`          |
| `DATABASE_HOST`         | Host do PostgreSQL.                                                                                                             | `localhost`                   |
| `DATABASE_PORT`         | Porta do PostgreSQL.                                                                                                            | `5432`                        |
| `DATABASE_NAME`         | Nome do banco.                                                                                                                  | `wagering`                    |
| `DATABASE_USER`         | Usuário do banco.                                                                                                               | `wagering`                    |
| `DATABASE_PASSWORD`     | Senha do banco.                                                                                                                 | `wagering`                    |
| `AWS_REGION`            | Região usada pelo cliente SQS.                                                                                                  | `us-east-1`                   |
| `AWS_ACCESS_KEY_ID`     | Credencial (qualquer valor no emulador).                                                                                        | `test`                        |
| `AWS_SECRET_ACCESS_KEY` | Credencial (qualquer valor no emulador).                                                                                        | `test`                        |
| `SQS_ENDPOINT`          | URL do SQS (emulador).                                                                                                          | `http://localhost:4566`       |
| `SQS_WAGER_QUEUE_NAME`  | Nome da fila FIFO principal, de onde o consumidor lê as transações.                                                             | `wager-transactions.fifo`     |
| `SQS_WAGER_DLQ_NAME`    | Nome da fila FIFO de dead letter.                                                                                               | `wager-transactions-dlq.fifo` |
| `SQS_EVENTS_QUEUE_NAME` | Nome da fila FIFO de eventos, para onde o publisher da outbox envia os eventos.                                                 | `wager-events.fifo`           |
| `SQS_MAX_RECEIVE_COUNT` | Recebimentos antes de a mensagem ir para a DLQ (de 1 a 1000). O consumidor e a política de redrive da fila usam o mesmo limite. | `10`                          |

Os nomes das três filas terminam em `.fifo`. Intervalos, lotes e prazos dos workers não são variáveis: são constantes do código (ver "Mensageria" em `ARCHITECTURE.md`).

## Estrutura de pastas

```
src/
  main.ts                    bootstrap da aplicação
  app.module.ts
  config/                    schema zod das variáveis de ambiente e módulo de configuração
  database/                  configuração do MikroORM, módulo, executor de transações, erros de persistência e CLI de migrations
  http/                      corpo de erro, filtro de exceções, validação, cursor do ledger e ponto de extensão de autenticação
  messaging/domain/          InboxMessage, OutboxMessage e as portas dos repositórios de inbox e outbox
  messaging/application/     tipos da mensagem da fila, portas do tratador e do publicador de eventos e o OutboxPublisher
  messaging/infrastructure/  registros, mappers e repositórios MikroORM da inbox e da outbox
  messaging/sqs/             cliente SQS, criação das filas, consumidor, cópia para a DLQ e publicador de eventos
  shared/                    Money, erros de domínio, backoff, JSON canônico, envelope de eventos, safeErrorFields e as portas Clock, IdGenerator, TransactionRunner e Metrics
  platform/                  implementações de Clock, IdGenerator e Metrics, e o laço de polling dos workers
  wallet/                    domain, application, http e infrastructure: carteira, ledger, abertura, consultas e reconciliação
  wagering/                  domain, application, http, messaging e infrastructure: transações, política de referência, casos de uso, entrada pela fila e worker de referências
  workers/                   opções e WorkersModule: inicia e para o consumidor, o publisher da outbox e o worker de referências
  tools/                     send-example-message: envia uma mensagem de exemplo para a fila
  architecture.spec.ts       confere as fronteiras de import das camadas
  observability/
    logging/                 pino, adaptador de logger do Nest, correlation id, middleware HTTP
    health/                  endpoints /health/live e /health/ready
migrations/                  migrations escritas à mão em SQL (up e down)
test/integration/            testes contra PostgreSQL e SQS reais
test/processes/              testes com várias instâncias da aplicação em processos separados, mortes por SIGKILL e SIGTERM real
docs/CHALLENGE.md            enunciado do desafio
Dockerfile, docker-compose.yml, biome.json, tsconfig.json, .env.example
.github/workflows/ci.yml     lint, typecheck, testes unitários, de integração e de processos, e as réplicas do Compose
```
