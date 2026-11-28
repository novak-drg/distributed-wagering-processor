# Wagering Processor

Processador distribuído de apostas (wagering), construído para o desafio técnico de Backend da Jungle Gaming. O enunciado completo está em [`docs/CHALLENGE.md`](docs/CHALLENGE.md).

O repositório contém:

- a aplicação NestJS: configuração validada, logs estruturados, health checks, migrations reversíveis, Docker Compose e CI;
- o modelo de domínio, a persistência (PostgreSQL, repositórios e estratégia transacional) e a API HTTP: carteiras, transações com `Idempotency-Key`, ledger e reconciliação;
- a mensageria: um consumidor da fila SQS de transações, um publisher da outbox para a fila de eventos e um worker que reprocessa as transações que esperam uma referência. Os três rodam em toda instância, junto com a API;
- o ledger de partidas dobradas: todo movimento de carteira tem uma contrapartida em uma conta do sistema, e o banco recusa o `COMMIT` de um movimento sem ela (`bun run ledger:check` confere os livros);
- a observabilidade: logs em JSON, `GET /metrics` no formato do Prometheus e health checks de liveness e readiness;
- a correção com várias instâncias, provada com processos de verdade: três instâncias sobre o mesmo banco e as mesmas filas, um processo morto por `SIGKILL` depois do commit e antes do ack, o publisher da outbox morto, o reinício com consistência final e, no Linux, o `SIGTERM` real (`bun run test:processes`);
- três diferenciais opcionais: teste de carga (`bun run test:load`), OpenTelemetry com dashboard (profile `observability`) e autenticação por Keycloak (profile `auth`). Os dois profiles não mudam o `docker compose up` padrão, que sobe a API aberta e sem tracing.

As decisões técnicas, as alternativas descartadas e as limitações estão em [`ARCHITECTURE.md`](ARCHITECTURE.md). Para saber o que é o núcleo que o enunciado exige e o que é opcional, veja o mapa no começo dele, em "Núcleo obrigatório e partes opcionais".

## Pré-requisitos

- Docker com Compose v2.
- Bun 1.4.x, apenas para rodar lint, typecheck, testes, o teste de carga e as ferramentas (`sqs:send-example`, `ledger:check`, `dlq:redrive`, `auth:token`) no host. Rode `bun install --frozen-lockfile` uma vez depois do clone.

## Como subir

```bash
docker compose up -d --build --wait
```

Use sempre `--build`. A imagem `wagering-app:local` é construída a partir do código local, e sem `--build` o Compose reaproveita uma imagem com essa etiqueta que já exista na máquina, mesmo de uma versão anterior do código.

Numa máquina sem as imagens, o primeiro `up --build` baixa as imagens base (Bun, PostgreSQL e MiniStack); a duração depende da rede.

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

O prefixo de cada linha é o nome do serviço mais o índice da réplica: `app-1`, `app-2-1` e `app-3-1`.

Para derrubar, use o mesmo profile; sem ele, as réplicas continuam de pé:

```bash
docker compose --profile replicas down
```

Esse comando derruba **o projeto inteiro** (PostgreSQL, SQS e as três instâncias), não só as réplicas. Os volumes continuam; só `docker compose down -v` os apaga.

O `docker compose up` sem o profile continua subindo só uma instância (`app`). Por que um profile e não `--scale`, e o que os testes provam com várias instâncias, está em "Várias instâncias e falhas, com processos" em [`ARCHITECTURE.md`](ARCHITECTURE.md).

### Se o emulador SQS reiniciar

O MiniStack só grava o estado das filas quando recebe o desligamento gracioso. Depois de `docker compose stop sqs` e `start` (ou `restart`) as filas voltam. Um `kill`, a queda do Docker Desktop ou um reboot perdem as filas criadas desde a última parada graciosa: o mesmo acontece se uma conexão de long poll aberta na hora da parada fizer o Docker estourar o prazo e matar o processo. Por isso o serviço `sqs` tem `stop_grace_period: 45s` no `docker-compose.yml`, em vez dos 10 s padrão do `docker stop`.

O sintoma é `GET /health/ready` respondendo `503` com `"sqs":"down"` (falta uma das três filas). Para recriar as filas, rode o job `setup` de novo, que é idempotente (aplica migrations pendentes e cria ou converge as filas):

```bash
docker compose run --rm setup
```

Depois disso o readiness volta a `200` sem reiniciar a aplicação.

Aviso para demonstrações longas: a fila `wager-events.fifo` não tem consumidor neste projeto, então ela cresce. O emulador reconstrói o cache de deduplicação FIFO das mensagens enviadas nos últimos 5 minutos a cada envio, e os envios ficam mais lentos. Recriar o ambiente (`docker compose down -v` e `docker compose up -d --build --wait`) zera isso.

## Como verificar

```bash
curl -i http://localhost:3000/health/live
# 200  {"status":"ok"}

curl -i http://localhost:3000/health/ready
# 200  {"status":"ok","checks":{"postgres":"up","sqs":"up"}}
```

Se PostgreSQL ou SQS estiver indisponível (ou se faltar uma das três filas), `/health/ready` responde `503` com `{"status":"unavailable","checks":{...}}`, marcando como `down` a dependência que falhou. A aplicação continua de pé e `/health/live` segue respondendo `200`. Durante o encerramento (`SIGTERM`), `/health/ready` responde `503` com `shutting_down`, para o balanceador tirar a instância de circulação antes de ela fechar.

Toda resposta traz o header `x-correlation-id` (o valor recebido na requisição, ou um UUID gerado). O mesmo valor aparece em todas as linhas de log da requisição.

### Métricas

```bash
curl -s http://localhost:3000/metrics
```

`GET /metrics` responde no formato de texto do Prometheus, sem autenticação (como os health checks): os rótulos são sempre enumerações (status, motivo, nome de fila), nunca ids, valores ou dados de jogador. Cada instância responde pelas próprias métricas, então com as réplicas de pé consulte `localhost:3000`, `3001` e `3002`. Tempos estão em segundos.

| Pergunta do enunciado (seção 12) | Métrica                                                                                                                          |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Transações por status            | `wager_transactions_total{status,replay}`                                                                                        |
| Duplicatas detectadas            | `duplicate_deliveries_total` (fila), `wager_transactions_total{replay="true"}` (HTTP), `idempotency_conflicts_total`             |
| Retries                          | `queue_message_retries_total`, `outbox_publish_retries_total`, `pending_reference_retries_total`                                 |
| Mensagens em DLQ                 | `queue_messages_dead_lettered_total` e o gauge `sqs_queue_messages{queue="wager-transactions-dlq.fifo",state="visible"}`         |
| Conflitos de lock                | `wallet_lock_wait_seconds` (histograma), `transient_failures_total{reason="LOCK_TIMEOUT"}`, `DEADLOCK` e `SERIALIZATION_FAILURE` |
| Outbox lag                       | `outbox_publish_lag_seconds` (histograma), `outbox_pending_messages` e `outbox_oldest_pending_age_seconds`                       |
| Latência de processamento        | `wager_transaction_processing_seconds` e `queue_message_handling_seconds` (histogramas)                                          |

