# Wagering Processor

Processador distribuído de apostas (wagering), construído para o desafio técnico de Backend da Jungle Gaming. O enunciado completo está em [`docs/CHALLENGE.md`](docs/CHALLENGE.md).

Hoje o repositório contém a fundação (aplicação NestJS com configuração validada, logs estruturados, health checks, migrations reversíveis, criação das filas SQS, Docker Compose e CI), o modelo de domínio, coberto por testes de unidade, e a camada de persistência (schema do PostgreSQL, repositórios e estratégia transacional), coberta por testes de integração. Ainda não há casos de uso, API de transações, consumidor da fila nem worker de outbox.

As decisões técnicas, as alternativas descartadas e as limitações estão em [`ARCHITECTURE.md`](ARCHITECTURE.md).

## Pré-requisitos

- Docker com Compose v2.
- Bun 1.4.x, apenas para rodar lint, typecheck e testes no host.

## Como subir

```bash
docker compose up -d --build --wait
```

O comando sobe PostgreSQL, o emulador SQS (MiniStack), um job `setup` que aplica as migrations e cria as filas, e a aplicação. Não precisa de arquivo `.env`: o ambiente dos containers está escrito no `docker-compose.yml`. Para derrubar tudo e apagar os volumes:

```bash
docker compose down -v
```

As portas publicadas no host podem ser trocadas com `APP_HOST_PORT` (padrão 3000), `POSTGRES_HOST_PORT` (padrão 5432) e `SQS_HOST_PORT` (padrão 4566).

## Como verificar

```bash
curl -i http://localhost:3000/health/live
# 200  {"status":"ok"}

curl -i http://localhost:3000/health/ready
# 200  {"status":"ok","checks":{"postgres":"up","sqs":"up"}}
```

Se PostgreSQL ou SQS estiver indisponível, `/health/ready` responde `503` com `{"status":"unavailable","checks":{...}}`, marcando como `down` a dependência que falhou. A aplicação continua de pé e `/health/live` segue respondendo `200`.

Toda resposta traz o header `x-correlation-id` (o valor recebido na requisição, ou um UUID gerado). O mesmo valor aparece em todas as linhas de log da requisição.

## Scripts

| Script                     | O que faz                                                                   |
| -------------------------- | --------------------------------------------------------------------------- |
| `bun run start`            | Inicia a aplicação (`src/main.ts`).                                         |
| `bun run dev`              | Inicia a aplicação com `--watch`.                                           |
| `bun run lint`             | Roda o Biome (lint e formatação) sem alterar arquivos.                      |
| `bun run lint:fix`         | Roda o Biome aplicando as correções possíveis.                              |
| `bun run format`           | Formata o código com o Biome.                                               |
| `bun run typecheck`        | Verifica os tipos com `tsc --noEmit`.                                       |
| `bun run test`             | Testes unitários (`src/**/*.spec.ts`), sem infraestrutura.                  |
| `bun run test:integration` | Testes de integração (`test/integration`), exigem a infraestrutura rodando. |
| `bun run check`            | Lint, typecheck e testes unitários em sequência.                            |
| `bun run db:migrate`       | Aplica as migrations pendentes.                                             |
| `bun run db:rollback`      | Reverte a última migration aplicada.                                        |
| `bun run db:status`        | Lista migrations executadas e pendentes.                                    |
| `bun run sqs:bootstrap`    | Cria as filas e a DLQ (idempotente).                                        |
| `bun run setup`            | `db:migrate` seguido de `sqs:bootstrap`.                                    |
| `bun run infra:up`         | Sobe só PostgreSQL e SQS via Compose.                                       |
| `bun run infra:down`       | Derruba o Compose e remove os volumes.                                      |

Os scripts que rodam no host leem as variáveis de ambiente do processo (Bun carrega o `.env` automaticamente). Para uso local: `cp .env.example .env`.

## Testes

Unitários, sem Docker:

```bash
bun install --frozen-lockfile
bun run test
```

Eles cobrem a configuração, os health checks e o modelo de domínio (`Money`, `Wallet`, ledger, transações, política de referência, hash do payload, eventos, inbox e outbox), os mappers e as funções de apoio da persistência, além do `src/architecture.spec.ts`, que confere as fronteiras de import do domínio, da persistência e de `src/database`.

Integração, contra PostgreSQL e SQS reais em containers:

```bash
bun run infra:up
cp .env.example .env
bun run setup
bun run test:integration
```

