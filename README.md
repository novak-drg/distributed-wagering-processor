# Wagering Processor

Processador distribuído de apostas, feito para o desafio técnico de Backend da Jungle Gaming ([`docs/CHALLENGE.md`](docs/CHALLENGE.md)): carteiras com saldo e ledger, transações de provedores de jogos pela API HTTP (com `Idempotency-Key`) e pela fila SQS, outbox transacional e um worker para as transações que chegam antes da que referenciam. Cada instância roda a API e os três workers, e várias instâncias dividem o mesmo PostgreSQL e as mesmas filas.

As decisões, os trade-offs e as limitações estão em [`ARCHITECTURE.md`](ARCHITECTURE.md); o detalhe de cada parte, em [`docs/architecture/`](docs/architecture/); a análise do teste de carga, em [`docs/LOAD_TEST.md`](docs/LOAD_TEST.md).

## Pré-requisitos

- Docker com Compose v2. É tudo o que o caminho principal (subir e os exemplos com `curl`) precisa.
- Bun 1.4.x, só para rodar no host os testes, o lint e as ferramentas. Depois do clone: `bun install --frozen-lockfile`.
- Os exemplos são para bash. No Windows, use o Git Bash: no Windows PowerShell, `curl` é outro comando e, mesmo com `curl.exe`, o corpo `-d '{...}'` chega sem as aspas (`400 MALFORMED_JSON`). Os comandos que têm variante para PowerShell a mostram ao lado.

## Subir

```bash
docker compose up -d --build --wait
```

Sobe o PostgreSQL, o emulador de SQS (MiniStack), um job `setup` que aplica as migrations e cria as três filas (transações, DLQ e eventos) e a aplicação em `http://localhost:3000`. Não precisa de `.env`: o ambiente dos containers está no `docker-compose.yml`. Use sempre `--build`: sem ele, o Compose reaproveita uma imagem `wagering-app:local` que já exista, mesmo de outra versão do código. As portas do host mudam com `APP_HOST_PORT` (3000), `POSTGRES_HOST_PORT` (5432) e `SQS_HOST_PORT` (4566).

```bash
curl -s http://localhost:3000/health/ready
# {"status":"ok","checks":{"postgres":"up","sqs":"up"}}
```

## Em cinco minutos

Os blocos usam variáveis de shell definidas nos passos anteriores: rode-os em ordem, no mesmo terminal. `RUN` deixa ids e chaves únicos, então dá para repetir tudo sem recriar o banco. Onde o valor muda a cada execução (ids, horários), a saída mostra `...`.

**1. Abra uma carteira** com `1000.00`:

```bash
RUN=$(date +%s)
WALLET=$(curl -s -X POST http://localhost:3000/wallets -H 'content-type: application/json' \
  -d '{"playerId":"player-'$RUN'","initialBalance":{"amount":"1000.00","currency":"BRL"}}')
echo "$WALLET"
# {"id":"...","playerId":"player-...","balance":{"amount":"1000.00","currency":"BRL"},"version":1}
WALLET_ID=$(echo "$WALLET" | sed -E 's/.*"id":"([^"]+)".*/\1/')
```

O saldo inicial maior que zero entra como uma transação `OPENING`, com o crédito no ledger, na mesma transação SQL; com `0.00`, a carteira nasce sem `OPENING`, sem lançamento e sem evento. Uma segunda carteira para o mesmo `playerId` e moeda responde `409 WALLET_ALREADY_EXISTS`.

**2. Aposte `25.00`.** O header `Idempotency-Key` é obrigatório; o valor recomendado é `{providerId}:{externalTransactionId}`:

```bash
BET='{"providerId":"provider-a","externalTransactionId":"bet-'$RUN'","playerId":"player-'$RUN'","walletId":"'$WALLET_ID'","roundId":"round-'$RUN'","gameId":"game-1","kind":"BET","money":{"amount":"25.00","currency":"BRL"}}'
curl -s -w ' HTTP %{http_code}\n' -X POST http://localhost:3000/wagering/transactions \
  -H 'content-type: application/json' -H "Idempotency-Key: provider-a:bet-$RUN" -d "$BET"
# {"transactionId":"...","status":"PROCESSED","balance":{"amount":"975.00","currency":"BRL"},"idempotentReplay":false} HTTP 200
```

**3. Repita o mesmo pedido.** A mesma key com o mesmo corpo devolve a resposta original, com `idempotentReplay: true`, e não debita de novo. A mesma key com outro corpo (aqui, `30.00`) é um conflito, não um replay:

```bash
curl -s -w ' HTTP %{http_code}\n' -X POST http://localhost:3000/wagering/transactions \
  -H 'content-type: application/json' -H "Idempotency-Key: provider-a:bet-$RUN" -d "$BET"
# {"transactionId":"...","status":"PROCESSED","balance":{"amount":"975.00","currency":"BRL"},"idempotentReplay":true} HTTP 200

curl -s -w ' HTTP %{http_code}\n' -X POST http://localhost:3000/wagering/transactions \
  -H 'content-type: application/json' -H "Idempotency-Key: provider-a:bet-$RUN" -d "${BET/25.00/30.00}"
# {"code":"IDEMPOTENCY_KEY_CONFLICT","message":"this Idempotency-Key was already used with a different payload","correlationId":"..."} HTTP 409
```