Contadores e histogramas são por instância: some entre as instâncias (`sum`). Os gauges (`outbox_*`, `sqs_queue_messages`, `wager_transactions_pending_reference`) são lidos do banco e das filas no momento da raspagem, então toda instância devolve o mesmo valor: agregue com `max`, nunca com `sum`. `metrics_source_up{source="postgres"|"sqs"}` vale `0` quando a leitura de uma fonte falhou ou passou do prazo (os gauges dela saem da resposta, e a raspagem não falha por isso). Um trecho da resposta, com o sistema parado (a resposta real traz mais linhas, como `state="in_flight"` para cada fila):

```text
outbox_pending_messages 0
outbox_oldest_pending_age_seconds 0
sqs_queue_messages{queue="wager-transactions.fifo",state="visible"} 0
sqs_queue_messages{queue="wager-transactions-dlq.fifo",state="visible"} 0
sqs_queue_messages{queue="wager-events.fifo",state="visible"} 0
metrics_source_up{source="postgres"} 1
metrics_source_up{source="sqs"} 1
```

O catálogo completo (buckets, escopo por instância, consultas para somar entre instâncias) e a política de logs estão em "Logs e métricas" em [`ARCHITECTURE.md`](ARCHITECTURE.md). Para ver o painel pronto, use o profile `observability` (abaixo).

### Livros de partidas dobradas

```bash
docker compose exec app bun run ledger:check
# $ bun run src/tools/check-ledger.ts
# {"balanced":true,"unbalancedEntries":0,"currencies":[]}
```

O `docker compose exec app bun run ...` imprime, antes do JSON, uma linha `$ bun run src/tools/...` com o comando que o Bun executa. Isso vale para todo comando desse tipo neste README; para ficar só com o JSON, use `bun run --silent`.

No host, crie o `.env` antes (`cp .env.example .env`, como o `setup`). Sem ele, o comando sai com `2` e um `ConfigError` que lista as variáveis ausentes:

```bash
cp .env.example .env
bun run ledger:check
```

O comando lê o ledger inteiro e confere, por moeda, que as duas pontas somam zero, que o saldo gravado de cada carteira bate com os lançamentos dela (`divergentWallets`) e que todo lançamento de carteira tem a contrapartida que o cancela (`unbalancedEntries`). Imprime uma linha de JSON só com totais por moeda e conta, nunca carteira ou jogador. Códigos de saída:

| Código | Significado                                                                                                             |
| ------ | ----------------------------------------------------------------------------------------------------------------------- |
| `0`    | livros equilibrados                                                                                                     |
| `1`    | livros desequilibrados (a linha de JSON diz onde)                                                                       |
| `2`    | o comando não conseguiu ler: banco fora, prazo estourado (5 s para conectar, 30 s na consulta) ou configuração inválida |

Dentro do container o comando usa o ambiente que o Compose já define. O exemplo acima, de livros vazios, foi gerado num banco recém-migrado.

## Ver a fila funcionando

`bun run sqs:send-example` envia para a fila `wager-transactions.fifo` uma mensagem `WagerTransactionRequested`, como um provedor de jogos faria. Com a aplicação de pé (`docker compose up -d --build --wait`):

**1. Abra uma carteira** pela API:

```bash
curl -s -X POST http://localhost:3000/wallets -H 'content-type: application/json' \
  -d '{"playerId":"01a21bf3-3c06-707e-a1ce-84da5368bd3d","initialBalance":{"amount":"1000.00","currency":"BRL"}}'
# {"id":"01a21bf3-3c3b-7107-83a9-6fac86d86972","playerId":"01a21bf3-3c06-707e-a1ce-84da5368bd3d","balance":{"amount":"1000.00","currency":"BRL"},"version":1}
```

Para repetir a demonstração sem `docker compose down -v`, use outro `playerId` ou recrie o ambiente: o volume do banco sobrevive a `docker compose down`, e a carteira do mesmo `playerId` responde `409 WALLET_ALREADY_EXISTS`. Sem o `id` da carteira na resposta, o `sqs:send-example` falha com `Option '--wallet' argument is ambiguous`.

**2. Envie uma aposta de 25.00 pela fila**, com o `id` e o `playerId` da resposta. O jeito mais curto roda a ferramenta dentro do container, que já tem as dependências e o ambiente:

```bash
docker compose exec app bun run sqs:send-example -- --wallet 01a21bf3-3c3b-7107-83a9-6fac86d86972 --player 01a21bf3-3c06-707e-a1ce-84da5368bd3d --external demo-bet-1
# {"messageId":"01a21bf3-47ed-7196-bad5-19eb4e188fd3","brokerMessageId":"520210a5-9a7a-48d1-b613-8400dbae8047","externalTransactionId":"demo-bet-1","correlationId":"c517bb19-0d5a-4437-971b-878ef72d969d"}
```

Em vez do comando acima, também dá para rodar a ferramenta no host (use um bloco ou o outro, não os dois). Instale as dependências e crie o `.env` antes (uma vez); sem o `.env`, o script termina com um erro de configuração que lista as variáveis ausentes:

```bash
bun install --frozen-lockfile
cp .env.example .env
bun run sqs:send-example -- --wallet 01a21bf3-3c3b-7107-83a9-6fac86d86972 --player 01a21bf3-3c06-707e-a1ce-84da5368bd3d --external demo-bet-1
```

Os dois blocos usam o mesmo `externalTransactionId` (`demo-bet-1`). Se você rodar os dois, a segunda mensagem sai com outro `messageId` e a mesma idempotency key (`provider-a:demo-bet-1`), então é tratada como repetição idempotente: não cria outra transação nem debita de novo. Para enviar uma aposta nova, troque o valor de `--external`.

O `.env.example` traz `AUTH_MODE=anonymous`, o modo do `docker compose up` padrão. A ferramenta fala direto com a fila, então não precisa de token mesmo com o profile `auth` de pé.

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
docker compose exec app bun run sqs:send-example -- --wallet 01a21bf3-3c3b-7107-83a9-6fac86d86972 --player 01a21bf3-3c06-707e-a1ce-84da5368bd3d --external demo-bet-2 --repeat 3
# três linhas JSON, as três com o mesmo "messageId"