Os testes de integração usam as portas publicadas do Compose (`POSTGRES_HOST_PORT` e `SQS_HOST_PORT`, se definidas). Os testes do emulador SQS criam filas temporárias com nome único e as removem ao final. Os de persistência criam um banco próprio para cada arquivo de teste (`wagering_test_...`), aplicam as migrations nele e o apagam no fim, então o usuário do banco precisa poder criar bancos (o do Compose pode) e o banco `wagering` não é alterado por eles.

## Variáveis de ambiente

Todas são obrigatórias. Uma configuração inválida ou ausente interrompe a inicialização com um único erro listando cada variável problemática e o motivo, sem exibir valores.

| Variável                | Descrição                                                       | Valor local (`.env.example`)  |
| ----------------------- | --------------------------------------------------------------- | ----------------------------- |
| `NODE_ENV`              | `development`, `test` ou `production`.                          | `development`                 |
| `PORT`                  | Porta HTTP da aplicação.                                        | `3000`                        |
| `LOG_LEVEL`             | `fatal`, `error`, `warn`, `info`, `debug`, `trace` ou `silent`. | `info`                        |
| `SERVICE_NAME`          | Valor do campo `service` nos logs.                              | `wagering-processor`          |
| `DATABASE_HOST`         | Host do PostgreSQL.                                             | `localhost`                   |
| `DATABASE_PORT`         | Porta do PostgreSQL.                                            | `5432`                        |
| `DATABASE_NAME`         | Nome do banco.                                                  | `wagering`                    |
| `DATABASE_USER`         | Usuário do banco.                                               | `wagering`                    |
| `DATABASE_PASSWORD`     | Senha do banco.                                                 | `wagering`                    |
| `AWS_REGION`            | Região usada pelo cliente SQS.                                  | `us-east-1`                   |
| `AWS_ACCESS_KEY_ID`     | Credencial (qualquer valor no emulador).                        | `test`                        |
| `AWS_SECRET_ACCESS_KEY` | Credencial (qualquer valor no emulador).                        | `test`                        |
| `SQS_ENDPOINT`          | URL do SQS (emulador).                                          | `http://localhost:4566`       |
| `SQS_WAGER_QUEUE_NAME`  | Nome da fila FIFO principal.                                    | `wager-transactions.fifo`     |
| `SQS_WAGER_DLQ_NAME`    | Nome da fila FIFO de dead letter.                               | `wager-transactions-dlq.fifo` |
| `SQS_MAX_RECEIVE_COUNT` | Recebimentos antes de a mensagem ir para a DLQ (de 1 a 1000).   | `5`                           |

## Estrutura de pastas

```
src/
  main.ts                    bootstrap da aplicação
  app.module.ts
  config/                    schema zod das variáveis de ambiente e módulo de configuração
  database/                  configuração do MikroORM, módulo, executor de transações, erros de persistência e CLI de migrations
  messaging/sqs/             cliente SQS, módulo e criação idempotente das filas
  messaging/domain/          InboxMessage, OutboxMessage e as portas dos repositórios de inbox e outbox
  messaging/infrastructure/  registros, mappers e repositórios MikroORM da inbox e da outbox
  shared/                    Money, erros de domínio, backoff, JSON canônico, envelope de eventos, portas Clock, IdGenerator e TransactionRunner
  wallet/domain/             Wallet, lançamento do ledger, evento WalletBalanceChanged e as portas WalletRepository e LedgerReader
  wallet/infrastructure/     registros, mappers, repositório e leitor do ledger (MikroORM)
  wagering/domain/           WagerTransaction, política de referência, códigos de falha, eventos e a porta WagerTransactionRepository
  wagering/infrastructure/   registro, mapper e repositório de transações (MikroORM)
  wagering/application/      cálculo do hash do payload
  architecture.spec.ts       confere as fronteiras de import das pastas de domínio, de persistência e de database
  observability/
    logging/                 pino, adaptador de logger do Nest, correlation id, middleware HTTP
    health/                  endpoints /health/live e /health/ready
migrations/                  migrations escritas à mão em SQL (up e down)
test/integration/            testes contra PostgreSQL e SQS reais
docs/CHALLENGE.md            enunciado do desafio
Dockerfile, docker-compose.yml, biome.json, tsconfig.json, .env.example
.github/workflows/ci.yml     lint, typecheck, testes unitários e de integração
```