A key aceita só ASCII imprimível (de `0x20`, o espaço, a `0x7E`, o `~`), sem espaço nas pontas (no meio, vale), de 1 a 255 caracteres e sem o prefixo `internal:`; fora disso, `400 INVALID_REQUEST`, e sem ela, `400 IDEMPOTENCY_KEY_REQUIRED`. O que entra no hash do corpo e a regra completa: ["`Idempotency-Key`"](docs/architecture/use-cases-and-api.md#idempotency-key).

**4. Duas apostas simultâneas que disputam o saldo** (o cenário obrigatório da seção 8 do enunciado): uma carteira de `100.00` e duas `BET` de `80.00` disparadas ao mesmo tempo.

```bash
RACE_ID=$(curl -s -X POST http://localhost:3000/wallets -H 'content-type: application/json' \
  -d '{"playerId":"race-'$RUN'","initialBalance":{"amount":"100.00","currency":"BRL"}}' | sed -E 's/.*"id":"([^"]+)".*/\1/')
bet80() {
  curl -s -w ' HTTP %{http_code}\n' -X POST http://localhost:3000/wagering/transactions \
    -H 'content-type: application/json' -H "Idempotency-Key: provider-a:race-$RUN-$1" \
    -d '{"providerId":"provider-a","externalTransactionId":"race-'$RUN-$1'","playerId":"race-'$RUN'","walletId":"'$RACE_ID'","roundId":"round-'$RUN'","gameId":"game-1","kind":"BET","money":{"amount":"80.00","currency":"BRL"}}'
}
bet80 1 & bet80 2 & wait
# {"transactionId":"...","status":"PROCESSED","balance":{"amount":"20.00","currency":"BRL"},"idempotentReplay":false} HTTP 200
# {"transactionId":"...","status":"REJECTED","failureCode":"INSUFFICIENT_FUNDS","balance":{"amount":"20.00","currency":"BRL"},"idempotentReplay":false} HTTP 422
```

A ordem das duas linhas varia. A trava da linha da carteira no PostgreSQL põe as duas em fila: a primeira debita, a segunda vê `20.00` e é rejeitada. A rejeição fica gravada, sem mexer no saldo, e reenviá-la com a mesma key devolve a mesma rejeição. Por que trava pessimista: ["Trava pessimista por carteira"](docs/architecture/concurrency.md#trava-pessimista-por-carteira); como a API separa rejeição, conflito, pendência e falha transitória: ["A regra dos status"](docs/architecture/use-cases-and-api.md#a-regra-dos-status).

**5. O ledger** da carteira disputada tem o crédito da abertura e um único débito:

```bash
curl -s http://localhost:3000/wallets/$RACE_ID/ledger
# {"walletId":"...","items":[
#   {"id":"...","transactionId":"...","direction":"CREDIT","money":{"amount":"100.00","currency":"BRL"},"balanceBefore":{"amount":"0.00","currency":"BRL"},"balanceAfter":{"amount":"100.00","currency":"BRL"},"walletVersion":1,"createdAt":"..."},
#   {"id":"...","transactionId":"...","direction":"DEBIT","money":{"amount":"80.00","currency":"BRL"},"balanceBefore":{"amount":"100.00","currency":"BRL"},"balanceAfter":{"amount":"20.00","currency":"BRL"},"walletVersion":2,"createdAt":"..."}],"nextCursor":null}
```

A página tem até `limit` lançamentos (de 1 a 200, padrão 50); a seguinte vem com `?cursor=<nextCursor>`. As outras consultas: `GET /wallets/:walletId`, `GET /wagering/transactions/:transactionId` e `GET /providers/:providerId/wagering/transactions/:externalTransactionId`.

**6. Reconcilie a carteira**: o saldo gravado contra o saldo reconstruído pelo ledger.

```bash
curl -s -X POST http://localhost:3000/wallets/$RACE_ID/reconciliation
# {"walletId":"...","storedBalance":{"amount":"20.00","currency":"BRL"},"calculatedBalance":{"amount":"20.00","currency":"BRL"},"difference":{"amount":"0.00","currency":"BRL"},"consistent":true,"checkedEntries":2,"unbalancedEntries":0}
```

`unbalancedEntries` conta os lançamentos da carteira sem a contrapartida do livro de partidas dobradas (diferencial opcional da seção 6.4), e `consistent` exige `difference` e `unbalancedEntries` iguais a zero. Uma divergência é sinalizada na resposta, logada e contada em métrica, e nunca corrigida. Para conferir os livros inteiros, por moeda (sai com `0` se equilibrados, `1` se não, `2` se não conseguiu ler; mais em ["`bun run ledger:check`"](docs/architecture/double-entry.md#bun-run-ledgercheck)); o `--silent` tira a linha `$ bun run tools/...` que o Bun imprime antes da saída:

```bash
docker compose exec app bun run --silent ledger:check
# {"balanced":true,"unbalancedEntries":0,"currencies":[{"currency":"BRL",...}]}
```

## Três instâncias

O profile `replicas` sobe mais duas instâncias da mesma imagem sobre o mesmo banco e as mesmas filas, em `localhost:3001` (`app-2`) e `localhost:3002` (`app-3`); as portas mudam com `APP_2_HOST_PORT` e `APP_3_HOST_PORT`. O mesmo pedido do passo 2, mandado a outra instância, é um replay, porque a idempotência está no banco:

```bash
docker compose --profile replicas up -d --build --wait
curl -s -w ' HTTP %{http_code}\n' -X POST http://localhost:3001/wagering/transactions \
  -H 'content-type: application/json' -H "Idempotency-Key: provider-a:bet-$RUN" -d "$BET"
# {"transactionId":"...","status":"PROCESSED","balance":{"amount":"975.00","currency":"BRL"},"idempotentReplay":true} HTTP 200
```

`docker compose logs app app-2 app-3` mostra de qual instância veio cada linha (prefixos `app-1`, `app-2-1` e `app-3-1`). Um `docker compose up` sem o profile não derruba as réplicas; `docker compose --profile replicas down` derruba as três instâncias, o banco e as filas (os volumes ficam; os serviços dos profiles `auth` e `observability`, se estiverem de pé, também). A correção com várias instâncias, inclusive com um processo morto por `SIGKILL` depois do commit e antes do ack, é provada por `bun run test:processes` (ver [Testes](#testes)).

## A fila

`sqs:send-example` envia para `wager-transactions.fifo` uma mensagem `WagerTransactionRequested`, no formato da seção 10 do enunciado, como um provedor faria. Roda dentro do container, que já tem as dependências e o ambiente; os blocos usam `WALLET_ID` e `RUN` do passo 1, e os saldos valem para quem seguiu os passos anteriores.

**Uma aposta pela fila.** O consumidor usa o mesmo caso de uso da API e confirma a mensagem só depois do commit:

```bash
docker compose exec app bun run --silent sqs:send-example -- --wallet "$WALLET_ID" --player "player-$RUN" --external "q-$RUN-1"
# {"messageId":"...","brokerMessageId":"...","externalTransactionId":"q-...-1","correlationId":"..."}
sleep 2
curl -s http://localhost:3000/providers/provider-a/wagering/transactions/q-$RUN-1
# {"transactionId":"...","providerId":"provider-a","externalTransactionId":"q-...-1",...,"kind":"BET","money":{"amount":"25.00","currency":"BRL"},"status":"PROCESSED","balance":{"amount":"950.00","currency":"BRL"},"attempts":0,...}
```

O mesmo commit grava os eventos na outbox, e o publisher os envia para `wager-events.fifo` (os dois têm o mesmo instante, então a ordem das linhas pode variar):

```bash
docker compose exec postgres psql -U wagering -d wagering \
  -c "select event_type, published_at is not null as published from outbox_messages order by occurred_at desc limit 2"
#         event_type         | published
# ---------------------------+-----------
#  WagerTransactionProcessed | t
#  WalletBalanceChanged      | t
```

**A mesma mensagem três vezes.** `--repeat 3` envia o mesmo corpo três vezes, cada cópia com outro `MessageDeduplicationId`, para o broker entregar as três. Quem deduplica é a inbox no banco, por `(consumerName, messageId)`:

```bash
docker compose exec app bun run --silent sqs:send-example -- --wallet "$WALLET_ID" --player "player-$RUN" --external "q-$RUN-2" --repeat 3
# três linhas com o mesmo "messageId" e "brokerMessageId" diferentes
sleep 2
docker compose logs app app-2 app-3 | grep "q-$RUN-2" | grep -o '"outcome":"[A-Z_]*"'
# "outcome":"RESULT"
# "outcome":"DUPLICATE_DELIVERY"
# "outcome":"DUPLICATE_DELIVERY"
curl -s http://localhost:3000/wallets/$WALLET_ID
# {"id":"...","playerId":"player-...","balance":{"amount":"925.00","currency":"BRL"},"version":4}
```

Uma transação, um débito; as duas cópias a mais recebem ack como `DUPLICATE_DELIVERY`. As linhas podem vir de qualquer instância de pé, e a ordem pode variar.

**Uma reversão antes da aposta.** Um `REFUND` de uma aposta que ainda não chegou fica `PENDING_REFERENCE` (pela API, a resposta é `202`); quando a aposta chega, o worker de referências o aplica na tentativa seguinte (o intervalo dobra a cada tentativa, a partir de 1 s, até o teto de 5 min):

```bash
docker compose exec app bun run --silent sqs:send-example -- --wallet "$WALLET_ID" --player "player-$RUN" --kind REFUND --external "refund-$RUN" --reference "late-$RUN"
sleep 2
curl -s http://localhost:3000/providers/provider-a/wagering/transactions/refund-$RUN | grep -o '"status":"[A-Z_]*"'
# "status":"PENDING_REFERENCE"
docker compose exec app bun run --silent sqs:send-example -- --wallet "$WALLET_ID" --player "player-$RUN" --external "late-$RUN"
sleep 5
curl -s http://localhost:3000/providers/provider-a/wagering/transactions/refund-$RUN | grep -o '"status":"[A-Z_]*"'
# "status":"PROCESSED"
```

Se a aposta nunca chegar, o reembolso é rejeitado com `REFERENCE_NOT_FOUND` depois de cerca de 18,5 minutos (ver ["Worker de referências pendentes"](docs/architecture/messaging.md#worker-de-referências-pendentes)). Opções da ferramenta: `--kind` (`BET`, `WIN`, `LOSS`, `REFUND` ou `ROLLBACK`), `--amount` (`25.00`), `--currency` (`BRL`), `--provider` (`provider-a`), `--external`, `--reference`, `--round`, `--game` e `--repeat` (de 1 a 10); a `idempotencyKey` da mensagem é `{provider}:{external}`.

**DLQ e redrive.** O consumidor manda para a DLQ (`wager-transactions-dlq.fifo`), com o motivo, a mensagem que recusa de vez, como uma aposta para uma carteira que não existe, e a que esgota as tentativas por falhas transitórias (por exemplo, uma carteira travada por outra sessão, `LOCK_TIMEOUT`, por mais de 8,5 minutos com `SQS_MAX_RECEIVE_COUNT` 10). Com o banco fora, o consumidor para de receber até ele responder, e o que está na fila não gasta tentativas; só a mensagem que já estava em tratamento na hora da queda gasta tentativas, uma em cada instância que a recebe antes de parar de receber. Com um banco que responde à verificação mas não às mensagens (por exemplo, instruções que estouram o tempo), a pausa abre e fecha, e as mensagens gastam tentativas a cada ciclo (ver ["Limite de tentativas e backoff"](docs/architecture/messaging.md#limite-de-tentativas-e-backoff)). A DLQ guarda as mensagens por 14 dias, o máximo do SQS (as outras filas ficam com os 4 dias padrão).

```bash
docker compose exec app bun run --silent sqs:send-example -- --wallet 00000000-0000-7000-8000-000000000000 --player "player-$RUN" --external "dlq-$RUN"
sleep 3
curl -s http://localhost:3000/metrics | grep 'sqs_queue_messages{queue="wager-transactions-dlq.fifo",state="visible"}'
# sqs_queue_messages{queue="wager-transactions-dlq.fifo",state="visible"} 1
docker compose exec app bun run --silent dlq:redrive -- --limit 10
# {"moved":1,"reasons":{"WALLET_NOT_FOUND":1}}
```

O redrive devolve à fila de transações no máximo `--limit` mensagens (padrão 10), nunca mais do que a DLQ tinha no começo, sem escolher por motivo. Esta volta para a DLQ, porque a carteira continua sem existir; o caso que o redrive resolve é o `RETRIES_EXHAUSTED` depois de corrigida a causa, e a inbox garante um efeito só. A saída é uma linha de JSON sem corpo, key, valor nem jogador; uma falha escreve também uma linha de erro no stderr. Códigos de saída: `0` (terminou), `1` (falhou) e `2` (argumento ou configuração inválidos: aí sai só a linha de erro, com `"errorName":"UsageError"` ou `"ConfigError"`, sem a linha de resumo). Mais em ["Devolver mensagens da DLQ"](docs/architecture/messaging.md#devolver-mensagens-da-dlq-dlqredrive).

## Reversões

Uma carteira nova de `100.00` e uma rodada inteira: aposta, prêmio, um reembolso recusado, o estorno do prêmio e o reembolso aceito. `tx` monta o pedido; o quarto argumento, quando existe, é o `referenceExternalTransactionId`:

```bash
REV_ID=$(curl -s -X POST http://localhost:3000/wallets -H 'content-type: application/json' \
  -d '{"playerId":"rev-'$RUN'","initialBalance":{"amount":"100.00","currency":"BRL"}}' | sed -E 's/.*"id":"([^"]+)".*/\1/')
tx() { # tx <kind> <valor> <externalTransactionId> [referência]
  REF=${4:+,\"referenceExternalTransactionId\":\"$4\"}
  curl -s -w ' HTTP %{http_code}\n' -X POST http://localhost:3000/wagering/transactions \
    -H 'content-type: application/json' -H "Idempotency-Key: provider-a:$3" \
    -d '{"providerId":"provider-a","externalTransactionId":"'$3'","playerId":"rev-'$RUN'","walletId":"'$REV_ID'","roundId":"rev-'$RUN'","gameId":"game-1","kind":"'$1'","money":{"amount":"'$2'","currency":"BRL"}'"$REF"'}'
}
tx BET 25.00 rev-bet-$RUN
# {"transactionId":"...","status":"PROCESSED","balance":{"amount":"75.00","currency":"BRL"},"idempotentReplay":false} HTTP 200
tx WIN 50.00 rev-win-$RUN rev-bet-$RUN
# {"transactionId":"...","status":"PROCESSED","balance":{"amount":"125.00","currency":"BRL"},"idempotentReplay":false} HTTP 200
tx REFUND 25.00 rev-refund-$RUN rev-bet-$RUN
# {"transactionId":"...","status":"REJECTED","failureCode":"REFERENCE_ALREADY_SETTLED","balance":{"amount":"125.00","currency":"BRL"},"idempotentReplay":false} HTTP 422
tx ROLLBACK 50.00 rev-rollback-$RUN rev-win-$RUN
# {"transactionId":"...","status":"PROCESSED","balance":{"amount":"75.00","currency":"BRL"},"idempotentReplay":false} HTTP 200
tx REFUND 25.00 rev-refund2-$RUN rev-bet-$RUN
# {"transactionId":"...","status":"PROCESSED","balance":{"amount":"100.00","currency":"BRL"},"idempotentReplay":false} HTTP 200
```

O `REFUND` é um desfecho da rodada (seção 3 do enunciado: `BET → WIN | LOSS | REFUND | ROLLBACK`) e não vem depois de outro, então o primeiro `REFUND` é recusado; essa regra é uma interpretação nossa, documentada em ["Política de referência"](docs/architecture/domain.md#política-de-referência). Desfeito o prêmio, um reembolso novo (outra key e outro `externalTransactionId`) é aceito. O `ROLLBACK` da `BET` é aceito com a `WIN` de pé: para cancelar a rodada paga, o provedor manda o `ROLLBACK` da `WIN` e o da `BET`, em qualquer ordem, e a carteira volta a `100.00`. Todos os códigos de falha e o que o provedor faz com cada um: ["Códigos de falha"](docs/architecture/domain.md#códigos-de-falha).

## Health, métricas e encerramento

```bash
curl -s -i http://localhost:3000/health/live
# HTTP/1.1 200 OK ... x-correlation-id: ... {"status":"ok"}
curl -s http://localhost:3000/health/ready
# {"status":"ok","checks":{"postgres":"up","sqs":"up"}}
```

Com o PostgreSQL ou o SQS fora (ou faltando uma das três filas), o readiness responde `503` com `{"status":"unavailable","checks":{...}}` e marca `down` o que falhou; o liveness segue em `200`. Toda resposta traz `x-correlation-id`: o valor recebido, se tiver de 1 a 128 caracteres de `A-Za-z0-9._:-`, ou um UUID novo. O mesmo id aparece nas linhas de log do pedido. Se o readiness ficar em `503` com `"sqs":"down"` depois de uma parada não graciosa do emulador, `docker compose run --rm setup` (idempotente) recria as filas (ver [Limitações conhecidas](docs/architecture/limitations.md)).

`GET /metrics` responde no formato de texto do Prometheus, sem autenticação, com rótulos só de enumerações (nunca ids, valores ou jogadores):

| O que a seção 12 pede | Métrica                                                                                                                                                                           |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Transações por status | `wager_transactions_total{status,replay}` e `pending_references_resolved_total{status}`                                                                                           |
| Duplicatas detectadas | `duplicate_deliveries_total` (fila), `wager_transactions_total{replay="true"}` (API e fila), `idempotency_conflicts_total`                                                        |
| Retries               | `queue_message_retries_total`, `outbox_publish_retries_total`, `pending_reference_retries_total`                                                                                  |
| Mensagens em DLQ      | `queue_messages_dead_lettered_total` e `sqs_queue_messages{queue="wager-transactions-dlq.fifo",state="visible"}`                                                                  |
| Conflitos de lock     | `wallet_lock_waits_total`, `wallet_lock_wait_seconds`, `transient_failures_total{reason}` (`LOCK_TIMEOUT`, `DEADLOCK`, `SERIALIZATION_FAILURE`) e `wallet_lock_contentions_total` |
| Outbox lag            | `outbox_publish_lag_seconds`, `outbox_pending_messages` e `outbox_oldest_pending_age_seconds`                                                                                     |
| Latência              | `wager_transaction_processing_seconds` e `queue_message_handling_seconds`                                                                                                         |

Contadores e histogramas são de cada instância (some entre elas); os gauges (`outbox_*`, `sqs_queue_messages`, `wager_transactions_pending_reference`) são lidos do banco e das filas na hora da raspagem e dão o mesmo valor em toda instância (use `max`). `metrics_source_up{source}` vale `0` quando uma fonte não respondeu. `wallet_lock_waits_total` conta as vezes em que o `SELECT ... FOR UPDATE` da carteira levou 5 ms ou mais (na maioria das vezes outra transação segurava a linha; sob carga, também uma chamada lenta sem disputa: é sinal de tendência); `wallet_lock_contentions_total` conta só os pedidos que esperaram na fila em memória da instância; `pending_references_resolved_total` conta as transações que o worker de referências tirou de `PENDING_REFERENCE`. Catálogo, buckets e consultas: ["Métricas"](docs/architecture/observability.md#métricas).

**Encerramento.** `docker compose stop app` manda `SIGTERM`: o readiness passa a `503` com `shutting_down`; o consumidor termina ou devolve à fila as mensagens em andamento; o publisher e o worker terminam a passada; o servidor HTTP responde os pedidos em andamento e fecha as conexões keep-alive (no máximo 10 s); só então a aplicação fecha o banco e sai com `0`. O Compose espera até 45 s (`stop_grace_period`). No pior caso, com um pedido cortado esperando trava, os prazos somam cerca de 34 s, dentro desse prazo. Só com o banco sem responder a parada pode passar dos 45 s; aí o Compose manda `SIGKILL`, e a queda é recuperada como qualquer outra. São prazos somados, não medidos; a conta está em ["Encerramento: `SIGTERM`"](docs/architecture/messaging.md#encerramento-sigterm).

```bash
docker compose stop app && docker compose ps -a app --format '{{.Status}}'
# Exited (0) ...
docker compose up -d --wait app
```

## Testes

```bash
bun install --frozen-lockfile
bun run test              # unidade, sem Docker
bun run infra:up          # PostgreSQL e MiniStack, para as suítes abaixo
cp .env.example .env
bun run setup
bun run test:integration  # integração
bun run test:processes    # várias instâncias em processos separados
```

| Suíte                      | O que exige                    | Contagem (resumo do Bun)                                                     | Duração aproximada |
| -------------------------- | ------------------------------ | ---------------------------------------------------------------------------- | ------------------ |
| `bun run test`             | nada                           | 2810 testes em 117 arquivos                                                  | 9 s                |
| `bun run test:integration` | PostgreSQL e SQS do Compose    | 1396 testes em 109 arquivos                                                  | 3,5 min            |
| `bun run test:processes`   | PostgreSQL e SQS do Compose    | Linux: 22 testes, 21 passam e 1 é pulado; Windows: 24, 18 passam e 6 pulados | 50 s no Windows    |
| `bun run test:keycloak`    | e o Keycloak do profile `auth` | 13 testes em 1 arquivo                                                       | 2 s                |

Os testes de integração e de processos criam bancos (`wagering_test_...`) e filas (`it-...`) próprios e os apagam no fim: o banco `wagering` e as filas do projeto não mudam. Ao apagar um banco de teste, a suíte confere que o saldo de cada carteira dele bate com o ledger (a invariante final da seção 13); só os poucos testes que forjam uma divergência de propósito declaram a dispensa. Os de processos sobem a aplicação real em processos separados, três ao mesmo tempo, matam processos com `SIGKILL` em pontos escolhidos e conferem que cada carteira termina igual ao ledger. O `SIGTERM` gracioso só é testado no Linux (o CI): no Windows o Bun encerra o processo filho na hora, e esses testes aparecem como pulados. As suítes de integração, de processos e do Keycloak conferem no fim cada linha de log escrita (`log sweep: N lines checked, M leaks`): um jogador, uma key, um valor ou um saldo num log reprova a suíte.

Rode uma suíte por vez: cada instância abre até 22 conexões (20 do pool, uma das métricas e uma do readiness), e o PostgreSQL aceita 100. O que cada suíte prova e o que não cobre: [`docs/architecture/tests.md`](docs/architecture/tests.md).

## Scripts

| Script                                                                     | O que faz                                                                                                                         |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `start`, `dev`                                                             | Inicia a aplicação no host (`src/main.ts`); `dev` com `--watch`.                                                                  |
| `lint`, `lint:fix`, `format`, `typecheck`, `check`                         | Biome sem alterar arquivos, com correções e só a formatação; `tsc --noEmit`; `check` roda `lint`, `typecheck` e `test`.           |
| `test`, `test:integration`, `test:processes`, `test:keycloak`, `test:load` | As suítes de [Testes](#testes) e o teste de carga (abaixo).                                                                       |
| `db:migrate`, `db:rollback`, `db:status`                                   | Aplica as migrations pendentes, reverte a última, lista as executadas e as pendentes.                                             |
| `sqs:bootstrap`, `setup`                                                   | Cria as três filas ou converge os atributos delas; `setup` é `db:migrate` e `sqs:bootstrap`, o que o job `setup` do Compose roda. |
| `sqs:send-example`, `dlq:redrive`, `ledger:check`                          | As ferramentas de [A fila](#a-fila) e do passo 6 de [Em cinco minutos](#em-cinco-minutos).                                        |
| `infra:up`, `infra:down`                                                   | Sobe só o PostgreSQL e o SQS; `docker compose down -v`.                                                                           |
| `auth:up`, `auth:down`, `auth:token`                                       | O profile `auth` e um token de acesso (abaixo).                                                                                   |
| `observability:up`, `observability:down`, `observability:check`            | O profile `observability`, com três instâncias, e a conferência dele (abaixo).                                                    |

Rode com `bun run <script>`. As ferramentas de linha de comando ficam em [`tools/`](tools/), fora da aplicação; a imagem as leva, e por isso rodam também com `docker compose exec app bun run <script>`. No host, os scripts leem o ambiente do processo, e o Bun carrega o `.env`: crie-o com `cp .env.example .env`. Sem ele, o script sai com um erro de configuração que lista as variáveis ausentes, sem mostrar valores.

## Variáveis de ambiente

Uma configuração inválida interrompe a subida com um único erro que lista cada variável problemática e o motivo, sem mostrar valores. Todas são obrigatórias, menos as marcadas.

| Variável                                                                                | Descrição                                                                                                                                                                                                                                                                                                                                                  | `.env.example`                                                                |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `NODE_ENV`                                                                              | `development`, `test` ou `production`.                                                                                                                                                                                                                                                                                                                     | `development`                                                                 |
| `PORT`                                                                                  | Porta HTTP da aplicação.                                                                                                                                                                                                                                                                                                                                   | `3000`                                                                        |
| `LOG_LEVEL`                                                                             | `fatal`, `error`, `warn`, `info`, `debug`, `trace` ou `silent`.                                                                                                                                                                                                                                                                                            | `info`                                                                        |
| `SERVICE_NAME`                                                                          | Campo `service` dos logs; cada linha traz também `hostname` (no container, o id dele) e `pid`.                                                                                                                                                                                                                                                             | `wagering-processor`                                                          |
| `DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_NAME`, `DATABASE_USER`, `DATABASE_PASSWORD` | Conexão com o PostgreSQL.                                                                                                                                                                                                                                                                                                                                  | `localhost`, `5432`, `wagering`, `wagering`, `wagering`                       |
| `DATABASE_POOL_MAX`                                                                     | Opcional, de 1 a 100, padrão 20: conexões do pool de cada instância, que abre mais duas (métricas e readiness); instâncias × (`DATABASE_POOL_MAX` + 2) tem de caber no `max_connections` do PostgreSQL (100 no Compose). As escritas de uma carteira usam no máximo um quinto do pool ([detalhe](docs/architecture/concurrency.md#admissão-por-carteira)). | (comentada)                                                                   |
| `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`                              | Cliente SQS (qualquer credencial no emulador).                                                                                                                                                                                                                                                                                                             | `us-east-1`, `test`, `test`                                                   |
| `SQS_ENDPOINT`                                                                          | URL do SQS.                                                                                                                                                                                                                                                                                                                                                | `http://localhost:4566`                                                       |
| `SQS_WAGER_QUEUE_NAME`, `SQS_WAGER_DLQ_NAME`, `SQS_EVENTS_QUEUE_NAME`                   | As filas FIFO de transações, de dead letter e de eventos (terminam em `.fifo`).                                                                                                                                                                                                                                                                            | `wager-transactions.fifo`, `wager-transactions-dlq.fifo`, `wager-events.fifo` |
| `SQS_MAX_RECEIVE_COUNT`                                                                 | De 1 a 1000: uma falha transitória nesse recebimento manda a mensagem para a DLQ (`RETRIES_EXHAUSTED`); a `RedrivePolicy` usa o dobro (até 1000) e só muda com novo `bun run setup`. Com 12 ou mais, uma `BET` em retry na fila pode chegar depois da rejeição da dependente ([detalhe](docs/architecture/messaging.md#limite-de-tentativas-e-backoff)).   | `10`                                                                          |
| `AUTH_MODE`                                                                             | `anonymous` (API aberta) ou `oidc` (valida o token de acesso). Sem padrão na aplicação; o Compose usa `anonymous`.                                                                                                                                                                                                                                         | `anonymous`                                                                   |
| `OIDC_ISSUER`, `OIDC_AUDIENCE`, `OIDC_JWKS_URL`                                         | Só com `AUTH_MODE=oidc`, e aí obrigatórias: o emissor (`iss`), a audiência (`aud`, `wagering-api` no Compose) e de onde buscar as chaves públicas.                                                                                                                                                                                                         | (comentadas)                                                                  |
| `OTEL_EXPORTER_OTLP_ENDPOINT`                                                           | Opcional: URL base de um coletor OTLP/HTTP. Ausente ou vazia, o rastreamento fica desligado.                                                                                                                                                                                                                                                               | (não definida)                                                                |

Intervalos, lotes e prazos dos workers são constantes do código, não variáveis. Do Compose, com o padrão entre parênteses: `APP_HOST_PORT` (3000), `APP_2_HOST_PORT` (3001), `APP_3_HOST_PORT` (3002), `POSTGRES_HOST_PORT` (5432), `SQS_HOST_PORT` (4566), `KEYCLOAK_HOST_PORT` (8080), `GRAFANA_HOST_PORT` (3300), `PROMETHEUS_HOST_PORT` (9090) e `OTEL_COLLECTOR_HOST_PORT` (4318). Algumas também valem no host: os testes e o teste de carga leem `POSTGRES_HOST_PORT` e `SQS_HOST_PORT`, o `auth:token` lê `KEYCLOAK_HOST_PORT`, e o `observability:check` lê `GRAFANA_HOST_PORT`, `APP_HOST_PORT` e `SQS_HOST_PORT`.

## Diferenciais opcionais

Nada abaixo muda o `docker compose up` padrão, que sobe a API aberta e sem rastreamento.

### Autenticação com Keycloak (profile `auth`)

O enunciado (seção 2) deixa a autenticação a cargo de quem implementa, sem prescrever mecanismo, e diz que, se implementada, a expectativa é integrar um Identity Provider externo. Com o profile `auth`, a aplicação valida tokens de acesso de um Keycloak local (`AUTH_MODE=oidc`). Cada provedor de jogos é um cliente confidencial do realm `wagering` (`provider-a` e `provider-b`, com os segredos de desenvolvimento `provider-a-local-secret` e `provider-b-local-secret`), pede o token por `client_credentials` e o token traz a claim `provider_id`.

```bash
bun run auth:up
```

O script roda `AUTH_MODE=oidc docker compose --profile auth up -d --build --wait`: sobe o Keycloak em `http://localhost:8080` (`KEYCLOAK_HOST_PORT`) e recria a aplicação em modo `oidc`. A primeira subida leva cerca de 30 s, com a imagem já baixada. Para pegar um token (vale 5 minutos) e chamar a API:

```bash
TOKEN=$(bun run --silent auth:token -- --client provider-a)
curl -s -w ' HTTP %{http_code}\n' http://localhost:3000/wallets/$WALLET_ID -H "authorization: Bearer $TOKEN"
# {"id":"...","playerId":"player-...","balance":{"amount":"925.00","currency":"BRL"},"version":6} HTTP 200
```

No PowerShell: `$TOKEN = bun run --silent auth:token -- --client provider-a` e `curl.exe -H "authorization: Bearer $TOKEN" ...`. O `auth:token` imprime só o `access_token`; `--secret` e `--url` trocam o segredo e o endereço.

| Pedido                                                                                           | Resposta                                                                          |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| `GET /health/live`, `GET /health/ready`, `GET /metrics`, sem token                               | `200` (rotas abertas)                                                             |
| `GET /wallets/<id>` sem token ou com token adulterado                                            | `401 UNAUTHENTICATED`                                                             |
| `GET /wallets/<id>` com o token de `provider-a`                                                  | `200`                                                                             |
| `POST /wagering/transactions` com o token de `provider-b` e `"providerId":"provider-a"` no corpo | `403 PROVIDER_ACCESS_DENIED`                                                      |
| `POST /wagering/transactions` com o token de `provider-a` e `Idempotency-Key: provider-b:...`    | `400 INVALID_REQUEST`, campo `Idempotency-Key` (tem de começar por `provider-a:`) |
| `GET /wagering/transactions/<id>` de uma transação de `provider-a`, com o token de `provider-b`  | `404`, igual ao de um id que não existe                                           |
| rota protegida, token com claims válidas, Keycloak fora e nenhuma chave em cache                 | `503 TEMPORARILY_UNAVAILABLE`, `Retry-After: 1`                                   |

`bun run test:keycloak` confere de ponta a ponta, contra o Keycloak real e com os tokens que ele emite, os `200`, `401`, `403`, `404` e `400` da tabela (a aplicação sobe dentro do teste, com banco próprio; precisa do PostgreSQL, do SQS e do Keycloak de pé). O `503` é conferido nos testes de integração, com um servidor de chaves do próprio teste. Por desenho, a carteira é do jogador e qualquer provedor autenticado pode movimentá-la; o que o `403` garante é que um provedor só envia transações em nome próprio, restrição que o desenho adota (ver ["Quem pode movimentar uma carteira"](docs/architecture/authentication.md#quem-pode-movimentar-uma-carteira-por-desenho)).

**Como ver o `503`.** A aplicação guarda as chaves do Keycloak em cache por 10 minutos, então um Keycloak que cai com a aplicação aquecida não derruba os pedidos. Com o cache vazio (aplicação reiniciada):

```bash
TOKEN=$(bun run --silent auth:token -- --client provider-a)
docker compose --profile auth stop keycloak
docker compose restart app
until curl -sf -o /dev/null http://localhost:3000/health/ready; do sleep 1; done
curl -s -i http://localhost:3000/wallets/$WALLET_ID -H "authorization: Bearer $TOKEN"
# HTTP/1.1 503 Service Unavailable ... Retry-After: 1 ...
# {"code":"TEMPORARILY_UNAVAILABLE","message":"the service is temporarily unavailable; retry the same request with the same Idempotency-Key","correlationId":"..."}
docker compose --profile auth start keycloak
```

O `until` espera a aplicação voltar: o readiness responde `200` com o Keycloak fora, porque não depende dele. O mesmo `GET` volta a `200` alguns segundos depois que o Keycloak sobe. Um token vencido, de outra audiência ou de outro emissor recebe `401` mesmo com o Keycloak fora. Regras do token e limitações (sem revogação, Keycloak em modo de desenvolvimento, segredos fixos): [`docs/architecture/authentication.md`](docs/architecture/authentication.md). `bun run auth:down` (`docker compose --profile auth down`) derruba o Keycloak e também o banco, as filas e a `app` (as réplicas e o profile `observability`, se estiverem de pé, ficam); um `docker compose up -d --build --wait` sem o script volta a `app` ao modo anônimo.

### Observabilidade: Grafana, Prometheus e Tempo (profile `observability`)

O enunciado trata OpenTelemetry e dashboard como opcionais (seção 12). O profile sobe um coletor OpenTelemetry, o Tempo (traces), o Prometheus (raspa o `/metrics` das instâncias) e o Grafana com um dashboard pronto. A aplicação só cria spans com `OTEL_EXPORTER_OTLP_ENDPOINT` definida.

```bash
bun run observability:up
bun run observability:check
# ... observability check passed
```

O `observability:up` roda `OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318 docker compose --profile observability --profile replicas up -d --build --wait` (as três instâncias com rastreamento) e funciona igual no PowerShell; sem o script, no PowerShell: `$env:OTEL_EXPORTER_OTLP_ENDPOINT = 'http://otel-collector:4318'; docker compose --profile observability --profile replicas up -d --build --wait`. O `observability:check` fala só HTTP com as portas publicadas: exige o Grafana e todos os alvos do Prometheus no ar, manda uma aposta e uma mensagem com um `traceparent` conhecido, espera os traces no Tempo, confere que nem o jogador nem o valor aparecem neles e roda cada consulta do dashboard; sai com `1` se algo falhar. `--skip-app` confere só o Grafana, os alvos e o dashboard.

| Serviço      | Endereço                | Para quê                                                   |
| ------------ | ----------------------- | ---------------------------------------------------------- |
| Grafana      | `http://localhost:3300` | dashboard `Wagering processor` (página inicial) e Explore  |
| Prometheus   | `http://localhost:9090` | consultas às métricas                                      |
| Coletor OTLP | `http://localhost:4318` | recebe traces (OTLP/HTTP), útil para `bun run dev` no host |

O Grafana abre sem login, como visualizador (`admin` / `admin` para editar). Para ver um trace, mande uma aposta ou uma mensagem (como nos passos acima) e, no Explore do Grafana, escolha o datasource Tempo. Pelo `traceId` de uma linha de log (por exemplo `wager transaction handled`) o trace aparece em segundos; a busca por TraceQL só o encontra cerca de 30 s depois. O trace de uma mensagem começa em `SendMessage wager-transactions.fifo` (a ferramenta), passa por `process wager-transactions.fifo` (o consumidor, em qualquer instância) e `db transaction` e termina em `DeleteMessage wager-transactions.fifo`; a publicação dos eventos é outro trace, `SendMessageBatch wager-events.fifo`.

Com a autenticação ligada junto: `AUTH_MODE=oidc OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318 docker compose --profile auth --profile observability --profile replicas up -d --build --wait` e `bun run --silent observability:check -- --token "$(bun run --silent auth:token -- --client provider-a)"` (o `--silent` evita que o Bun imprima o token). O check aposta pelo provedor do token (a claim `provider_id`), e `--provider <id>` escolhe outro; sem token, com a autenticação ligada, ele para com `opening a wallet answered 401`.

`bun run observability:down` derruba o profile `observability`, as três instâncias, o banco e as filas; o Keycloak, se estiver de pé, fica (ver [Derrubar tudo](#derrubar-tudo)). Para tirar o rastreamento sem derrubar nada, `docker compose --profile replicas up -d --build --wait` recria as três instâncias sem ele; só `docker compose up` recria só a `app`, e as réplicas continuam como estavam. O que cada span leva, o que nunca leva e as limitações: ["Rastreamento (OpenTelemetry)"](docs/architecture/observability.md#rastreamento-opentelemetry).

### Teste de carga

O enunciado conta o teste de carga como diferencial (seção 14) e pede ambiente, metodologia, throughput, p50/p95/p99, taxa de erro, conflitos de concorrência e outbox lag, sem meta de requisições por segundo.

```bash
bun run infra:up
bun run test:load -- --quick   # plano rápido: uma repetição de 4 s por bloco, cerca de 2 minutos
bun run test:load              # plano completo: três repetições de 8 s por bloco, cerca de 11 minutos
```

O comando sobe as próprias instâncias da aplicação (uma e depois três, como processos no host) sobre um banco e filas criados só para a execução, e apaga tudo no fim; o banco `wagering` e as filas do projeto não recebem nenhuma linha. Para cada grupo de instâncias, roda cinco cenários em laço fechado: carteiras distintas, uma carteira quente, a quente ao lado de carteiras frias, uma mistura com replays, conflitos e reversões, e a entrada pela fila. No fim de cada repetição confere, no banco da execução, saldo igual ao ledger, nenhum débito duplicado, nenhum saldo negativo, outbox publicada e livros fechados. Sai com `0` se tudo passou, `1` se uma conferência falhou ou um bloco não rodou, `2` para argumento inválido e `130` se interrompido; nunca falha por ser lento. Grava `load-results/<data>-<id>/` (ignorada pelo git) com `report.md` e `report.json`. Não rode junto com as suítes de integração ou de processos.

Opções: `--scenarios distinct,hot,hot-cold,mixed,queue`, `--instances 1,3`, `--concurrency <n>` (de 1 a 64), `--duration`, `--warmup`, `--repetitions`, `--messages`, `--seed`, `--log-level info|warn` e `--out <pasta>`; um argumento inválido lista todas e sai com `2`, sem subir nada. A metodologia, a execução de referência, a análise e o que os números não dizem estão em [`docs/LOAD_TEST.md`](docs/LOAD_TEST.md).

## Estrutura de pastas

```
src/
  main.ts, app.module.ts     bootstrap da aplicação
  config/  database/  http/  configuração validada, MikroORM e transações, erros HTTP e autenticação
  wallet/  wagering/         carteira e ledger; transações, regras de referência, casos de uso, fila
  messaging/  workers/       inbox, outbox, cliente SQS, consumidor; início e parada dos workers
  observability/  platform/  shared/   logs, health, métricas, rastreamento; Money e as portas comuns
tools/                       ferramentas de linha de comando (send-example, redrive, ledger, token, observability)
migrations/                  as dez migrations, em SQL escrito à mão (up e down)
infra/                       realm do Keycloak; coletor, Tempo, Prometheus e Grafana
test/integration/  test/processes/  test/keycloak/  test/load/
docs/CHALLENGE.md            o enunciado
docs/architecture/           o detalhe de cada parte: domínio, persistência, concorrência, mensageria, observabilidade...
docs/LOAD_TEST.md, docs/load-test/   a análise e o relatório de referência do teste de carga
.github/workflows/ci.yml     lint, typecheck, todas as suítes, o teste de carga rápido e o Compose (limpo, com réplicas e promtool)
```

## Derrubar tudo

```bash
docker compose --profile replicas --profile auth --profile observability down -v
```

Remove os containers de todos os profiles, a rede e os volumes (o banco e o estado das filas). Sem os profiles, os serviços deles ficam de pé; sem `-v`, os volumes ficam. A imagem `wagering-app:local` e as imagens base continuam; para apagar a da aplicação: `docker image rm wagering-app:local`.