docker compose logs app | grep '"externalTransactionId":"demo-bet-2"' | grep -o '"outcome":"[A-Z_]*"'
# "outcome":"RESULT"
# "outcome":"DUPLICATE_DELIVERY"
# "outcome":"DUPLICATE_DELIVERY"
```

Há uma transação só para `demo-bet-2` e o saldo caiu uma vez (para `950.00`). As duas cópias a mais receberam ack como `DUPLICATE_DELIVERY` e não mudaram nada.

**6. Confira os livros.** Com as duas apostas aplicadas, `docker compose exec app bun run ledger:check` sai com código `0`.

Opções de `sqs:send-example`: `--wallet` e `--player` são obrigatórios; `--kind` (`BET`, `WIN`, `LOSS`, `REFUND` ou `ROLLBACK`, padrão `BET`), `--amount` (padrão `25.00`), `--currency` (padrão `BRL`), `--provider` (padrão `provider-a`), `--external` (padrão `demo-<uuid>`), `--reference` (o `externalTransactionId` da transação referenciada), `--round`, `--game` e `--repeat` (de 1 a 10, padrão 1). A `idempotencyKey` é `{provider}:{external}`. Uma opção desconhecida é recusada. Para ver o worker de referências, envie primeiro um reembolso de uma aposta que ainda não chegou (`--kind REFUND --external demo-refund-1 --reference demo-late-bet`): o `GET` da transação responde `PENDING_REFERENCE`. Depois envie a aposta (`--external demo-late-bet`): na tentativa seguinte do worker (segundos), o reembolso passa a `PROCESSED`. Se a aposta nunca chegar, a transação é rejeitada com `REFERENCE_NOT_FOUND` depois de cerca de 18,5 minutos. As linhas `pending reference handled` dessa transação saem com o mesmo `correlationId` que a ferramenta imprimiu ao enviar o reembolso.

**7. Devolva as mensagens da DLQ.** Uma mensagem vai para a DLQ (`wager-transactions-dlq.fifo`) quando o consumidor a recusa de vez, como uma aposta para uma carteira que não existe (`WALLET_NOT_FOUND`), ou quando ela esgota as tentativas por falhas transitórias, como numa queda longa do banco. Para ver o comando funcionar sem derrubar o banco, ponha uma mensagem na DLQ com uma aposta para uma carteira que não existe (qualquer UUID no formato serve):

```bash
docker compose exec app bun run sqs:send-example -- --wallet 01a22042-0000-7000-8000-000000000001 --player 01a21bf3-3c06-707e-a1ce-84da5368bd3d --external demo-dlq-1
```

Em poucos segundos a mensagem está na DLQ (`sqs_queue_messages{queue="wager-transactions-dlq.fifo",state="visible"}` vale 1 em `/metrics`). Com a DLQ vazia, o comando abaixo imprime `{"moved":0,"reasons":{}}`; com essa mensagem nela:

```bash
docker compose exec app bun run --silent dlq:redrive -- --limit 10
# {"moved":1,"reasons":{"WALLET_NOT_FOUND":1}}
```

A ferramenta move no máximo `--limit` mensagens (padrão 10), e nunca mais do que a DLQ tinha no começo. Ela não escolhe por motivo: como a carteira continua sem existir, o erro é permanente, e o consumidor manda a mensagem de volta à DLQ (`queue_messages_dead_lettered_total{reason="WALLET_NOT_FOUND"}` sobe). O caso em que o redrive resolve é o de uma mensagem que esgotou as tentativas por falha transitória (o banco fora do ar durante todo o limite, cerca de 8,5 minutos): corrigida a causa, o consumidor a aplica uma vez só, e a saída mostra `"RETRIES_EXHAUSTED":1`. A saída é uma linha JSON, sem corpo, key, valor nem jogador; o código de saída é `0` (terminou), `1` (falhou) ou `2` (argumento ou configuração inválidos). O que a ferramenta garante e o que não garante está em "Devolver mensagens da DLQ" em [`ARCHITECTURE.md`](ARCHITECTURE.md).

**Reversão de uma aposta já liquidada.** Devolver (`REFUND`) uma aposta que já tem prêmio (`WIN`) pagaria a rodada duas vezes, o prêmio e a aposta, então a API rejeita o reembolso. Para corrigir, desfaça o prêmio com um `ROLLBACK` da `WIN` e reembolse depois. A regra e o que continua aceito estão em "Reversão de uma `BET` liquidada" em [`ARCHITECTURE.md`](ARCHITECTURE.md). O exemplo usa a carteira do passo 1 (troque o `walletId` pelo `id` da sua); cada transação tem a sua `Idempotency-Key` e o seu `externalTransactionId`, e o corpo aponta a transação revertida em `referenceExternalTransactionId`:

```bash
# BET de 25.00
curl -s -w '\nHTTP %{http_code}\n' -X POST http://localhost:3000/wagering/transactions -H 'content-type: application/json' -H 'Idempotency-Key: provider-a:rev-bet-1' \
  -d '{"providerId":"provider-a","externalTransactionId":"rev-bet-1","playerId":"01a21bf3-3c06-707e-a1ce-84da5368bd3d","walletId":"01a21bf3-3c3b-7107-83a9-6fac86d86972","roundId":"rev-round-1","gameId":"game-1","kind":"BET","money":{"amount":"25.00","currency":"BRL"}}'
# HTTP 200, PROCESSED, saldo 25.00 abaixo do de antes

# WIN de 50.00 sobre a BET
curl -s -w '\nHTTP %{http_code}\n' -X POST http://localhost:3000/wagering/transactions -H 'content-type: application/json' -H 'Idempotency-Key: provider-a:rev-win-1' \
  -d '{"providerId":"provider-a","externalTransactionId":"rev-win-1","playerId":"01a21bf3-3c06-707e-a1ce-84da5368bd3d","walletId":"01a21bf3-3c3b-7107-83a9-6fac86d86972","roundId":"rev-round-1","gameId":"game-1","kind":"WIN","money":{"amount":"50.00","currency":"BRL"},"referenceExternalTransactionId":"rev-bet-1"}'
# HTTP 200, PROCESSED, saldo 25.00 acima do de antes

# REFUND da BET, com a WIN de pé
curl -s -w '\nHTTP %{http_code}\n' -X POST http://localhost:3000/wagering/transactions -H 'content-type: application/json' -H 'Idempotency-Key: provider-a:rev-refund-1' \
  -d '{"providerId":"provider-a","externalTransactionId":"rev-refund-1","playerId":"01a21bf3-3c06-707e-a1ce-84da5368bd3d","walletId":"01a21bf3-3c3b-7107-83a9-6fac86d86972","roundId":"rev-round-1","gameId":"game-1","kind":"REFUND","money":{"amount":"25.00","currency":"BRL"},"referenceExternalTransactionId":"rev-bet-1"}'
# HTTP 422, "status":"REJECTED", "failureCode":"REFERENCE_ALREADY_SETTLED", saldo inalterado

# ROLLBACK da WIN
curl -s -w '\nHTTP %{http_code}\n' -X POST http://localhost:3000/wagering/transactions -H 'content-type: application/json' -H 'Idempotency-Key: provider-a:rev-rollback-1' \
  -d '{"providerId":"provider-a","externalTransactionId":"rev-rollback-1","playerId":"01a21bf3-3c06-707e-a1ce-84da5368bd3d","walletId":"01a21bf3-3c3b-7107-83a9-6fac86d86972","roundId":"rev-round-1","gameId":"game-1","kind":"ROLLBACK","money":{"amount":"50.00","currency":"BRL"},"referenceExternalTransactionId":"rev-win-1"}'
# HTTP 200, PROCESSED, saldo 25.00 abaixo do de antes (só a BET continua debitada)

# REFUND da BET de novo, com um externalTransactionId e uma Idempotency-Key novos
curl -s -w '\nHTTP %{http_code}\n' -X POST http://localhost:3000/wagering/transactions -H 'content-type: application/json' -H 'Idempotency-Key: provider-a:rev-refund-2' \
  -d '{"providerId":"provider-a","externalTransactionId":"rev-refund-2","playerId":"01a21bf3-3c06-707e-a1ce-84da5368bd3d","walletId":"01a21bf3-3c3b-7107-83a9-6fac86d86972","roundId":"rev-round-1","gameId":"game-1","kind":"REFUND","money":{"amount":"25.00","currency":"BRL"},"referenceExternalTransactionId":"rev-bet-1"}'
# HTTP 200, PROCESSED, saldo igual ao de antes da BET
```

A rejeição fica gravada como qualquer outra, sem mover saldo. Repetir o `REFUND` rejeitado com a mesma `Idempotency-Key` devolve a mesma rejeição; por isso o segundo reembolso usa uma key nova.

**Reconciliação da carteira.** Com a carteira do passo 1 já movimentada, `POST /wallets/:walletId/reconciliation` confere o saldo gravado contra o saldo reconstruído pelo ledger. Depois dos passos 1 a 5 e da cadeia acima, o saldo é `950.00` e a carteira tem 7 lançamentos (a abertura, as duas apostas da fila e as quatro transações da cadeia que moveram saldo; a rejeitada não move):

```bash
curl -s -X POST http://localhost:3000/wallets/01a21bf3-3c3b-7107-83a9-6fac86d86972/reconciliation
# {"walletId":"01a21bf3-3c3b-7107-83a9-6fac86d86972","storedBalance":{"amount":"950.00","currency":"BRL"},"calculatedBalance":{"amount":"950.00","currency":"BRL"},"difference":{"amount":"0.00","currency":"BRL"},"consistent":true,"checkedEntries":7,"unbalancedEntries":0}
```

Uma divergência é sinalizada na resposta (`consistent: false`), logada e contada em métrica, e nunca é corrigida. A regra completa está em "Reconciliação por carteira" em [`ARCHITECTURE.md`](ARCHITECTURE.md).

## Autenticação com Keycloak (profile `auth`)

Por padrão a API é aberta (`AUTH_MODE=anonymous`). Com o profile `auth`, a aplicação valida tokens de acesso emitidos por um Keycloak local (`AUTH_MODE=oidc`). O enunciado (seção 2) deixa a autenticação a critério do candidato e manda integrar um provedor de identidade em vez de escrever autenticação própria. Cada provedor de jogos é um cliente confidencial do realm `wagering` e pede o token por credenciais de cliente (`client_credentials`); o token carrega a claim `provider_id`, que o controle de acesso usa. Os clientes do realm importado são `provider-a` e `provider-b`, com os segredos de desenvolvimento `provider-a-local-secret` e `provider-b-local-secret` (só para uso local).

```bash
bun run auth:up
```

O script roda `AUTH_MODE=oidc docker compose --profile auth up -d --build --wait`: sobe o Keycloak em `http://localhost:8080` (a primeira subida leva cerca de 25 a 30 s, com a imagem já baixada) e recria a aplicação em modo `oidc`. A porta do host se troca com `KEYCLOAK_HOST_PORT`. Para pegar um token e chamar a API:

```bash
TOKEN=$(bun run --silent auth:token -- --client provider-a)

curl -s -X POST http://localhost:3000/wallets -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"playerId":"01a21bf3-3c06-707e-a1ce-84da5368bd40","initialBalance":{"amount":"100.00","currency":"BRL"}}'
# 201, com o "id" da carteira

curl -s -X POST http://localhost:3000/wagering/transactions -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -H 'Idempotency-Key: provider-a:tx-1' \
  -d '{"providerId":"provider-a","externalTransactionId":"tx-1","playerId":"01a21bf3-3c06-707e-a1ce-84da5368bd40","walletId":"<id da carteira>","roundId":"round-1","gameId":"game-1","kind":"BET","money":{"amount":"25.00","currency":"BRL"}}'
# 200 com "status":"PROCESSED"
```

O `playerId` acima não é o da demonstração da fila (`...bd3d`): o volume do banco sobrevive a `docker compose down` e a `bun run auth:down`, e um `playerId` que já tem carteira responde `409 WALLET_ALREADY_EXISTS` (e o `id` sai vazio). Para repetir o exemplo, use um `playerId` novo ou recrie o ambiente com `docker compose down -v`.

`auth:token` imprime só o `access_token` (o segredo padrão é `<client>-local-secret`; `--secret` e `--url` trocam o segredo e o endereço). O token vale 5 minutos. No PowerShell: `$TOKEN = bun run --silent auth:token -- --client provider-a` e `curl.exe -H "authorization: Bearer $TOKEN"`.

O que cada pedido devolve com o profile de pé (`<id>` é o da carteira, `tx-1` a transação acima):

| Pedido                                                                                                        | Resposta                                                                                  |
| ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `GET /health/live`, `GET /health/ready`, `GET /metrics`, sem token                                            | `200` (rotas abertas)                                                                     |
| `GET /wallets/<id>` sem token, com token adulterado ou de outro realm                                         | `401 UNAUTHENTICATED`                                                                     |
| `GET /wallets/<id>` com o token de `provider-a`                                                               | `200`                                                                                     |
| `POST /wagering/transactions` com o token de `provider-b` e corpo de `provider-a`                             | `403 PROVIDER_ACCESS_DENIED`                                                              |
| `POST /wagering/transactions` com o token de `provider-a` e `Idempotency-Key: provider-b:tx-1`                | `400 INVALID_REQUEST`, campo `Idempotency-Key` (a key tem de começar por `<providerId>:`) |
| `GET /wagering/transactions/<id da transação>` com o token de `provider-b`                                    | `404` (igual ao de um id que não existe)                                                  |
| qualquer rota existente fora as abertas, com um token de claims válidas, o Keycloak fora e sem chave em cache | `503 TEMPORARILY_UNAVAILABLE`, `Retry-After: 1`                                           |

Os códigos acima foram conferidos contra o Keycloak real pelos testes de `test/keycloak` e `test/integration/api/oidc.test.ts`. Por desenho, a carteira é do jogador e qualquer provedor autenticado pode movimentá-la: a regra do enunciado é que o provedor só envie transações em nome próprio, e é isso que o `403` acima garante. As regras do token, o `401` contra o `503` e as limitações (sem revogação de token, Keycloak em modo de desenvolvimento com HTTP e segredos fixos) estão em "Autenticação" em [`ARCHITECTURE.md`](ARCHITECTURE.md).

**Como ver o `503`.** A aplicação guarda as chaves públicas do Keycloak em cache por 10 minutos, então um Keycloak que cai com a aplicação já aquecida não derruba os pedidos. O `503` só aparece com o cache vazio: pare o Keycloak e reinicie a aplicação, que perde o cache.

```bash
TOKEN=$(bun run --silent auth:token -- --client provider-a)
docker compose --profile auth stop keycloak
docker compose restart app
curl -s -i http://localhost:3000/wallets/<id> -H "authorization: Bearer $TOKEN"
# HTTP/1.1 503 ... Retry-After: 1
# {"code":"TEMPORARILY_UNAVAILABLE","message":"the service is temporarily unavailable; retry the same request with the same Idempotency-Key","correlationId":"..."}

curl -s -o /dev/null -w '%{http_code}\n' http://localhost:3000/health/ready
# 200 (o readiness não depende do Keycloak)

docker compose --profile auth start keycloak
# quando o Keycloak voltar (de 6 a 25 s), o mesmo GET passa a responder 200
```

Um token já vencido, de outra audiência ou de outro emissor recebe `401` mesmo com o Keycloak fora: a aplicação recusa pelas claims antes de buscar chaves.

Para conferir ponta a ponta contra o Keycloak real (a aplicação sobe dentro do teste, com um banco próprio):

```bash
bun run infra:up
docker compose --profile auth up -d --wait keycloak
bun run test:keycloak
```

Para desligar: `docker compose stop keycloak` para só o Keycloak, ou `bun run auth:down` (`docker compose --profile auth down`), que derruba **o projeto inteiro** (PostgreSQL, SQS e aplicação também, e as réplicas só se o profile `replicas` for citado). O volume do banco e o estado das filas continuam. Um `docker compose up -d --build --wait` sem o script recria a aplicação em modo anônimo.

## Observabilidade: Grafana, Prometheus e Tempo (profile `observability`)

O enunciado trata OpenTelemetry e dashboard como opcionais (seção 12). O profile `observability` sobe, ao lado da aplicação, um coletor OpenTelemetry, o Tempo (traces), o Prometheus (raspa o `/metrics` das instâncias) e o Grafana com um dashboard pronto. A aplicação só liga o rastreamento quando `OTEL_EXPORTER_OTLP_ENDPOINT` está definida; sem ela, nenhum span é criado e nada vai para a rede.

```bash
bun run observability:up
```

O script roda `OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318 docker compose --profile observability --profile replicas up -d --build --wait`: sobe as três instâncias da aplicação (`app`, `app-2` e `app-3`) com o tracing ligado, e o Prometheus raspa as três. Funciona igual no PowerShell, porque o Bun executa o script do `package.json`. Sem o script, no PowerShell: `$env:OTEL_EXPORTER_OTLP_ENDPOINT = 'http://otel-collector:4318'; docker compose --profile observability --profile replicas up -d --build --wait`. Com a autenticação, `AUTH_MODE=oidc` na frente e `--profile auth`.

| Serviço      | Endereço no host        | Para quê                                                      |
| ------------ | ----------------------- | ------------------------------------------------------------- |
| Grafana      | `http://localhost:3300` | dashboard `Wagering processor` (página inicial) e Explore     |
| Prometheus   | `http://localhost:9090` | consultas diretas às métricas                                 |
| Coletor OTLP | `http://localhost:4318` | recebe os traces (OTLP/HTTP); útil para `bun run dev` no host |
| Tempo        | sem porta no host       | lido pelo Grafana                                             |

As portas trocam com `GRAFANA_HOST_PORT` (3300), `PROMETHEUS_HOST_PORT` (9090) e `OTEL_COLLECTOR_HOST_PORT` (4318). O Grafana abre sem login (visualizador); para editar, `admin` / `admin`.

**Roteiro de demonstração:**

1. Abra `http://localhost:3300`. O dashboard mostra transações por segundo, latência, outbox lag, DLQ, conflitos de lock e retries; o painel "Instâncias raspadas" fica verde com as três instâncias e amarelo abaixo de três.
2. Abra uma carteira e mande uma aposta pela API, sem token (o modo do `docker compose up` padrão e deste profile). O `playerId` é outro, que ainda não tem carteira: o volume do banco sobrevive a `down`, e um `playerId` repetido responde `409 WALLET_ALREADY_EXISTS`. Troque `<id da carteira>` pelo `id` da primeira resposta:

   ```bash
   curl -s -X POST http://localhost:3000/wallets -H 'content-type: application/json' \
     -d '{"playerId":"01a21bf3-3c06-707e-a1ce-84da5368bd41","initialBalance":{"amount":"1000.00","currency":"BRL"}}'
   # 201, com o "id" da carteira

   curl -s -w '\nHTTP %{http_code}\n' -X POST http://localhost:3000/wagering/transactions -H 'content-type: application/json' \
     -H 'Idempotency-Key: provider-a:obs-bet-1' \
     -d '{"providerId":"provider-a","externalTransactionId":"obs-bet-1","playerId":"01a21bf3-3c06-707e-a1ce-84da5368bd41","walletId":"<id da carteira>","roundId":"obs-round-1","gameId":"game-1","kind":"BET","money":{"amount":"25.00","currency":"BRL"}}'
   # HTTP 200, "status":"PROCESSED", "idempotentReplay":false
   ```

   Repetir o mesmo comando (a mesma `Idempotency-Key`) devolve `"idempotentReplay":true` e não move o saldo. Para mais apostas, mude a `Idempotency-Key` e o `externalTransactionId` (`obs-bet-2`, `obs-bet-3`...). O dashboard passa a mostrar transações, latência e espera pela trava.
3. Mande uma mensagem pela fila: `docker compose exec app bun run sqs:send-example -- --wallet <id> --player <playerId>`. No Grafana, em Explore, escolha o datasource Tempo e busque por TraceQL: o trace começa em `SendMessage wager-transactions.fifo` (a ferramenta), continua em `process wager-transactions.fifo` (o consumidor, em qualquer instância), passa por `db transaction` com os statements e termina em `DeleteMessage`. A publicação dos eventos aparece em outro trace, `SendMessageBatch wager-events.fifo`.
4. Do log ao trace: `docker compose logs app | grep '"msg":"wager transaction handled"'`, copie o `traceId` da linha e cole na busca do Tempo.

Para provar que o profile funciona de ponta a ponta:

```bash
bun run observability:check
```

O comando fala só HTTP com as portas publicadas: confere o Grafana e exige todos os alvos do Prometheus no ar, gera uma aposta e uma mensagem com um `traceparent` conhecido, espera os traces no Tempo, confere que nem o jogador nem o valor aparecem nos traces das requisições HTTP, da fila e das publicações da outbox, e roda toda consulta do dashboard. Sai com `1` se alguma verificação falhar; `--skip-app` confere só o Grafana, os alvos e o dashboard, e `--token <jwt>` passa um token quando a autenticação está ligada.

`bun run observability:down` (`docker compose --profile observability --profile replicas down`) derruba **o projeto inteiro**, não só os quatro serviços do profile: PostgreSQL, SQS, aplicação e réplicas também. Os volumes continuam. Para parar só o profile: `docker compose --profile observability stop otel-collector tempo prometheus grafana`. Um `docker compose up` sem o script recria a aplicação **sem** tracing (a variável fica vazia); o resto do profile continua de pé e o dashboard de métricas continua funcionando, só os traces param.

O que o rastreamento cobre, o que nunca entra num span e as limitações (amostragem total, traces dos workers, Tempo e Prometheus sem persistência neste profile) estão em "Rastreamento (OpenTelemetry)" em [`ARCHITECTURE.md`](ARCHITECTURE.md).

## Teste de carga

O enunciado conta o teste de carga como diferencial (seção 14) e pede ambiente, metodologia, throughput, p50/p95/p99, taxa de erro, conflitos de concorrência e outbox lag, sem meta de requisições por segundo.

```bash
bun run infra:up              # PostgreSQL e MiniStack do Compose
bun run test:load -- --quick  # plano reduzido
bun run test:load             # plano padrão
```

Pré-requisitos: `bun install --frozen-lockfile` e PostgreSQL e MiniStack de pé (`bun run infra:up`, ou o `docker compose up` completo). O comando **sobe as próprias instâncias** da aplicação (de uma a três, como processos no host), sobre **um banco e três filas criados só para a execução**, e apaga tudo no fim. O banco `wagering` e as filas `wager-*.fifo` do Compose não recebem nenhuma linha. O usuário do banco precisa poder criar bancos (o do Compose pode).

Não rode junto com `bun run test:integration` nem com `bun run test:processes`: três instâncias abrem até 60 conexões e o PostgreSQL tem 100.

O plano padrão roda, para cada grupo de instâncias (uma e três), cinco cenários em laço fechado (cada cliente manda um pedido, espera a resposta e manda o próximo): carteiras distintas (vazão), uma carteira quente (disputa pela trava), uma carteira quente ao lado de carteiras frias (o efeito sobre as outras carteiras da instância), uma mistura com replays, conflitos de idempotência e reversão disputada, e a entrada pela fila. Cada bloco roda três repetições de 8 s de janela com 2 s de aquecimento. O `--quick` roda uma repetição de 4 s por bloco.

| Opção                                           | Efeito                                                          |
| ----------------------------------------------- | --------------------------------------------------------------- |
| `--quick`                                       | uma repetição, janela de 4 s, aquecimento de 2 s, 500 mensagens |
| `--scenarios distinct,hot,hot-cold,mixed,queue` | roda só os cenários listados                                    |
| `--instances 1,3`                               | grupos de instâncias (cada um de 1 a 3)                         |
| `--concurrency <n>`                             | clientes de cada bloco HTTP (de 1 a 64)                         |
| `--duration`, `--warmup`                        | janela medida e aquecimento, em segundos                        |
| `--repetitions`, `--messages`                   | repetições por bloco e mensagens por repetição da fila          |
| `--seed <n>`                                    | semente das escolhas do cenário misto                           |
| `--log-level info\|warn`                        | nível de log das instâncias (padrão `info`, o do Compose)       |
| `--out <pasta>`                                 | onde gravar o relatório (padrão `load-results`)                 |

Um argumento inválido lista todos os problemas e sai com código `2`, sem subir nada. Duração: o `--quick` completo (os cinco cenários, uma e três instâncias) levou 105 s numa medição, e leva mais com a máquina ocupada. O plano padrão, com três repetições de 10 s (janela e aquecimento) por bloco, levou 617 s (cerca de 10 minutos) na execução de referência descrita em [`docs/LOAD_TEST.md`](docs/LOAD_TEST.md); a maior parte é a espera pelo esvaziamento da outbox depois de cada repetição.

Cada execução grava `load-results/<data>-<id>/` (ignorada pelo git) com `report.md` (ambiente, metodologia, tabela-resumo e uma seção por bloco), `report.json` (os mesmos dados) e `instances/<nome>.log` (a saída de cada instância). No fim de cada repetição o comando espera o sistema ficar quieto e confere, no banco da execução: saldo igual ao ledger, cadeia de versões sem buraco, nenhum débito duplicado, nenhum saldo negativo, outbox publicada, livros de partidas dobradas fechados e o que cada cliente viu contra o que ficou gravado. O código de saída é `0` se tudo passou, `1` se alguma conferência falhou ou um bloco não rodou, `2` para argumento inválido e `130` se foi interrompido. A execução **nunca falha por ser lenta**: não há meta de desempenho, só de corretude.

Quanto o relatório diz, e o que ele não diz (o laço fechado esconde a sobrecarga que um sistema aberto sofreria; tudo roda na mesma máquina; o MiniStack não é o SQS), está em [`docs/LOAD_TEST.md`](docs/LOAD_TEST.md), com a execução de referência.

**Se a execução for interrompida e a limpeza não rodar.** `Ctrl+C` e `SIGTERM` apagam instâncias, filas e banco antes de sair; no console do Windows isso não foi verificado com um `Ctrl+C` real. No começo, o comando imprime o nome do banco (`run <id>: database wagering_test_...`) e o prefixo das filas do grupo. Para limpar à mão:

```bash
# bancos de execuções que não terminaram
docker compose exec postgres psql -U wagering -d postgres -Atc "select datname from pg_database where datname like 'wagering_test_%'"
docker compose exec postgres psql -U wagering -d postgres -c 'DROP DATABASE "wagering_test_<id>" WITH (FORCE)'

# filas de execuções que não terminaram (prefixo it-)
bun -e "import {SQSClient,ListQueuesCommand,DeleteQueueCommand} from '@aws-sdk/client-sqs'; const c=new SQSClient({region:'us-east-1',endpoint:'http://localhost:4566',credentials:{accessKeyId:'test',secretAccessKey:'test'}}); const {QueueUrls=[]}=await c.send(new ListQueuesCommand({QueueNamePrefix:'it-'})); for (const u of QueueUrls) await c.send(new DeleteQueueCommand({QueueUrl:u})); console.log('filas apagadas:', QueueUrls.length)"
```

Se instâncias da aplicação ficaram vivas (um processo `bun` com `instance-main` na linha de comando), encerre-as antes de apagar o banco; o `DROP DATABASE ... WITH (FORCE)` também derruba as sessões que sobraram. O segundo comando apaga todas as filas `it-*`, inclusive as de uma suíte de testes em andamento: não o rode durante `bun run test:integration`.

## Scripts

| Script                        | O que faz                                                                                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bun run start`               | Inicia a aplicação (`src/main.ts`).                                                                                                                    |
| `bun run dev`                 | Inicia a aplicação com `--watch`.                                                                                                                      |
| `bun run lint`                | Roda o Biome (lint e formatação) sem alterar arquivos.                                                                                                 |
| `bun run lint:fix`            | Roda o Biome aplicando as correções possíveis.                                                                                                         |
| `bun run format`              | Formata o código com o Biome.                                                                                                                          |
| `bun run typecheck`           | Verifica os tipos com `tsc --noEmit`.                                                                                                                  |
| `bun run test`                | Testes unitários (`src/**/*.spec.ts` e `test/load/**/*.spec.ts`), sem infraestrutura.                                                                  |
| `bun run test:integration`    | Testes de integração (`test/integration`), exigem a infraestrutura rodando.                                                                            |
| `bun run test:processes`      | Testes com processos de verdade (`test/processes`), exigem PostgreSQL e SQS rodando.                                                                   |
| `bun run test:keycloak`       | Testes ponta a ponta de autenticação (`test/keycloak`), exigem PostgreSQL, SQS e o Keycloak do profile `auth`.                                         |
| `bun run test:load`           | Teste de carga (ver "Teste de carga"); `-- --quick` roda o plano reduzido.                                                                             |
| `bun run check`               | Lint, typecheck e testes unitários em sequência.                                                                                                       |
| `bun run db:migrate`          | Aplica as migrations pendentes.                                                                                                                        |
| `bun run db:rollback`         | Reverte a última migration aplicada.                                                                                                                   |
| `bun run db:status`           | Lista migrations executadas e pendentes.                                                                                                               |
| `bun run sqs:bootstrap`       | Cria as três filas (transações, DLQ e eventos) ou converge os atributos das que existem (idempotente).                                                 |
| `bun run sqs:send-example`    | Envia uma mensagem de exemplo para a fila de transações (ver "Ver a fila funcionando").                                                                |
| `bun run ledger:check`        | Confere os livros de partidas dobradas; sai com `0`, `1` ou `2` (ver "Livros de partidas dobradas").                                                   |
| `bun run dlq:redrive`         | Devolve à fila de transações as mensagens da DLQ, na ordem dela; `-- --limit <n>` (padrão 10). Sai com `0`, `1` ou `2` (ver "Ver a fila funcionando"). |
| `bun run setup`               | `db:migrate` seguido de `sqs:bootstrap`.                                                                                                               |
| `bun run infra:up`            | Sobe só PostgreSQL e SQS via Compose.                                                                                                                  |
| `bun run infra:down`          | Derruba o Compose e remove os volumes.                                                                                                                 |
| `bun run auth:up`             | Sobe o Keycloak e a aplicação em modo `oidc` (profile `auth`).                                                                                         |
| `bun run auth:down`           | `docker compose --profile auth down`: derruba o projeto inteiro (ver "Autenticação com Keycloak").                                                     |
| `bun run auth:token`          | Imprime um token de acesso de um provedor do realm (`-- --client provider-a`).                                                                         |
| `bun run observability:up`    | Sobe três instâncias com tracing e o profile `observability` (Grafana, Prometheus, Tempo e coletor).                                                   |
| `bun run observability:down`  | Derruba o projeto inteiro, réplicas incluídas (ver "Observabilidade").                                                                                 |
| `bun run observability:check` | Confere o profile de ponta a ponta: Grafana, alvos, traces e consultas do dashboard.                                                                   |

Os scripts que rodam no host leem as variáveis de ambiente do processo (Bun carrega o `.env` automaticamente). Para uso local: `cp .env.example .env`. Sem o `.env`, o script termina com um erro de configuração que lista as variáveis ausentes.

## Testes

Unitários, sem Docker:

```bash
bun install --frozen-lockfile
bun run test
```

Eles cobrem a configuração, os health checks e o modelo de domínio (`Money`, `Wallet`, ledger, transações, política de referência, hash do payload, eventos, inbox e outbox), os mappers e as funções de apoio da persistência, os esquemas e apresentadores da API, o autenticador OIDC, a classificação das mensagens da fila, o consumidor, o publisher da outbox, o worker de referências, o laço dos workers e as ferramentas de exemplo e de redrive, o catálogo e a serialização das métricas, o rastreamento e as partes puras do teste de carga (estatística, laço fechado, relatório), além do `src/architecture.spec.ts`, que confere as fronteiras de import das camadas.

Os scripts de teste passam `--timeout` (10 s no `bun run test`, 60 s no `test:integration`, 120 s no `test:processes` e 60 s no `test:keycloak`), e o prazo vale também para os hooks. É nos scripts porque o `bunfig.toml` do Bun 1.4 não aceita prazo de teste. Um arquivo rodado direto, com `bun test <arquivo>`, usa o padrão de 5 s, salvo o que ele fixa com `setDefaultTimeout`.

Integração, contra PostgreSQL e SQS reais em containers:

```bash
bun run infra:up
cp .env.example .env
bun run setup
bun run test:integration
```

Os testes de integração usam as portas publicadas do Compose (`POSTGRES_HOST_PORT` e `SQS_HOST_PORT`, se definidas). Os testes de persistência, de casos de uso, de API e de mensageria criam um banco próprio para cada arquivo de teste (`wagering_test_...`), aplicam as migrations nele e o apagam no fim, então o usuário do banco precisa poder criar bancos (o do Compose pode) e o banco `wagering` não é alterado por eles. Os que usam o SQS criam filas próprias, com nome único, e as removem ao final: não tocam nas filas do projeto. Entre eles estão os de partidas dobradas (`test/integration/double-entry`: nenhum caminho de escrita deixa os livros abertos, também sob concorrência), os de `/metrics` e de logs (`test/integration/observability`), os de rastreamento (`test/integration/tracing`) e o do PostgreSQL caindo e voltando com os três workers rodando (`test/integration/workers`).

**Varredura de logs.** `bun run test:integration` e `bun run test:processes` carregam `test/integration/support/log-sweep.ts`: toda linha de log escrita durante a suíte é conferida no fim, e o resultado aparece como `log sweep: N lines checked, M leaks`. Um jogador, uma key, um valor ou um saldo de teste que apareça num log faz a suíte falhar.

Com processos de verdade, várias instâncias da aplicação sobre o mesmo banco e as mesmas filas:

```bash
bun run infra:up
bun run test:processes
```

Os testes de `test/processes` sobem a aplicação real em processos separados (três ao mesmo tempo, em vários cenários), matam processos com `SIGKILL` em pontos escolhidos (depois do commit e antes do ack, com o lote de eventos preso) e conferem que as carteiras terminam iguais ao ledger. Exigem só o PostgreSQL e o SQS do Compose no ar (`bun run infra:up`): cada arquivo cria o seu banco e as suas filas, como os de integração, e os apaga ao final. Não rode `bun run test:processes` junto com `bun run test:integration` na mesma máquina: três instâncias abrem até 60 conexões (20 de pool cada), o que, com as dos testes, fica perto do limite de 100 do PostgreSQL. A execução inteira leva cerca de 49 s no Windows, onde o resumo do Bun traz 23 testes em 7 arquivos: 18 passam e 5 são pulados (os de `SIGTERM` gracioso). No Linux (o CI) são 21 testes em 7 arquivos: 20 passam e 1 é pulado (o teste só do Windows, que confere que o `SIGTERM` ali não é gracioso).

O `SIGTERM` gracioso só é testado no Linux (o CI): no Windows o Bun encerra o processo filho na hora, e esses testes aparecem como pulados. Para ver o encerramento gracioso numa máquina Windows, use o Compose (`docker compose stop app`). Como cada teste funciona, o que prova e o que não cobre está em "Várias instâncias e falhas, com processos" em [`ARCHITECTURE.md`](ARCHITECTURE.md).

Contra o Keycloak real: `bun run test:keycloak` (ver "Autenticação com Keycloak"). Teste de carga: `bun run test:load` (ver "Teste de carga").

## Variáveis de ambiente

Todas são obrigatórias, exceto as marcadas como opcionais. Uma configuração inválida ou ausente interrompe a inicialização com um único erro listando cada variável problemática e o motivo, sem exibir valores.

| Variável                      | Descrição                                                                                                                                                              | Valor local (`.env.example`)  |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `NODE_ENV`                    | `development`, `test` ou `production`.                                                                                                                                 | `development`                 |
| `PORT`                        | Porta HTTP da aplicação.                                                                                                                                               | `3000`                        |
| `LOG_LEVEL`                   | `fatal`, `error`, `warn`, `info`, `debug`, `trace` ou `silent`.                                                                                                        | `info`                        |
| `SERVICE_NAME`                | Valor do campo `service` nos logs.                                                                                                                                     | `wagering-processor`          |
| `DATABASE_HOST`               | Host do PostgreSQL.                                                                                                                                                    | `localhost`                   |
| `DATABASE_PORT`               | Porta do PostgreSQL.                                                                                                                                                   | `5432`                        |
| `DATABASE_NAME`               | Nome do banco.                                                                                                                                                         | `wagering`                    |
| `DATABASE_USER`               | Usuário do banco.                                                                                                                                                      | `wagering`                    |
| `DATABASE_PASSWORD`           | Senha do banco.                                                                                                                                                        | `wagering`                    |
| `AWS_REGION`                  | Região usada pelo cliente SQS.                                                                                                                                         | `us-east-1`                   |
| `AWS_ACCESS_KEY_ID`           | Credencial (qualquer valor no emulador).                                                                                                                               | `test`                        |
| `AWS_SECRET_ACCESS_KEY`       | Credencial (qualquer valor no emulador).                                                                                                                               | `test`                        |
| `SQS_ENDPOINT`                | URL do SQS (emulador).                                                                                                                                                 | `http://localhost:4566`       |
| `SQS_WAGER_QUEUE_NAME`        | Nome da fila FIFO principal, de onde o consumidor lê as transações.                                                                                                    | `wager-transactions.fifo`     |
| `SQS_WAGER_DLQ_NAME`          | Nome da fila FIFO de dead letter.                                                                                                                                      | `wager-transactions-dlq.fifo` |
| `SQS_EVENTS_QUEUE_NAME`       | Nome da fila FIFO de eventos, para onde o publisher da outbox envia os eventos.                                                                                        | `wager-events.fifo`           |
| `SQS_MAX_RECEIVE_COUNT`       | Recebimentos antes de a mensagem ir para a DLQ (de 1 a 1000). O consumidor e a política de redrive da fila usam o mesmo limite.                                        | `10`                          |
| `AUTH_MODE`                   | `anonymous` (API aberta) ou `oidc` (valida o token de acesso). Sem valor padrão: uma API aberta tem de ser pedida. O Compose usa `anonymous` se não houver a variável. | `anonymous`                   |
| `OIDC_ISSUER`                 | Só com `AUTH_MODE=oidc`, obrigatória: o emissor (`iss`) dos tokens, URL `http` ou `https` sem credenciais.                                                             | (comentada)                   |
| `OIDC_AUDIENCE`               | Só com `AUTH_MODE=oidc`, obrigatória: a audiência (`aud`) que os tokens têm de trazer. No Compose, `wagering-api`.                                                     | (comentada)                   |
| `OIDC_JWKS_URL`               | Só com `AUTH_MODE=oidc`, obrigatória: de onde buscar as chaves públicas do provedor de identidade.                                                                     | (comentada)                   |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Opcional: URL base de um coletor OTLP/HTTP. Ausente ou vazia, o rastreamento fica desligado, sem custo. O `observability:up` define `http://otel-collector:4318`.      | (não definida)                |

Os nomes das três filas terminam em `.fifo`. Intervalos, lotes e prazos dos workers não são variáveis: são constantes do código (ver "Mensageria" em `ARCHITECTURE.md`).

Variáveis só do Compose (não da aplicação), com o valor padrão entre parênteses: `APP_HOST_PORT` (3000), `APP_2_HOST_PORT` (3001), `APP_3_HOST_PORT` (3002), `POSTGRES_HOST_PORT` (5432), `SQS_HOST_PORT` (4566), `KEYCLOAK_HOST_PORT` (8080), `GRAFANA_HOST_PORT` (3300), `PROMETHEUS_HOST_PORT` (9090) e `OTEL_COLLECTOR_HOST_PORT` (4318).

## Estrutura de pastas

```
src/
  main.ts                    bootstrap da aplicação
  app.module.ts
  config/                    schema zod das variáveis de ambiente e módulo de configuração
  database/                  configuração do MikroORM, módulo, executor de transações, erros de persistência, CLI de migrations e rastreamento dos statements
  http/                      corpo de erro, filtro de exceções, validação, cursor do ledger e autenticação (autenticador anônimo e OIDC)
  messaging/domain/          InboxMessage, OutboxMessage e as portas dos repositórios de inbox e outbox
  messaging/application/     tipos da mensagem da fila, portas do tratador e do publicador de eventos e o OutboxPublisher
  messaging/infrastructure/  registros, mappers e repositórios MikroORM da inbox e da outbox
  messaging/sqs/             cliente SQS, criação das filas, consumidor, cópia para a DLQ, publicador de eventos e rastreamento das chamadas
  shared/                    Money, erros de domínio, backoff, JSON canônico, envelope de eventos, safeErrorFields e as portas Clock, IdGenerator, TransactionRunner e Metrics
  platform/                  implementações de Clock, IdGenerator e Metrics (catálogo, serialização do Prometheus) e o laço de polling dos workers
  wallet/                    domain, application, http e infrastructure: carteira, ledger de partidas dobradas, abertura, consultas e reconciliação
  wagering/                  domain, application, http, messaging e infrastructure: transações, política de referência, casos de uso, entrada pela fila e worker de referências
  workers/                   opções e WorkersModule: inicia e para o consumidor, o publisher da outbox e o worker de referências
  tools/                     send-example-message, redrive-dlq, check-ledger, get-token e check-observability
  architecture.spec.ts       confere as fronteiras de import das camadas
  observability/
    logging/                 pino, adaptador de logger do Nest, correlation id, middleware HTTP
    health/                  endpoints /health/live e /health/ready
    metrics/                 endpoint /metrics e os gauges lidos do banco e das filas
    tracing/                 OpenTelemetry (desligado sem OTEL_EXPORTER_OTLP_ENDPOINT)
migrations/                  migrations escritas à mão em SQL (up e down)
infra/keycloak/              realm importado pelo profile auth
infra/observability/         coletor, Tempo, Prometheus, Grafana e o dashboard do profile observability
test/integration/            testes contra PostgreSQL e SQS reais
test/processes/              testes com várias instâncias da aplicação em processos separados, mortes por SIGKILL e SIGTERM real
test/keycloak/               testes ponta a ponta contra o Keycloak real
test/load/                   teste de carga (cenários, laço fechado, verificador e relatório)
docs/CHALLENGE.md            enunciado do desafio
docs/LOAD_TEST.md            análise do teste de carga e a execução de referência
Dockerfile, docker-compose.yml, biome.json, tsconfig.json, .env.example
.github/workflows/ci.yml     lint, typecheck, testes unitários, de integração, de processos e do Keycloak, e as réplicas do Compose
```
