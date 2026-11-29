# Mensageria: consumidor, outbox e worker de referências

Os quatro papéis de cada instância, a configuração dos workers, as três filas e o cliente SQS, o consumidor (validação, inbox, classificação, tentativas, DLQ e encerramento), o publisher da outbox, o worker de referências pendentes e a ferramenta que envia uma mensagem de exemplo.

_Parte do detalhamento de [ARCHITECTURE.md](../../ARCHITECTURE.md)._

## Mensageria

Atende as seções 3, 10 e 11 do enunciado e, da 7.1, o worker e o limite de tentativas. O caso de uso que aplica a transação é o mesmo da API (ver "[Casos de uso](use-cases-and-api.md#casos-de-uso)"): a fila só troca a porta de entrada.

### Quatro papéis em toda instância

Toda instância roda a API HTTP, o consumidor da fila de transações, o publisher da outbox e o worker de referências pendentes: a mesma imagem e o mesmo comando, sem variável que escolha o papel. O `WorkersModule` (`src/workers/workers.module.ts`) inicia os três de segundo plano na subida e os para no encerramento (ver "[Encerramento: `SIGTERM`](#encerramento-sigterm)"). A restrição 8 da seção 5 pede correção com várias instâncias, e a garantia está no banco, não na memória do processo:

| Papel                 | O que impede trabalho duplicado entre instâncias                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------------------ |
| Consumidor            | A chave primária da inbox, `(consumer_name, message_id)`, e a trava da carteira.                             |
| Publisher da outbox   | `claimDue` com `FOR UPDATE SKIP LOCKED`: cada instância reivindica linhas diferentes.                        |
| Worker de referências | `claimPendingReference` (`FOR NO KEY UPDATE SKIP LOCKED`): cada instância pula a candidata que outra segura. |

**Alternativa descartada:** um papel por variável de ambiente, com mais configuração e combinações para testar, sem ganho de correção; só serviria para escalar os papéis separadamente. Continua barato fazer depois: cada papel é um provider com uma chave `enabled` (hoje usada pelos testes). O Compose tem o serviço `app` e, no profile `replicas`, `app-2` e `app-3`, três cópias idênticas (ver "[Várias instâncias e falhas, com processos](tests.md#várias-instâncias-e-falhas-com-processos)").

### Configuração dos workers

Só uma variável é nova: `SQS_EVENTS_QUEUE_NAME` (`wager-events.fifo`), a fila dos eventos, variável como os outros nomes de fila, porque os testes de integração criam filas próprias. `SQS_MAX_RECEIVE_COUNT` passou de 5 para 10 (ver "[Limite de tentativas e backoff](#limite-de-tentativas-e-backoff)"). O resto são constantes de `src/workers/workers.options.ts` (`DEFAULT_WORKERS_OPTIONS`), com um token (`WORKERS_OPTIONS`) para os testes, como nos timeouts do executor: quase todas as variáveis são obrigatórias (só `DATABASE_POOL_MAX`, `OTEL_EXPORTER_OTLP_ENDPOINT` e as `OIDC_*` são opcionais), e meia dúzia a mais mexeria em Compose, CI e exemplo de configuração sem ganho de correção.

| Constante                     | Valor  | Por quê                                                                                          |
| ----------------------------- | ------ | ------------------------------------------------------------------------------------------------ |
| Consumidor: `waitTimeSeconds` | 5 s    | O long poll. Abaixo do prazo de 10 s das chamadas ao SQS, limita a espera do encerramento.       |
| Consumidor: `receivers`       | 10     | Laços de recebimento, uma mensagem por vez: até 10 tratamentos, 10 das 20 conexões do pool.      |
| Consumidor: `drainTimeoutMs`  | 10 s   | Quanto as mensagens em andamento podem levar depois do `SIGTERM`, antes de serem devolvidas.     |
| Publisher: `batchSize`        | 10     | O tamanho de um `SendMessageBatch`, o máximo do SQS.                                             |
| Publisher: `idleDelayMs`      | 500 ms | A pausa depois de uma passada sem lote cheio; com lote cheio, a seguinte começa na hora.         |
| Referências: `batchSize`      | 20     | Vencidas lidas por passada, com as carteiras se revezando.                                       |
| Referências: `idleDelayMs`    | 1 s    | A granularidade da primeira tentativa do domínio, 1 s depois de a transação entrar em espera.    |
| Referências: `maxAttempts`    | 10     | O limite para a referência que não existe (ver "[O backoff e o limite](#o-backoff-e-o-limite)"). |
| `stopTimeoutMs`               | 10 s   | Quanto o publisher e o worker de referências levam para terminar a passada no encerramento.      |
| `maxFailureDelayMs`           | 30 s   | O teto da pausa depois de passadas seguidas que falharam.                                        |

**Uma passada que falha não derruba o worker.** O laço (`PollingLoop`, em `src/platform/polling-loop.ts`, e cada um dos 10 laços do consumidor) registra `worker pass failed` e espera `min(backoff(n), 30 s)`, com `n` as falhas seguidas daquele laço (a curva de "[Inbox e outbox](domain.md#inbox-e-outbox)"); uma passada boa zera a contagem. Contam como falha também a passada de referências que não registrou nenhuma candidata e a publicação que falhou inteira. Com o PostgreSQL ou o SQS fora na subida, a aplicação sobe (readiness em 503) e os workers voltam sozinhos, até 30 s depois da dependência.

**Os workers não entram no readiness.** Eles nunca morrem, se recuperam sozinhos, e uma dependência fora já aparece no readiness. O custo: um laço preso numa chamada que não retorna não aparece ali, e os prazos por chamada (ver "[Cliente SQS e prazo das chamadas](#cliente-sqs-e-prazo-das-chamadas)") existem para que isso não aconteça. Decisão nossa.

### As três filas

As três são FIFO, sem deduplicação por conteúdo e com visibilidade de 30 s (`VISIBILITY_TIMEOUT_SECONDS`, em `src/messaging/sqs/bootstrap-queues.ts`).

| Fila                          | Variável                | Além disso                                                                             |
| ----------------------------- | ----------------------- | -------------------------------------------------------------------------------------- |
| `wager-transactions.fifo`     | `SQS_WAGER_QUEUE_NAME`  | `RedrivePolicy` para a DLQ, com `maxReceiveCount` no dobro de `SQS_MAX_RECEIVE_COUNT`. |
| `wager-transactions-dlq.fifo` | `SQS_WAGER_DLQ_NAME`    | Retenção de 14 dias.                                                                   |
| `wager-events.fifo`           | `SQS_EVENTS_QUEUE_NAME` | Sem redrive: o consumidor dos eventos é externo a este serviço.                        |

- **Nomes.** Os três precisam ser diferentes, ou a configuração não sobe (ver "[Configuração validada na subida](foundation.md#configuração-validada-na-subida)"). `bun run sqs:bootstrap` (que o `setup` roda) cria as filas, ou converge os atributos das existentes, e recusa nome sem `.fifo`.
- **Deduplicação por conteúdo desligada**: todo envio leva um `MessageDeduplicationId` explícito (o do produtor, o `eventId`, o id da mensagem de origem).
- **Retenção.** A DLQ guarda as mensagens por 14 dias (`MessageRetentionPeriod` 1209600, o máximo do SQS; `DLQ_MESSAGE_RETENTION_SECONDS`): a que esgotou as tentativas não deixa linha no banco e só volta por `dlq:redrive`, então precisa durar mais que o padrão. As outras duas ficam no padrão do SQS, 4 dias. Reexecutar `bun run setup` converge uma DLQ antiga (`SetQueueAttributes` numa fila existente).
- **Readiness.** Confere as três, com prazo de 2 s que aborta as chamadas ao SQS (ver "[Liveness e readiness separados](foundation.md#liveness-e-readiness-separados)").

### Cliente SQS e prazo das chamadas

O `requestTimeout` de 10 s que o cliente tinha desde a fundação **não limitava nada**: no `@smithy/node-http-handler` instalado (4.14.2), sem `throwOnRequestTimeout` o estouro só gera um aviso (`console.warn`, fora do log JSON) e o pedido continua. O cliente liga `throwOnRequestTimeout: true`, e o estouro vira `TimeoutError` (`ETIMEDOUT`).

Mas o SDK repete a chamada (até 3 tentativas), e esse prazo vale para cada uma. Por isso toda chamada dos workers e da ferramenta de demonstração passa `AbortSignal.timeout(...)` no `abortSignal`, que limita o total: `SQS_CALL_TIMEOUT_MS` (10 s) para `GetQueueUrl`, envio, exclusão e troca de visibilidade, e `waitTimeSeconds + 5` (10 s) para o recebimento. As repetições seguem ligadas: um envio repetido leva o mesmo `MessageDeduplicationId`, e a fila o descarta. `QueueUrls` descobre cada URL uma vez, compartilha a consulta entre chamadas simultâneas e não guarda uma que falhou.

### Consumidor

#### Mensagem e validação

O corpo é o da seção 10 (`messageId`, `type`, `occurredAt`, `data`), validado com as regras do corpo HTTP (o esquema estende o de `POST /wagering/transactions`): a seção 2 trata a fila como canal interno confiável, mas identidade e payload seguem as validações de domínio, e um campo em branco viraria erro de programação no hash. O esquema é estrito nos dois níveis: campo desconhecido, ou `null` no lugar de um campo, é recusado.

- **`messageId`:** texto de 1 a 255 caracteres, não em branco e armazenável (`message_id` é `varchar(255)`).
- **`type`:** exatamente `WagerTransactionRequested`.
- **`occurredAt`:** ISO-8601, com `Z` ou deslocamento. Validado e não usado: não entra no hash nem em decisão.
- **`data`:** as regras de "[Validação estrita](use-cases-and-api.md#validação-estrita)" e mais `idempotencyKey`, obrigatória, com a regra do header e pelo mesmo motivo (ver "[`Idempotency-Key`](use-cases-and-api.md#idempotency-key)"): 1 a 255 caracteres de ASCII imprimível, sem espaço nas pontas e sem o prefixo `internal:`. Na fila ela é a fonte da verdade, como o header na API. O caso de uso repete a conferência dos campos de texto, mas não a regra de caracteres da key, que fica só no esquema.

O metadado de transporte (o `correlationId`) vai nos atributos da mensagem, não no corpo.

- **Corpo inválido.** Um corpo que não é JSON, ou um envelope inválido, vai para a DLQ como `INVALID_MESSAGE`, sem `messageId` (não se confia no id de uma mensagem inválida). O detalhe é `campo: regra`, nunca o valor, limitado aos 20 primeiros problemas e seguido de `; and N more`: milhares de campos desconhecidos não fazem o log nem a DLQ crescerem.
- **Key fora da regra** (um tab, um espaço numa ponta, um `à`): DLQ com o detalhe `data.idempotencyKey: must contain only printable ASCII characters (0x20 to 0x7E), with no space at either end`, sem transação nem linha na inbox. Um espaço no meio chega igual pelos dois canais e é aceito.

Para reaproveitar o esquema, `wagering/messaging` pode importar só dois arquivos da HTTP: `src/http/validation.ts` e `src/wagering/http/wager-transaction.schemas.ts`. **Alternativa descartada:** mover os esquemas para uma pasta neutra; o nome ficaria mais limpo, mas mexeria em arquivos e testes da HTTP sem mudar o comportamento.

#### A inbox e o `messageId` do corpo

A chave é `(consumerName, messageId)`, com `consumerName` fixo, `wager-transactions-consumer` (`WAGER_TRANSACTIONS_CONSUMER`), igual em todas as instâncias (a deduplicação entre elas depende disso), e o `messageId` **do corpo**. Por quê: a seção 10 manda deduplicar por `(consumerName, messageId)`, e o do corpo é a identidade da mensagem para o produtor, que sobrevive a um reenvio dele; um `SendMessage` novo ganha outro `MessageId` do SQS, que só é estável entre as entregas do mesmo envio (nos logs, `brokerMessageId`; na DLQ, o id de deduplicação da cópia). **Alternativa descartada:** usar o `MessageId` do SQS, que deixaria o reenvio do produtor passar até a idempotency key; ela seguraria o efeito, mas não é o que a seção 10 pede da inbox.

A inbox é o primeiro statement da transação do caso de uso (ver "Ordem obrigatória dos statements"). Quando a linha já existe, a transação que a gravou já confirmou (o `ON CONFLICT DO NOTHING` espera por ela), e o caso de uso decide pelo estado dela:

| Linha existente                                                          | Resultado                             | Disposição            |
| ------------------------------------------------------------------------ | ------------------------------------- | --------------------- |
| Mesmo hash do payload e `processed_at` preenchido                        | `DUPLICATE_DELIVERY`, nada é gravado  | ack                   |
| Hash do payload diferente                                                | `MESSAGE_ID_CONFLICT`, nada é gravado | DLQ                   |
| Mesmo hash e `processed_at` vazio (uma entrega anterior não teve efeito) | A entrega é avaliada de novo (\*)     | a que a avaliação der |

(\*) Cópias que chegam juntas e encontram a linha sem `processed_at` se enfileiram na trava da carteira. Por isso o caso de uso relê a linha **logo depois da trava**: se a cópia da frente já gravou o efeito, a de trás a vê processada e responde `DUPLICATE_DELIVERY`. Sem a releitura, ela chegaria ao `markProcessed` (que só atualiza linha sem `processed_at`), não afetaria linha nenhuma e lançaria `ConcurrentModificationError`, convertido em `SERIALIZATION_FAILURE`: um `retry` espúrio.

**Com a carteira sem vaga, a inbox é lida antes da fila de admissão.** Com todas as vagas da carteira ocupadas na instância (ver "[Admissão por carteira](concurrency.md#admissão-por-carteira)"), a entrega lê antes a própria linha, numa transação curta só de leitura, com uma conexão do pool fora das vagas, como a API lê a key. Outro hash: `MESSAGE_ID_CONFLICT`; processada com o mesmo hash: `DUPLICATE_DELIVERY`; nos dois casos sem entrar na fila nem tocar a carteira. As duas respostas são definitivas porque a trigger de `inbox_messages` recusa mudar o hash, mudar uma linha processada e apagar uma linha. Sem linha, ou sem `processed_at`, a entrega entra na fila como qualquer outra. Com vaga livre, não há leitura prévia.

**`processed_at` quer dizer "o efeito desta mensagem está gravado".** Só é preenchido com o desfecho `RESULT` (transação nova ou replay). `IDEMPOTENCY_CONFLICT`, `EXTERNAL_TRANSACTION_CONFLICT` e `WALLET_NOT_FOUND` vão para a DLQ e confirmam a linha sem `processed_at`: marcada, uma queda entre o commit e o envio à DLQ faria a entrega repetida sair `DUPLICATE_DELIVERY`, com ack, sem a mensagem chegar à DLQ. Assim ela avalia de novo, chega ao mesmo desfecho (é determinístico) e vai para a DLQ.

**`MESSAGE_ID_CONFLICT`.** O mesmo `messageId` com outro payload é erro do produtor, permanente; tratar como duplicata apagaria em silêncio uma mensagem diferente (a alternativa descartada). O hash é o `payloadHash` dos campos de negócio, o da API (ver "[Hash do payload](domain.md#hash-do-payload)"): sem `idempotencyKey`, `occurredAt` e `type`, então os mesmos campos de negócio com outra key são a mesma mensagem. Custa um `SELECT` a mais, só numa entrega repetida.

#### `correlationId` e `causationId`

O `correlationId` é o atributo `correlationId`, se passar pela regra do header HTTP (`^[A-Za-z0-9._:-]{1,128}$`, contra injeção de linha de log); senão, o `MessageId` do SQS (o `brokerMessageId`), e só se nem esse passar, um UUID novo. O `MessageId` é o mesmo em todas as entregas, então uma mensagem sem o atributo (o formato da seção 10 não o traz) tem um `correlationId` só em todas as tentativas, na transação e nos eventos. **Alternativa descartada:** um UUID novo a cada entrega, que deixava as tentativas sem fio entre si. Depois de `dlq:redrive` o id se mantém, porque a cópia na DLQ o leva como atributo.

A regra tem uma definição só, `isCorrelationId` em `src/shared/correlation-id.ts` (middleware HTTP, publisher de eventos, entidade da transação), repetida em SQL pelo `CHECK` de `correlation_id`. Cada mensagem é tratada dentro desse contexto, então toda linha de log dela, inclusive a do caso de uso, sai com o `correlationId`. O `causationId` é o `messageId` do corpo; os dois vão para os eventos da outbox.

#### Recebimento

- **Long poll de uma mensagem.** `ReceiveMessage` com `MaxNumberOfMessages` 1 e `WaitTimeSeconds` 5, pedindo `ApproximateReceiveCount`, `MessageGroupId` e os atributos `correlationId`, `traceparent` e `tracestate` (os dois últimos continuam o trace do produtor). Prazo de 10 s.
- **Dez laços, uma mensagem em cada.** O consumidor roda 10 laços independentes por instância (`receivers`); cada um recebe uma mensagem, trata e só então recebe de novo. Uma mensagem presa (na trava da carteira ou na fila de admissão) segura só o seu laço (teste `consumer/held-wallet.test.ts`). Com 10 carteiras presas ao mesmo tempo, a instância para de receber até as travas soltarem ou as esperas estourarem, e as outras continuam; com mais presas que laços no total, as das livres esperam (medido com 3 instâncias: com 40 presas, p50 de 0,84 s e máximo de 5 s; com 12, igual a sem nenhuma).
- **A ordem do grupo é do SQS.** Enquanto uma mensagem de um grupo FIFO está em voo ou no backoff, o SQS não entrega outra do grupo, a nenhum laço nem instância. A de trás de um `RETRY` só é recebida depois que a da frente sai do grupo (ack ou DLQ): nenhuma mensagem é devolvida sem avaliação, e o `ApproximateReceiveCount` conta as avaliações dela (exceções em "[A limitação que sobra](#dlq-explícita-e-redrive-do-sqs)"). Conferido à mão no MiniStack 1.5.44, também com 8 recebimentos simultâneos (os testes de `consumer/` usam 3 laços); na AWS é o comportamento documentado das filas FIFO, não medido.
- **Alternativa descartada:** manter a opção de receber um lote e usar 1 em produção, uma configuração capaz de devolver sem avaliação as mensagens de trás de um retry, gastando as tentativas delas.
- **O custo: uma `ReceiveMessage` por mensagem.** Na AWS, uma fila FIFO fora do modo de alta vazão tem cota de 300 chamadas por segundo por ação (`SendMessage`, `ReceiveMessage`, `DeleteMessage`; com lote, 3.000 mensagens/s): o teto de consumo fica perto de 300 mensagens/s por fila, somando as instâncias, o que já valia para a `DeleteMessage`, sempre uma por mensagem. O modo de alta vazão eleva a cota para de 2.400 a 70.000 chamadas por ação, conforme a região ([cotas de mensagens do Amazon SQS](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/quotas-messages.html)); o bootstrap não o liga (não define `FifoThroughputLimit` nem `DeduplicationScope`).
- **No emulador e com a fila parada.** O emulador não aplica cota; na execução de referência, a fila consumiu 263 mensagens/s com 1 instância e 343 com 3, com o emulador (um processo Python só) perto de um núcleo (ver [`LOAD_TEST.md`](../LOAD_TEST.md)). Com a fila vazia, cada laço refaz a espera longa na hora: 2 `ReceiveMessage` vazias por segundo por instância (6 com 3), longe da cota.
- **O grupo é escolha do produtor.** O recomendado é `walletId`, a unidade de concorrência da seção 8, que a ferramenta de demonstração e o publisher usam. A correção não depende dele: a seção 8 trata a ordem do broker como otimização, e a garantia é a trava da carteira mais a inbox.
- **Visibilidade: a da fila, 30 s, sem renovar.** O tratamento leva milissegundos, e as esperas têm limite: a fila da carteira (até 5 s), uma conexão do pool (até 5 s, só com o pool cheio; também na leitura prévia da inbox) e a trava (até ~10 s atrás de outros esperadores; ver "[Timeouts por transação](concurrency.md#timeouts-por-transação)"). Somadas, cerca de 20 s, mais as instruções, cada uma até 15 s (`statement_timeout`), ou 20 s com o banco sem responder.
- **Passar dos 30 s é possível no pior caso.** A mensagem fica visível, outro laço (da mesma instância ou de outra) a recebe, com um recebimento a mais na contagem, e o insert dele na inbox (`INSERT ... ON CONFLICT DO NOTHING`, na transação do efeito) espera a primeira transação: `DUPLICATE_DELIVERY`, ou nova avaliação se a primeira terminou sem efeito. A exclusão da primeira cópia falha com o receipt handle vencido. **Alternativa descartada:** estender a visibilidade durante o tratamento, complexidade a mais para um caso que a inbox já cobre.

#### Classificação de cada desfecho

A regra: **ack quando o desfecho está gravado no banco (transação e evento) ou a mensagem já foi tratada; DLQ quando ela nunca poderá ser aplicada como está e nada a registrou como transação (precisa de uma pessoa); retry quando tentar de novo pode dar certo.** É a distinção da seção 10 entre negócio (terminal, ack), transitório (retry com backoff) e permanente (DLQ).

| Resultado do tratamento                                             | Disposição | `reason`                                 |
| ------------------------------------------------------------------- | ---------- | ---------------------------------------- |
| `RESULT` com `PROCESSED`, `REJECTED`, `PENDING_REFERENCE`, `FAILED` | ack        | o status                                 |
| `DUPLICATE_DELIVERY`                                                | ack        | `DUPLICATE_DELIVERY`                     |
| Um conflito ou `WALLET_NOT_FOUND` (abaixo)                          | DLQ        | o próprio desfecho                       |
| Corpo que não é JSON, ou envelope inválido                          | DLQ        | `INVALID_MESSAGE`                        |
| `InvalidCommandError` (o domínio recusou o comando)                 | DLQ        | `INVALID_COMMAND`                        |
| `PersistenceError` com SQLSTATE da classe 22 ou 23                  | DLQ        | `PERSISTENCE_ERROR`                      |
| `PersistenceError` de outra classe                                  | retry      | `PERSISTENCE_ERROR`                      |
| `TransientFailureError`                                             | retry      | o dela (`LOCK_TIMEOUT`, `CONNECTION`...) |
| Outro erro (`DomainError`, de programação), ou o tratador lança     | retry      | `UNEXPECTED_ERROR`                       |
| `retry` no recebimento de número igual ou maior que o limite        | DLQ        | `RETRIES_EXHAUSTED`                      |

- **Os ack.** `PROCESSED` é transação nova ou replay; `REJECTED`, com qualquer `failureCode`, é erro de negócio, terminal (seção 10), gravado com o evento de rejeição; `PENDING_REFERENCE` fica com o worker de referências; `FAILED` só aparece num replay. A duplicata não tem efeito.
- **Os permanentes**, sem nada gravado como transação: `IDEMPOTENCY_CONFLICT` (a key é de outro payload), `EXTERNAL_TRANSACTION_CONFLICT` (a transação do provedor chegou com outra key), `WALLET_NOT_FOUND` (o id é gerado por nós e não passa a existir depois), `MESSAGE_ID_CONFLICT` (o produtor reutilizou o `messageId`); erro de dado ou de integridade (classes 22 e 23) se repete igual.
- **Os retry.** A falha transitória (ver "[Classificação de falhas transitórias](concurrency.md#classificação-de-falhas-transitórias)") e o `PersistenceError` de outra classe podem passar; o erro desconhecido tenta até o limite de tentativas da seção 10 e então vai para a DLQ.
- **Os detalhes**, nunca com valores: `INVALID_MESSAGE` traz campos e regras; `INVALID_COMMAND`, a mensagem do erro de domínio, que nunca repete a entrada; `PERSISTENCE_ERROR`, `code X, constraint Y`; `UNEXPECTED_ERROR`, o nome do erro; `RETRIES_EXHAUSTED`, o `reason` da última tentativa e o detalhe dela, se houver.

**Por que conflito e carteira inexistente vão para a DLQ e não recebem ack.** Na API eles respondem 409 e 404; na fila não há a quem responder, nada fica gravado e nenhum evento sai: a DLQ é o único canal de volta. **Alternativa descartada:** ack com log e métrica, mais simples, mas o provedor nunca saberia.

- **A pilha.** Em `PERSISTENCE_ERROR` e `UNEXPECTED_ERROR` a disposição guarda só um código, então o tratador escreve `queue message handler failed` (`error`) com o nome do erro, o código e as linhas `at` da pilha, nunca a mensagem. O consumidor escreve a mesma linha, sem `messageId`, se o tratador lançar; como ele devolve disposição, não se duplicam.
- **O `detail` é limitado.** O tratador corta o `detail` de toda disposição que não é `ACK` em 1024 caracteres (`DEAD_LETTER_DETAIL_MAX_LENGTH`, o limite do atributo da DLQ, sem partir um par substituto), e o consumidor faz o mesmo com o de `RETRIES_EXHAUSTED`, que junta motivo e detalhe da última tentativa: o log e o atributo ficam no mesmo limite.
- **Métricas.** Uma falha transitória incrementa `transient_failures_total`, como na API, e o consumidor conta o `retry` em `queue_message_retries_total` por `reason` (inclusive `DEAD_LETTER_SEND_FAILED`, a cópia à DLQ que não pôde ser enviada).

#### Limite de tentativas e backoff

O limite é `SQS_MAX_RECEIVE_COUNT`, o número de recebimentos a partir do qual um `retry` vira envio explícito à DLQ: 10 no Compose, no `.env.example` e no CI (o schema aceita de 1 a 1000). A `RedrivePolicy` da fila usa o dobro, `min(2 × limite, 1000)` (`redriveMaxReceiveCount`): 20 com o padrão. Por quê: a contagem do SQS sobe a cada avaliação, mas também com as devoluções de um `SIGTERM` (a mensagem em tratamento no fim do prazo, ou a que um recebimento em andamento trouxe) e com as entregas que uma queda do processo deixou; com o dobro, o redrive do SQS é só a rede para a mensagem que derruba o processo antes de ter disposição. Acima de 500 a folga encolhe, e com 1000, o teto do SQS, não há folga.

**Trocar o limite pede o `setup` de novo.** O consumidor lê `SQS_MAX_RECEIVE_COUNT` na subida, mas a `RedrivePolicy` é um atributo da fila, gravado pelo `sqs:bootstrap` (`src/messaging/sqs/bootstrap-queues.ts`): até rodar `bun run setup` de novo com o valor novo (no Compose, `docker compose run --rm setup`), o broker segue com o dobro do valor antigo.

O backoff de um `retry` é uma troca de visibilidade (`ChangeMessageVisibility`) para `ceil(backoff(receiveCount) / 1000)` segundos, com a `exponentialBackoffMs` do domínio e teto de 300 s. No recebimento de número igual ou maior que o limite, o `retry` vira envio à DLQ com `RETRIES_EXHAUSTED`:

| Recebimento (`ApproximateReceiveCount`) | 1   | 2   | 3   | 4   | 5    | 6    | 7    | 8     | 9     | 10                         |
| --------------------------------------- | --- | --- | --- | --- | ---- | ---- | ---- | ----- | ----- | -------------------------- |
| Se der `retry`, volta depois de         | 1 s | 2 s | 4 s | 8 s | 16 s | 32 s | 64 s | 128 s | 256 s | vai para a DLQ, sem voltar |

A mesma curva vale para a mensagem cujo envio à DLQ falhou. Com o limite 10, do primeiro recebimento à DLQ são 1 + 2 + ... + 256 = 511 s, cerca de 8,5 minutos, mais o tempo de tratamento.

**Com o banco fora, nenhum laço recebe.**

- **A pausa.** Quando o tratador devolve `RETRY` por um motivo do banco inteiro (`DATABASE_DOWN_REASONS`, em `src/workers/database-dependency.ts`: `STATEMENT_TIMEOUT`, `IDLE_IN_TRANSACTION_TIMEOUT`, `CONNECTION`, `DATABASE_UNAVAILABLE`, `TOO_MANY_CONNECTIONS`, `POOL_EXHAUSTED`), a mensagem recebe o backoff de sempre e os 10 laços param antes do próximo recebimento (`warn` `queue receiving paused`, com `reason`).
- **A volta.** O primeiro laço que encontra a pausa testa o banco com uma transação vazia do `TransactionRunner` (o pool e o caminho das mensagens, não o do readiness), com 1 s, 2 s, 4 s... até 30 s (`maxFailureDelayMs`) entre as tentativas. Quando ela responde, sai `queue receiving resumed` (`info`, com `failedProbes` e `pausedMs`) e todos voltam a receber. O `stop()` encerra a pausa na hora.
- **O efeito.** Uma queda longa do banco não gasta mais as tentativas da fila (teste `consumer/database-outage.test.ts`: o PostgreSQL fora por mais tempo que as 3 tentativas de uma mensagem, e nada na DLQ). As mensagens esperam na fila principal, com a retenção padrão de 4 dias: uma queda mais longa perderia mensagens.
- **O que a queda ainda gasta.** A mensagem cujo `RETRY` liga a pausa gasta uma tentativa, porque o limite é aplicado logo depois (`holdReceivingIfDown`, então `withinLimit`); se era o último recebimento permitido, vai para a DLQ com `RETRIES_EXHAUSTED`. O mesmo vale para as que os outros laços já tinham recebido: até 10 por instância, uma vez cada por queda.
- **Pool esgotado também pausa** o consumidor da instância inteira (por exemplo, com carteiras quentes da HTTP). A verificação disputa o mesmo pool, esperando até 5 s por conexão (`POOL_ACQUIRE_TIMEOUT_MS`), e com o intervalo crescente entre verificações a pausa pode durar mais que a disputa.
- **Os outros motivos contam como tentativa:** `LOCK_TIMEOUT`, `DEADLOCK` e `SERIALIZATION_FAILURE` (conflito de uma carteira, como no worker de referências), `UNEXPECTED_ERROR` e o resto. **Alternativa descartada:** uma métrica própria para a pausa; `queue_message_retries_total` já conta o retry que a detectou.
- **Como se vê a pausa.** Ela não aparece no readiness (os workers não entram nele) nem tem métrica, e para o operador parece uma fila ociosa. O que a mostra é a linha `queue receiving paused` sem a `queue receiving resumed` depois, e `sqs_queue_messages{queue="wager-transactions.fifo",state="visible"}` crescendo.

**Por que 10 e não 5.** A seção 3 diz que o PostgreSQL e o SQS podem ficar temporariamente indisponíveis. Com 5, a mensagem iria para a DLQ em 15 s (1 + 2 + 4 + 8), menos do que um reinício do PostgreSQL leva; esse era o motivo. Com a pausa, o banco fora não gasta mais tentativas, e os cerca de 8,5 minutos valem para as falhas da própria mensagem (trava, deadlock, serialização, erro inesperado) e para um banco sobrecarregado que ainda responde à transação vazia. Mais que isso pararia o grupo da carteira tempo demais; a DLQ é o lugar da mensagem que espera uma pessoa. A comparação com os cerca de 18,5 minutos do worker de referências só vale com o limite 10 (ver "[O backoff e o limite](#o-backoff-e-o-limite)").

#### DLQ explícita e redrive do SQS

- **Envio explícito à DLQ**, para tudo o que o consumidor classifica: o permanente, na hora, e o transitório, no limite. A cópia leva o motivo, e o grupo FIFO é liberado na hora; só com o redrive do SQS, uma mensagem envenenada seguraria o grupo por (limite × visibilidade).
- **Redrive do SQS** (o dobro do limite) como rede de proteção, só para o que o consumidor não classifica: o processo morre no tratamento toda vez, ou a exclusão e a troca de visibilidade falham sempre. Uma mensagem que derruba o processo o derruba até 20 vezes com o padrão. A cópia que o SQS move mantém corpo, grupo e atributos, sem motivo. O redrive acontece num recebimento, então o consumidor segue lendo a fila de origem.

A ordem do envio explícito é `SendMessage` na DLQ e só depois `DeleteMessage` na origem. Se o envio falhar:

- **A mensagem não é excluída.** O consumidor loga `queue call failed` (`operation: SendMessage`), conta `queue_message_retries_total{reason="DEAD_LETTER_SEND_FAILED"}` e troca a visibilidade pelo backoff de um retry, `retryVisibilitySeconds(receiveCount)`. O grupo espera por ela: nenhuma de trás é entregue enquanto ela está no backoff, sem o qual o grupo giraria sobre ela.
- **É registrada como o retry que virou.** `queue message handled` sai em `warn`, e não em `error`: `disposition: "RETRY"`, `reason: "DEAD_LETTER_SEND_FAILED"` e `detail` com o motivo que a DLQ teria recebido (por exemplo `WALLET_NOT_FOUND` ou `RETRIES_EXHAUSTED: LOCK_TIMEOUT`). `queue_message_handling_seconds` registra `disposition="RETRY"`, e o span leva `app.disposition=RETRY` e `app.disposition_reason=DEAD_LETTER_SEND_FAILED`. Só o envio que deu certo conta em `queue_messages_dead_lettered_total` e escreve a linha em `error`.
- **Nada se perde nem se duplica.** A inbox impede efeito duplo, e conflito e carteira inexistente avaliam de novo porque a linha ficou sem `processed_at`. O teste com o `SendMessage` da DLQ falhando num proxy está em "[Testes da mensageria](tests.md#testes-da-mensageria)".

**A limitação que sobra.**

- **Recebimentos que não são culpa da mensagem.** A contagem do SQS ainda sobe assim em três casos: a devolução num `SIGTERM` (uma por mensagem e por parada), a entrega que uma queda do processo deixou e o recebimento em que a queda do banco foi percebida. As devoluções esperam os recebimentos em andamento da própria instância terminarem, para que outro laço dela não pegue a mensagem de novo.
- **Banco sobrecarregado.** A pausa só sabe se o banco responde a uma transação vazia: num banco que a responde mas estoura as instruções (`STATEMENT_TIMEOUT`), cada mensagem gasta uma tentativa a cada ciclo de pausa.
- **O caso extremo.** O envio à DLQ falha do recebimento do limite em diante, cada recebimento a mais com um backoff de até 300 s. Quando a contagem passa do limite do redrive (20 com o padrão; o SQS move a mensagem no recebimento seguinte ao 20º, dezenas de minutos depois), o SQS leva à DLQ a mensagem da frente, sem motivo; as de trás não foram recebidas e seguem no grupo. Essa contagem é a do SQS, não observada na AWS (ver "[Limitações conhecidas](limitations.md#limitações-conhecidas)").

**O que vai para a DLQ.** O corpo original, sem alteração (para ser reenviado depois de corrigido), o `MessageGroupId` da origem e, como `MessageDeduplicationId`, o `MessageId` do SQS de origem: dois envios da mesma entrega viram uma cópia só. O corpo vai porque é a própria mensagem, numa fila do mesmo nível de confiança; a regra da seção 12 é para logs, e nenhum log o leva. A cópia fica 14 dias (ver "[As três filas](#as-três-filas)"). Os atributos (`src/messaging/sqs/dead-letter.ts`):

| Atributo           | Tipo             | Conteúdo                                 |
| ------------------ | ---------------- | ---------------------------------------- |
| `deadLetterReason` | String           | O `reason` da tabela de classificação.   |
| `deadLetterDetail` | String, opcional | O detalhe do motivo, sem valor recebido. |
| `sourceMessageId`  | String           | O `MessageId` na fila de origem.         |
| `sourceQueue`      | String           | O nome da fila de origem.                |
| `receiveCount`     | Number           | O `ApproximateReceiveCount` da mensagem. |
| `correlationId`    | String           | O da mensagem.                           |
| `deadLetteredAt`   | String           | Instante do envio, em ISO-8601.          |

O `deadLetterDetail` é o detalhe da disposição (ver "[Classificação de cada desfecho](#classificação-de-cada-desfecho)"): nunca a mensagem de um erro do banco ou de programação, nem valor recebido, cortado em 1024 caracteres sem partir um par substituto (surrogate pair), igual ao do log, e omitido quando vazio, porque o SQS recusa atributo vazio.

#### Devolver mensagens da DLQ (`dlq:redrive`)

`bun run dlq:redrive -- [--limit <n>]` move as mensagens da DLQ para a fila de transações, na ordem em que a DLQ as entrega, sem escolher por motivo e sem segurar nenhuma (cada recebimento pede só quantas faltam). Cada uma vai com o mesmo corpo, o mesmo `MessageGroupId` e os atributos `correlationId`, `traceparent` e `tracestate` quando existem, com um `MessageDeduplicationId` novo: com o da cópia, a fila FIFO descartaria o reenvio em silêncio na janela de 5 minutos. A mensagem só sai da DLQ depois do envio confirmado.

- **Quem impede efeito duplo** é a inbox mais os índices únicos, não o broker. A mensagem que esgotou as tentativas por falha transitória não tem linha na inbox (cada tentativa desfez tudo) e é aplicada; a de efeito gravado sai `DUPLICATE_DELIVERY`. Se a execução cai entre o envio e a exclusão, a mensagem fica nas duas filas, e a seguinte a reenvia como duplicata.
- **O limite.** Move no máximo o menor entre `--limit` (padrão 10) e a profundidade da DLQ lida no começo (`ApproximateNumberOfMessages`), e para num recebimento vazio. Assim termina mesmo com o consumidor rodando e uma mensagem permanente voltando.
- **Erro permanente.** Volta à DLQ quando o consumidor o avalia de novo: inofensivo, mas repete `queue message handled` em `error` e incrementa `queue_messages_dead_lettered_total`. Para ver a DLQ antes: `sqs_queue_messages{queue="wager-transactions-dlq.fifo"}` e `queue_messages_dead_lettered_total` por `reason`.
- **O resumo.** Com código de saída 0 ou 1, uma linha JSON no stdout traz o movido, em total e por motivo (`deadLetterReason`, ou `UNKNOWN` na cópia sem motivo que o redrive do SQS move), por exemplo `{"moved":3,"reasons":{"RETRIES_EXHAUSTED":2,"INVALID_MESSAGE":1}}`, sem corpo, key, valor nem jogador. Uma falha escreve também uma linha no stderr, só com `safeErrorFields`, sem a pilha.
- **Códigos de saída.** `0` terminou. `1` falhou (SQS, fila inexistente, envio ou exclusão), com o resumo do já movido. `2` argumento ou configuração inválidos (no host, sem o `.env`, por exemplo; o README a roda no container): só a linha de erro, que nomeia a opção ou variável e a regra sem repetir o digitado.
- **Enviada e não excluída.** Se a exclusão na DLQ falhou depois do envio, a mensagem está nas duas filas: a execução para, o resumo traz `sentNotDeleted: 1` (por exemplo `{"moved":0,"reasons":{},"sentNotDeleted":1}`) e a linha de erro, `errorName: "DeadLetterNotDeleted"`, com o nome e o código do erro do SDK em `causeName` e `causeCode`. Rodar de novo é seguro: a inbox aplica a segunda cópia como duplicata.
- **Depois de uma falha**, o recebido e não movido volta quando a visibilidade da DLQ (30 s) vence. A ferramenta não tem tracing, para não trocar o `traceparent`; como a cópia na DLQ leva só o `correlationId`, a mensagem devolvida começa um trace novo.
- **Ordem.** A mensagem devolvida entra no fim do grupo, depois das mais novas da mesma carteira já aplicadas.

#### Ack só depois do commit, e cada ponto de queda

`execute` só resolve depois do `COMMIT`, e o consumidor só exclui a mensagem depois de o tratador devolver a disposição. Em cada ponto de queda:

- **Morre antes do `COMMIT`:** o PostgreSQL desfaz; a mensagem volta quando a visibilidade (30 s) vence e é tratada normalmente.
- **Depois do `COMMIT`, antes do `DeleteMessage`:** volta depois de 30 s com a inbox processada: `DUPLICATE_DELIVERY` e ack, sem efeito duplicado (seção 13, item 5).
- **Durante o `COMMIT` (resultado incerto):** a falha de conexão vira `TransientFailureError` e `retry`; se o commit chegou, a entrega seguinte é `DUPLICATE_DELIVERY`, senão aplica.
- **O `DeleteMessage` falha** (rede, prazo de 10 s): `queue call failed` (`warn`), e a mensagem volta depois da visibilidade como `DUPLICATE_DELIVERY`; até lá, o SQS não entrega nada do grupo. O consumidor não repete a exclusão: a entrega repetida resolve.
- **Receipt handle vencido:** o SQS responde `ReceiptHandleIsInvalid` (visto no emulador; vale também para a troca de visibilidade) e a mensagem continua na fila, como acima.
- **A troca de visibilidade de um `retry` falha:** `queue call failed`; a mensagem volta quando a visibilidade que já tem (30 s) vence, e não depois do backoff.
- **Depois do `COMMIT` de um desfecho de DLQ, antes do envio:** a inbox ficou sem `processed_at`, e a entrega seguinte chega ao mesmo desfecho e à DLQ.
- **O envio à DLQ falha:** não é excluída, recebe o backoff de um retry (`DEAD_LETTER_SEND_FAILED`) e o grupo espera; a DLQ recebe a cópia quando o envio passar.
- **O tratador lança:** `retry` com `UNEXPECTED_ERROR` até o limite; no limite, DLQ.
- **O processo morre no tratamento, toda vez:** nenhuma disposição; no `maxReceiveCount` da fila (20 com o padrão), o redrive do SQS a move para a DLQ, sem motivo. Volta com `bun run dlq:redrive` e conta como `UNKNOWN`.
- **O prazo de drenagem do `SIGTERM` vence no tratamento:** devolvida (visibilidade 0), sem aplicar a disposição tardia; se a transação ainda confirmar, a entrega seguinte é `DUPLICATE_DELIVERY`. A devolução tem 1 s além do prazo; passado ele, a mensagem volta pela visibilidade.

"Morre depois do commit e antes do ack" e "a mesma mensagem enviada duas vezes com ids de deduplicação diferentes" têm testes de integração; o primeiro também com um processo morto de verdade, que volta a outra instância como `DUPLICATE_DELIVERY`, sem segundo débito (ver "[Várias instâncias e falhas, com processos](tests.md#várias-instâncias-e-falhas-com-processos)").

#### Encerramento: `SIGTERM`

A seção 10 manda concluir as mensagens em andamento ou devolver a visibilidade. Com `enableShutdownHooks([], { useProcessExit: true })` (`main.ts`), o `SIGTERM` chama `app.close()` e, terminados os ganchos, `process.exit(0)` (1 se um gancho falhar), sem esperar exportação de tracing pendente. O NestJS 12.6.3 executa, em ordem: `onModuleDestroy`, `beforeApplicationShutdown` (módulo por módulo), o fechamento do servidor HTTP e `onApplicationShutdown` (o ORM fecha, o cliente SQS é destruído, o tracing para e os logs drenam). Os workers param em `beforeApplicationShutdown`, com banco e SQS abertos, e o `WorkersModule`, um dono só, para os três ao mesmo tempo: com um dono por worker, cada espera começaria depois da anterior.

`SqsQueueConsumer.stop()`:

1. Os 10 laços param de receber, e uma pausa por banco fora termina na hora.
2. Os recebimentos em andamento (até 5 s) **não são abortados**: o que trouxerem é devolvido na hora (visibilidade 0), sem tratamento. As devoluções esperam todos os recebimentos em andamento da instância terminarem, para que outro laço dela não receba, e conte, a mensagem de novo. Abortar um long poll arriscaria deixar invisível, até o fim da visibilidade, uma mensagem já entregue; no emulador o aborto não tem esse efeito, mas ele não é a AWS (ver "[Limitações conhecidas](limitations.md#limitações-conhecidas)").
3. Cada laço termina a mensagem que tem em mãos; nada de trás no grupo foi recebido.
4. Se, `drainTimeoutMs` (10 s) depois do `stop()`, ainda há mensagens em tratamento, elas são devolvidas (visibilidade 0), sem aplicar a disposição tardia.
5. As chamadas ao SQS do encerramento têm o prazo de 10 s, cortado em `drainTimeoutMs` mais 1 s (`RELEASE_GRACE_MS`): aí toda chamada em andamento é abortada e o `stop()` resolve. Com o SQS pendurado, o que não foi devolvido volta pela visibilidade, e a inbox cobre a entrega repetida.
6. `worker stopped` (`info`) é uma linha só para os 10 laços, com `finishedInTime`, `released` (as que um recebimento em andamento trouxe depois do `stop()`, devolvidas sem tratamento) e `unfinished` (em tratamento no prazo). `finishedInTime` só é verdadeiro se os laços, devoluções incluídas, terminaram antes de `drainTimeoutMs`.

**O publisher e o worker de referências** param com `PollingLoop.stop(10 s)`: não começam passada nova, cortam a pausa e esperam até `stopTimeoutMs` pela passada em andamento (`worker stopped` traz `finishedInTime`). O `stop()` aborta o sinal da passada: o worker de referências o confere entre candidatas e para depois da candidata em andamento, então espera no máximo uma espera de trava (5 s, ou até ~10 s com outros esperadores; ver "[Timeouts por transação](concurrency.md#timeouts-por-transação)") mais o resto da transação. O publisher ignora o sinal: a passada dele é um lote só.

**A HTTP continua atendendo enquanto os workers drenam**, inclusive conexões novas: responder 503 em **todas** as rotas (a opção `return503OnClosing` do adaptador Express, que não usamos) cortaria pedidos que ainda podem ser atendidos. O readiness responde 503 com `status: shutting_down` desde o começo do encerramento, para um balanceador parar de mandar pedidos (ver "[Health](observability.md#health)", em "[Logs e métricas](observability.md#logs-e-métricas)"). Conexão nova só é recusada a partir do fechamento do servidor HTTP.

**O servidor HTTP fecha sem depender dos clientes.** O `server.close()` do NestJS fecha as conexões ociosas, mas deixa aberta, depois da resposta, a que estava ocupada; um cliente que a reutiliza (o pool do `fetch`, um balanceador, um health check a cada 150 ms) segurava o fechamento até o `SIGKILL` dos 30 s que o Compose dava então (código 137). Por isso `main.ts` usa o `DrainingExpressAdapter` (`src/http/draining-express-adapter.ts`), com outro `close()`:

1. Registra `http server closing` (`info`, com `requestsInProgress`), deixa de aceitar conexões e fecha as ociosas (`closeIdleConnections()`).
2. Responde com `Connection: close` a cada pedido em andamento e a cada pedido novo por uma conexão aberta, que fecha depois da resposta normal.
3. Se, `HTTP_DRAIN_TIMEOUT_MS` (10 s) depois, sobrar conexão aberta, registra `http server drain timed out` (`warn`, com `timeoutMs` e `requestsInProgress`) e fecha todas (`closeAllConnections()`). O prazo é o que o consumidor dá a uma mensagem, porque um pedido espera as mesmas travas.

**Um pedido que passa do prazo do servidor** fica sem resposta, e isso pode acontecer: ele pode esperar até 5 s pela vaga da carteira, até 5 s por uma conexão e até ~10 s pela trava, inclusive um que estava na fila de admissão quando o encerramento começou. A transação dele segue e pode confirmar; o reenvio com a mesma `Idempotency-Key` recebe o resultado gravado (replay), ou é aplicado se ela não confirmou.

**Alternativas descartadas:** `forceCloseConnections` do NestJS, que destrói as conexões no começo do `close()` e corta o pedido em andamento sem resposta; e só `closeIdleConnections()`, que no Bun não fecha a conexão ocupada. **O que sobra:** uma resposta cujos cabeçalhos saíram antes do fechamento não ganha `Connection: close`, e a conexão fecha no pedido seguinte, no keep-alive do Bun (5 s) ou no prazo de 10 s; e o prazo de 10 s só foi exercitado, encurtado, num teste de unidade.

**O prazo, contra o `stop_grace_period` de 45 s das instâncias no Compose.** As fases vêm uma depois da outra:

- **Workers, em paralelo: até ~11 s.** A drenagem do consumidor (10 s) mais 1 s das devoluções; o recebimento em andamento (5 s) e o `stopTimeoutMs` dos outros dois (10 s) cabem nisso. A HTTP segue atendendo, e aceitando pedidos novos.
- **Servidor HTTP: até 10 s** (`HTTP_DRAIN_TIMEOUT_MS`).
- **`orm.close()`** espera cada conexão em uso até o fim da instrução: até ~10 s numa espera de trava (duas aquisições, cada uma com o `lock_timeout` de 5 s), 15 s numa instrução (`statement_timeout`), 20 s com o banco sem responder (`QUERY_TIMEOUT_MS`; o `ROLLBACK` falha na hora, porque a conexão é fechada; ver "[Consulta sem resposta](concurrency.md#consulta-sem-resposta)"). Um pedido cortado que ainda estava na fila da carteira não pega conexão: o `pg-pool` recusa `connect()` depois de `end()`. Fechar uma conexão ociosa não tem prazo próprio: o `end()` do cliente `pg` manda o fim da sessão e espera o socket fechar, o que um banco mudo pode não fazer (não medido).
- **Tracing: até 2 s** (`STOP_TRACING_TIMEOUT_MS`). **Logs: até 1 s** (`DRAIN_LOGS_TIMEOUT_MS`).

**O pior caso cabe nos 45 s, menos com o banco sem responder.** Com um pedido cortado esperando trava: 11 + 10 + 10 + 2 = 33 s, mais até 1 s dos logs, cerca de 34 s, dentro dos 45 s. Com o banco sem responder, a instrução do pedido cortado vai a 20 s: 11 + 10 + 20 + 2 + 1 ≈ 44 s, no limite, mais o fechamento das conexões ociosas, que não tem prazo. São prazos somados, não medidos. Passado o prazo, o Compose manda `SIGKILL` (saída 137), e a recuperação é a de uma queda de processo: a transação em voo confirma antes ou o PostgreSQL a desfaz; a mensagem não confirmada volta pela visibilidade e a inbox cobre a reentrega; o pedido cortado se resolve pelo reenvio com a mesma key. As últimas linhas de log ainda na fila podem se perder (inferido: `flushLogs` roda no `exit`, que o `SIGKILL` não executa).

**O que foi medido**, antes da troca para 10 laços de recebimento (os testes estão em "[Várias instâncias e falhas, com processos](tests.md#várias-instâncias-e-falhas-com-processos)"):

- `docker compose stop app`, com os workers ligados e sem mensagens em voo: cerca de 4 s, código 0 (o recebimento em andamento permite de 0 a 5 s).
- Um pedido HTTP em voo esperando uma trava e um health check keep-alive a cada 150 ms nas três instâncias: sem o adaptador, código 137 aos 30,2 s em 5 de 5 execuções no Compose (com o prazo de 30 s de então); com ele, código 0 em 5,0 a 9,7 s.
- `SIGTERM` real num processo separado, no Linux (`test/processes/graceful-shutdown.test.ts`, `harness.test.ts`, `restart.test.ts`): ociosa, cerca de 5 s (o long poll em andamento); com uma mensagem em tratamento, de 84 a 92 ms, com ela concluída; com a mensagem esperando uma trava que o teste segura, cerca de 5,0 s, até o `LOCK_TIMEOUT` e o backoff de um retry. Esses 5 s são de uma aquisição só (ela é a única esperando aquela trava); atrás de outros esperadores, seriam até ~10 s.
- Uma aposta HTTP esperando a trava, com um health check keep-alive na mesma conexão: código 0 cerca de 70 ms depois do sinal (o proxy faz o `ReceiveMessage` falhar, para o consumidor parar logo), e a aposta recebe `200 PROCESSED` com `Connection: close`. No Windows o teste fica pulado: o Bun encerra o filho na hora.
- `test/integration/consumer/stop-deadline.test.ts`: com o SQS pendurado, o `stop()` resolve cerca de um segundo depois do prazo de drenagem, com `finishedInTime` falso. O fechamento do servidor HTTP tem 5 testes de unidade (`src/http/draining-express-adapter.spec.ts`). O pior caso da parada segue sem medição.

### Publisher da outbox

#### Uma passada

Uma passada, `OutboxPublisher.publishDue()`, é **uma transação SQL só**:

1. `claimDue(now, batchSize)`: as linhas pendentes e vencidas, em ordem de `occurred_at` e `id`, com `FOR UPDATE SKIP LOCKED`, travadas até o fim da transação.
2. Um `SendMessageBatch` com o lote.
3. Para cada linha, em ordem: publicada vira `markPublished`; recusada vira `scheduleRetry`. Um único `outbox.updateAll` grava o lote inteiro, um statement em vez de um `UPDATE` por linha.
4. `COMMIT`. Métricas e logs da passada só saem depois dele.

**A publicação acontece com a transação aberta e as linhas travadas.** A trava é a reivindicação, sem coluna nova: outro publisher pula essas linhas (`SKIP LOCKED`), e um publisher que morre as solta, porque o PostgreSQL desfaz a transação da sessão que acaba. O custo é uma conexão e uma transação abertas durante um `SendMessageBatch`: 10 s de prazo e, na primeira passada, mais 10 s da consulta da URL, cerca de 20 s, abaixo dos 30 s do `idle_in_transaction_session_timeout`. Nenhuma trava de carteira entra nisso: o caminho do dinheiro nunca espera pelo publisher. **Alternativa descartada:** uma coluna de concessão (`claimed_until`) e publicar fora da transação, com migration e lógica de expiração, para a mesma garantia de "pelo menos uma vez".

**Nunca antes do commit** (restrição 4 da seção 5): a linha da outbox só fica visível para `claimDue` depois que a transação de negócio confirma (`READ COMMITTED`), o que `test/integration/persistence/atomicity.test.ts` e `test/integration/outbox/uncommitted-event.test.ts` provam.

#### O que vai na mensagem

| Campo                    | Valor                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------- |
| `Id`                     | O `eventId`, o id da linha da outbox.                                                             |
| `MessageDeduplicationId` | O `eventId`: um envio repetido depois de uma falha é descartado pela fila.                        |
| `MessageGroupId`         | O `walletId` do payload: os eventos de uma carteira num grupo só. Sem um válido, o `aggregateId`. |
| Corpo                    | O `payload` da linha, em JSON.                                                                    |
| Atributos                | `eventType` e, quando segue a regra do header, `correlationId`.                                   |

O grupo por `walletId`, a unidade de concorrência, deixa os eventos de uma carteira em ordem dentro de uma passada; para o SQS, um `walletId` válido tem 1 a 128 caracteres ASCII imprimíveis, sem o espaço.

**O escape de U+FFFE e U+FFFF.** O `JSON.stringify` não escapa os dois, e o SQS os recusa no corpo; como `isStorableText` os deixa entrar nos textos do provedor (`playerId`, `roundId`...), um evento com um deles seria recusado para sempre. `toSqsMessageBody` troca os dois pelo escape de JSON de seis caracteres (`\ufffe` e `\uffff`), que o `JSON.parse` lê de volta como o mesmo valor; um teste de integração confere o corpo.

#### Falhas e backoff

- **A chamada inteira falhou** (rede, prazo, fila inexistente): a passada não grava nada (as linhas seguem vencidas, com `attempts` e `next_attempt_at` intactos), e o erro é relançado fora da transação para o laço registrar `worker pass failed` e recuar (1 s, 2 s, ... até 30 s). Quando o broker volta, os eventos saem na passada seguinte. `outbox_publish_retries_total` sobe uma vez por evento, com o `code` do erro como `reason`, ou o `name` (`QueueDoesNotExist` para a fila apagada), ou `UNKNOWN_ERROR`, nunca a mensagem, e sem a linha `outbox event publish failed` por evento.
- **Por que não o backoff por linha nesse caso.** Ele chega a 300 s e trataria uma queda do broker como falha de cada evento, que esperaria o próprio `next_attempt_at` com o broker de volta. O erro sai da transação porque, dentro dela, o executor classificaria um `ECONNREFUSED` do SQS como falha de conexão com o banco.
- **Falha parcial:** só as entradas de `Failed` recebem `scheduleRetry`, com o `Code` do SQS, e também as que faltaram na resposta (`MISSING_RESULT`). Uma recusa vale mais que um sucesso para o mesmo id, porque publicar de novo é inofensivo e perder um evento não é.
- **Backoff por linha:** o de `scheduleRetry` do domínio, a curva de "[Inbox e outbox](domain.md#inbox-e-outbox)": 1 s, 2 s, 4 s, ... até 300 s.
- **Sem limite de tentativas.** A seção 3 proíbe perder evento confirmado, e desistir é perder. Passado o teto, uma entrada recusada é tentada a cada 5 minutos para sempre (com a chamada inteira falhando, até a cada 30 s). Fica visível em `outbox_publish_retries_total` (por `reason`), em `worker pass failed`, em `outbox event publish failed` (`warn`, com `attempts` e, quando o payload os traz, `correlationId`, `walletId` e `providerId`, sem o payload) e no lag. **Alternativa descartada:** um estado de descarte na outbox, que exigiria migration, tiraria o evento do fluxo e pediria um processo manual.
- **O envio deu certo e o commit falhou** (banco fora): as linhas seguem não publicadas e saem de novo com o mesmo `MessageDeduplicationId`. O SQS descarta a cópia na janela de deduplicação; passada a janela, quem deduplica é o consumidor dos eventos, pelo `eventId` (seção 11, "uma publicação duplicada continua segura"). `test/integration/outbox/duplicate-delivery.test.ts` prova isso sem a deduplicação do broker: o consumidor de referência (`reference-consumer.ts`) deduplica pelo `eventId`, grava o id com o efeito, apaga a mensagem só depois e move o saldo por `walletVersion`, o contrato que um consumidor real dos eventos segue.
- **Uma passada que lança** cai no backoff do laço; `test/integration/workers/postgres-outage.test.ts` derruba o PostgreSQL com os três workers rodando.

#### Vários publishers

- **Sem perder.** Uma linha fica pendente até a transação que a marcou confirmar; morrer em qualquer ponto a deixa reivindicável.
- **Sem duplicar indefinidamente.** Todo envio bem-sucedido termina em `markPublished` na mesma transação. Uma duplicata só aparece depois de uma falha entre o envio e o commit, e é descartada pelo SQS, na janela dele, e pelo consumidor, depois.
- **Conjuntos disjuntos.** `SKIP LOCKED`. Dois publishers sobre a mesma outbox, com o envio num portão que só solta com os dois dentro, reivindicam conjuntos disjuntos, cada `eventId` sai uma vez e toda linha é publicada; entre processos, `test/processes/multi-instance.test.ts` faz o mesmo sem depender do intervalo de polling (ver "[Testes da mensageria](tests.md#testes-da-mensageria)").
- **A ordem entre publishers não é garantida, e aceitamos isso.** Um publisher reivindica de e1 a e10 e outro, ao mesmo tempo, de e11 a e20; se e3 e e15 são da mesma carteira, o segundo pode enviar primeiro. Uma entrada que falhou e sai depois também chega depois de eventos mais novos da carteira. A seção 8 trata a ordem do broker como otimização, e os consumidores dos eventos já precisam tolerar mensagens fora de ordem: todo evento tem `eventId`, e o `WalletBalanceChanged` leva `walletVersion`, a ordem verdadeira (`duplicate-delivery.test.ts` reproduz o caso com dois publishers reais). **Alternativa descartada:** reivindicar por agregado (uma trava por carteira, ou "a mais antiga pendente de cada grupo"), mais complexo e com disputa entre publishers.

#### O cenário de 5 passos da seção 11

1. **O PostgreSQL confirma o commit.** A transação de negócio grava a linha da outbox junto (ver "[Casos de uso](use-cases-and-api.md#casos-de-uso)").
2. **O processo morre antes de publicar.** A linha fica pendente; se morrer com a reivindicação aberta, o PostgreSQL desfaz e solta a trava.
3. **Outra instância assume.** O `claimDue` de outro publisher pega as linhas soltas.
4. **O evento é publicado.** `SendMessageBatch` e `markPublished` na mesma transação.
5. **Uma publicação duplicada continua segura.** O mesmo `MessageDeduplicationId`, o `eventId`; passada a janela, o consumidor que deduplica pelo `eventId` (`duplicate-delivery.test.ts`).

A prova de integração tem duas variantes: (a) nenhum publisher rodou; (b) um publisher envia o lote de verdade e lança antes do commit, como se morresse. Um segundo `OutboxPublisher`, com outras conexões, não recebe nada enquanto a reivindicação do primeiro está aberta e depois publica tudo (`published_at` em todas as linhas), com uma mensagem por `eventId` na fila. A morte de verdade (`SIGKILL`) está em `test/processes/outbox-crash.test.ts`: o publisher morre com o lote preso antes de o broker vê-lo, ou depois de o broker aceitar o lote e antes de saber disso, e a fila fica com uma mensagem por evento (ver "[Várias instâncias e falhas, com processos](tests.md#várias-instâncias-e-falhas-com-processos)").

### Worker de referências pendentes

A seção 7.1 manda reprocessar `PENDING_REFERENCE` com um worker agendado, backoff exponencial, um limite de tentativas definido e justificado e, no limite, um `REJECTED` com evento. O worker é `RetryPendingReferencesUseCase`, que o laço chama a cada passada.

#### Como uma passada trabalha

`findDuePendingReferences(now, 20, { skipWhileLocked })` lê, num `run` próprio e sem esperar trava, as transações em espera com `next_attempt_at` vencido, **com as carteiras se revezando numa cabeça limitada**:

- **A cabeça.** Pelo índice parcial `wager_transactions_due_reference_idx`, as que vencem primeiro (`next_attempt_at, id`), até 50 lotes (`DUE_READ_HEAD_BATCHES`: 1.000 linhas), já sem as carteiras travadas da janela de carteira presa (abaixo).
- **O revezamento**, só dentro da cabeça: a primeira vencida de cada carteira, depois a segunda de cada uma, e assim por diante (`row_number() OVER (PARTITION BY wallet_id ORDER BY next_attempt_at, id)`, depois `next_attempt_at, id`). Dentro de uma carteira vale a ordem do vencimento, a única que importa, porque uma referência é sempre da mesma carteira.
- **Por quê.** Lendo só as 20 primeiras da tabela, uma carteira com 20 ou mais vencidas enchia o lote; presa por outra sessão, nada era resolvido e as outras nunca entravam. Com o revezamento ela ocupa um lugar, e não vinte.
- **O custo não depende do número de vencidas.** Em tabela sintética, à parte, com 200 mil e com 1 milhão: o mesmo plano (a varredura para em 1.001 linhas, ordenação em memória), 2,3 a 2,4 ms no PostgreSQL e 4,7 a 6,9 ms por chamada completa (com `BEGIN`, timeouts e `COMMIT`, sem a primeira de cada série).
- **O que se perde:** uma carteira fora da janela de carteira presa com mais de 1.000 vencidas na frente ocupa os lotes até esvaziar (20 linhas resolvidas ou reagendadas por passada, as reagendadas para trás). As outras esperam, mas não param.

Depois, **para cada candidata, em sequência, num `run` próprio**:

1. **Reivindicação** da linha (`claimPendingReference`: `SELECT ... FOR NO KEY UPDATE SKIP LOCKED`, ainda `PENDING_REFERENCE`). Sem linha de volta (outra instância está com ela, ou já foi resolvida), `SKIPPED`, sem esperar nem tocar na carteira.
2. `lockById` da carteira, que espera como no caso de uso de aplicar.
3. Um único `now`, lido logo depois da trava e usado pela transação, pelo lançamento e pelos eventos.
4. **Releitura** da transação (`findById`) sob as duas travas. Fora de espera, ou não vencida: `SKIPPED`.
5. A decisão pela mesma classe do caso de uso de aplicar (`WagerTransactionSettlement`: jogador, moeda, política de referência, movimento de saldo), para a regra de negócio não existir em dois lugares.
6. Decidida (`PROCESSED` ou `REJECTED`), a transação é gravada **antes** do `applyMovement`, porque a trigger do ledger exige a transação já `PROCESSED`, e depois vêm os eventos na outbox. Ainda sem referência: reagenda, ou rejeita no limite.

**A ordem dentro da carteira.** Quando uma candidata fica sem resolução na passada (uma falha transitória a adiou, outra instância a reivindicou, ou processamento e recuperação falharam por erro não transitório), as seguintes da mesma carteira ficam para a próxima passada, e as outras carteiras seguem; sem isso, uma dependente poderia ser avaliada antes da sua referência. Uma `SKIPPED` pela releitura não retém a carteira; uma `SKIPPED` pela reivindicação retém, mesmo que a outra instância já a tenha resolvido, o que é conservador: a dependente fica para 1 s depois. `examined` conta só as avaliadas; as retidas não entram em contagem.

**Carteira presa.** Uma carteira travada por outra sessão não para as outras, por duas peças que não decidem nada (a reivindicação, a trava da carteira e a releitura sob ela continuam decidindo):

- **O revezamento da leitura**, acima.
- **A janela de 30 s.** Quando a espera pela trava estoura (`LOCK_TIMEOUT`: 5 s, ou até ~10 s atrás de outros esperadores; ver "[Timeouts por transação](concurrency.md#timeouts-por-transação)"), nada é gravado e a instância anota a carteira por 30 s (`LOCKED_WALLET_WINDOW_MS`). Nesse intervalo, antes de cada leitura, um `SELECT ... FOR UPDATE SKIP LOCKED` (que não espera) testa a linha da carteira num savepoint logo desfeito, o que solta a trava se ela estava livre. Ainda travada, as vencidas dela ficam fora da leitura, antes do corte da cabeça; livre, entram na passada seguinte.
- **O teste quase não pesa:** segura a trava só durante o próprio statement. Em tabela sintética, com 200 mil vencidas e 50 leituras seguidas com uma carteira livre na lista, o `SELECT ... FOR UPDATE` dela por outra conexão levou p50 3,1 ms e p99 3,9 ms, contra p50 3,5 ms e p99 6,8 ms sem leitura rodando.
- **O custo que sobra.** A carteira travada é descartada na varredura do índice: com 100 mil vencidas dela na frente, 13,8 a 15,6 ms por chamada sobre 200 mil vencidas e 19,0 a 21,7 ms sobre 1 milhão, contra 3,7 a 6,1 ms sem carteira na lista. Cresce com as linhas da travada na frente, não com o acúmulo todo.
- **Depois dos 30 s** a carteira volta a ser lida e esperada como qualquer outra, então uma carteira só muito disputada nunca fica de fora mais que isso, e a espera pela presa acontece uma vez por janela em cada instância. A anotação fica na memória: um reinício a perde, ao custo de uma espera a mais. Uma anotada que é a única com vencidas deixa a passada sem candidata, o que não conta como falha.
- **Medido com três instâncias:** uma carteira presa com 25 vencidas na frente e 30 outras carteiras com vencidas. Antes do revezamento e da janela, 0 das 30 resolvidas em 60 s; depois, 30 de 30, com a carteira ainda presa. Solta a trava, as 25 resolveram em 0,41 s, em ordem.
- **Com muitas pendentes da presa.** Medido: com 1.000 ou mais pendentes vencidas dela na frente da fila, as outras carteiras esperam cerca de 6 s no começo da trava (6,1 a 6,7 s); com até 500, até 0,94 s. Pela leitura do código: o revezamento só vale dentro da cabeça das 1.000 que vencem primeiro; com 1.000 ou mais da presa na frente, a cabeça só tem ela, e as outras só entram depois que a espera pela trava estoura e a carteira entra na janela de 30 s.

**A parada.** Antes de cada candidata, a passada confere o `AbortSignal` do `PollingLoop`, que o `stop()` aborta; abortado, devolve o que já fez, sem `PendingReferencesStalledError` (o laço está parando, não relendo), e o encerramento espera só a candidata em andamento (ver "[Encerramento: `SIGTERM`](#encerramento-sigterm)").

**Por que reivindicar a linha antes da carteira.** Sem a reivindicação, as instâncias liam o mesmo lote e faziam fila na mesma carteira: trabalho feito mais de uma vez, e uma carteira disputada atrasava todas. Com ela, cada instância pula na hora a candidata que outra segura. A ordem de travas passa a ser linha em espera, depois carteira, sem ciclo de deadlock porque:

- nenhum outro caminho atualiza ou trava uma linha `PENDING_REFERENCE`: o único `UPDATE` de `wager_transactions` é o do worker, e a chegada da referência não resolve as pendentes (ver "[A chegada da referência não antecipa a tentativa](#a-chegada-da-referência-não-antecipa-a-tentativa)");
- a reivindicação é `FOR NO KEY UPDATE`, que não conflita com o `FOR KEY SHARE` das chaves estrangeiras, e nunca espera (`SKIP LOCKED`);
- ao pegar a carteira, o worker só espera quem a segura (o caso de uso de aplicar ou outra transação do worker; a reconciliação lê sem travar), e nenhum deles espera algo que o worker segure; depois, não espera mais nada;
- o teste da carteira anotada trava a linha só se estiver livre, nunca espera, não pega outra trava enquanto a segura e a solta ao desfazer o savepoint: quem esperar por ela espera um statement que não espera nada.

O MikroORM 7 não tem modo de trava para `FOR NO KEY UPDATE`, então a reivindicação é um `SELECT` escrito à mão. `concurrent-workers`, `due-read`, `due-read-head` e `locked-wallet` provam tudo isso contra o PostgreSQL real (ver "[Testes da mensageria](tests.md#testes-da-mensageria)"), inclusive que uma verificação de chave estrangeira passa pela linha reivindicada.

#### O backoff e o limite

O domínio fixa a curva: ao entrar em espera, `attempts` é 0 e a primeira avaliação vem 1 s depois; cada `scheduleReferenceRetry` soma 1 a `attempts` e agenda a próxima para `backoff(attempts + 1)` depois. Com `REFERENCE_RETRY_MAX_ATTEMPTS = 10` (em `retry-pending-references.contract.ts`, entregue ao worker pelas opções):

| Avaliação                  | 1        | 2        | 3        | 4        | 5        | 6        | 7        | 8        | 9        | 10       | 11                                |
| -------------------------- | -------- | -------- | -------- | -------- | -------- | -------- | -------- | -------- | -------- | -------- | --------------------------------- |
| `attempts` ao avaliar      | 0        | 1        | 2        | 3        | 4        | 5        | 6        | 7        | 8        | 9        | 10                                |
| Instante desde a espera    | 1 s      | 3 s      | 7 s      | 15 s     | 31 s     | 63 s     | 127 s    | 255 s    | 511 s    | 811 s    | 1111 s                            |
| Se a referência não chegou | reagenda | reagenda | reagenda | reagenda | reagenda | reagenda | reagenda | reagenda | reagenda | reagenda | `REJECTED`, `REFERENCE_NOT_FOUND` |

Os instantes são nominais: cada avaliação acontece até 1 s depois do vencimento (o intervalo do laço), e a próxima conta a partir dela. Na 11ª, com `attempts` 10 e a referência ausente, a transação é rejeitada, **cerca de 18,5 minutos** depois de entrar em espera.

**Uma referência que existe e ainda espera não conta para o limite.**

- **A regra.** O limite rejeita com `REFERENCE_NOT_FOUND` só a referência que não existe, porque a seção 7.1 pede, no limite, um código "que identifique a referência inexistente". Se ela existe e não é terminal, a decisão de liquidação (`WagerTransactionSettlement`) o diz (`referenceFound`), e a transação é reagendada com o mesmo backoff (no máximo 300 s por passo) até a referência ser decidida; então é decidida normalmente: referência `PROCESSED`, aplica; `REJECTED` ou `FAILED`, `REFERENCE_NOT_PROCESSED`.
- **A espera termina.** Só um `ROLLBACK` tem referência que pode estar esperando (uma `WIN` ou um `REFUND`, cuja referência é uma `BET`, que nunca espera), e essa referência tem o próprio limite: no pior caso, o `ROLLBACK` espera a decisão dela, mais um passo de backoff. Cada espera depois do limite soma em `attempts`, que passa de 10.
- **Por quê.** Sem isso, um `ROLLBACK` gravado antes da `WIN` que ele desfaz poderia ser rejeitado como `REFERENCE_NOT_FOUND` na passada em que a `WIN` fosse aplicada, e o jogador ficaria com o crédito. `test/integration/pending-references/dependent-first.test.ts` prova a espera (com uma instância e com três), o `REFERENCE_NOT_PROCESSED` quando a `WIN` é rejeitada no próprio limite e, com o limite real, os dois decididos quando a `BET` nunca chega.

**Por que 10.** O limite precisa ser maior que a janela em que o nosso próprio caminho ainda pode entregar a referência (uma `BET` em retry na fila vai para a DLQ em cerca de 8,5 minutos), com folga para o provedor reenviar depois de uma falha dele, e curto o bastante para o provedor ter uma resposta definitiva na mesma sessão de jogo. As tentativas se concentram no começo (7 nos primeiros 4 minutos), quando uma chegada fora de ordem é mais provável, na casa dos segundos. **Alternativa descartada:** um TTL a partir de `createdAt`, equivalente, mas o domínio já conta tentativas (`hasExhaustedReferenceAttempts`).

**A comparação com a fila só vale com `SQS_MAX_RECEIVE_COUNT` 10**, o valor do `.env.example` e do Compose; a variável é obrigatória e aceita de 1 a 1000. Com o teto de visibilidade de 300 s, a última avaliação na fila vem em 511 s com 10, 811 s com 11, 1111 s com 12 (empata com as pendentes) e 300 s a mais por recebimento acima disso (1411 s com 13). Com 12 ou mais, uma `BET` ainda em retry na fila pode chegar depois que a dependente foi rejeitada com `REFERENCE_NOT_FOUND`. Com a pausa do consumidor, essa janela só corre para as falhas da mensagem (trava, deadlock, serialização, erro inesperado), não para o banco fora (ver "[Limite de tentativas e backoff](#limite-de-tentativas-e-backoff)").

#### `REFERENCE_NOT_FOUND`, e quando uma transação vira `FAILED`

- **Limite esgotado:** `tx.reject(REFERENCE_NOT_FOUND, saldo da carteira, now)`, e o `WagerTransactionRejected` entra na outbox na mesma transação SQL (a seção 7.1 manda publicar o evento). O código vale só para a referência que não chegou (ver acima). A resolução usa o `correlationId` do pedido que gravou a transação (`correlation_id`) e não tem `causationId`; só uma linha anterior a essa coluna, ou com id fora do formato, recebe um novo. O `aggregateId` (o id da transação) liga a resolução ao `WagerTransactionPendingReference` original.
- **Reagendar não publica evento.** O `WagerTransactionPendingReference` saiu na entrada em espera, e um evento por tentativa seria ruído. Decisão nossa.
- **Falha transitória** (`TransientFailureError`): nada é gravado e não conta tentativa, porque a referência nem foi avaliada; `transient_failures_total` sobe por `reason`, e a transação volta na passada seguinte. Duas classes:
  - **Da candidata** (`LOCK_TIMEOUT`, `DEADLOCK`, `SERIALIZATION_FAILURE`: linha ou carteira presa ou disputada): `pending reference resolution deferred` (`warn`) e segue para a próxima; as seguintes da mesma carteira ficam para a passada seguinte. Uma carteira presa não trava as outras candidatas, nem repete a espera a cada passada (ver "Carteira presa"); se todas as avaliadas ficam presas (de uma ou mais carteiras), a passada falha (abaixo).
  - **Do banco** (qualquer outra: conexão, pool esgotado, banco indisponível, conexões demais, `STATEMENT_TIMEOUT`, `IDLE_IN_TRANSACTION_TIMEOUT`): a passada para (lança) e o laço entra em backoff. `STATEMENT_TIMEOUT` e `IDLE_IN_TRANSACTION_TIMEOUT` ficam aqui porque não se ligam a uma linha: com `lock_timeout` (5 s por aquisição) menor que `statement_timeout` (15 s), uma espera por trava sai como `LOCK_TIMEOUT`.
- **Erro que não é transitório** (`PersistenceError`, de domínio ou de programação): `pending reference resolution failed` (`error`, `step: SETTLE`) e, num `run` novo, reivindica a linha de novo (sem linha, `SKIPPED`), trava a carteira e relê. Ainda vencida e com o limite esgotado, vira `FAILED` com `INFRASTRUCTURE_FAILURE`; senão, é reagendada (`attempts` sobe). Se esse `run` também falhar, loga `step: RECOVER` e segue para as outras carteiras; a transação continua vencida, e as seguintes da carteira esperam a próxima passada.
- **Uma passada que não registra nenhuma candidata** (havia vencidas, e todas foram adiadas por falha da candidata ou falharam na resolução e na recuperação) lança `PendingReferencesStalledError`, de mensagem fixa: o laço registra `worker pass failed` e entra no backoff (1 s, 2 s, ... até 30 s), em vez de reler as mesmas linhas na hora e inundar o log. `SKIPPED` conta como registrada, então uma passada `BUSY` (lote cheio) sempre teve progresso. Com uma registrada a passada é normal, e a que falhou volta na seguinte (ver "[Limitações conhecidas](limitations.md#limitações-conhecidas)").
- **`FAILED` não tem evento:** não existe tipo de evento para ele, e a seção 11 não o lista. O `GET` mostra `status: FAILED` com o `failureCode`, e reenviar com a mesma key responde 422.
- **Quando uma transação vira `FAILED`: só aqui**, quando a recuperação encontra vencida, e com o limite esgotado, uma transação em espera cuja resolução falhou com erro não transitório. Nunca pela API nem pela fila: lá a falha é transitória (tenta-se de novo) ou vai para a DLQ, sem transação gravada para marcar. `FAILED` é erro permanente de infraestrutura, terminal e auditável (seção 6.3), e um erro que ainda se repete na 11ª avaliação, mais de 18 minutos depois, é o mais perto de permanente que existe aqui. **Alternativa descartada:** nunca usar `FAILED` e tentar para sempre, mais simples, mas deixa a transação pendente indefinidamente.

#### A chegada da referência não antecipa a tentativa

A transação em espera aguarda a tentativa agendada. O atraso extra, no pior caso, é o passo de backoff em que ela está (de 1 s a 300 s); com a chegada fora de ordem típica, em segundos, de 1 a 8 s. **Alternativa descartada:** no commit que grava uma transação nova, um `UPDATE wager_transactions SET next_attempt_at = now WHERE status = 'PENDING_REFERENCE'` e a referência é essa. Escreveria linhas possivelmente de outra carteira sem a trava dela (quebra a regra de uma carteira por transação SQL), poria um statement a mais em todo insert do caminho quente e pediria um índice novo (uma migration).

### Ferramenta de demonstração

`bun run sqs:send-example` (`tools/send-example-message.ts`) envia uma `WagerTransactionRequested` à fila de transações, como um provedor faria. Aceita `--wallet` e `--player` (obrigatórios) e, opcionais, `--kind`, `--amount`, `--currency`, `--provider`, `--external`, `--reference`, `--round`, `--game` e `--repeat`; opção desconhecida é recusada. Cada execução gera um `messageId` UUID v7 novo; o `externalTransactionId` padrão é `demo-<uuid>`, a `idempotencyKey` segue a seção 9 (`{providerId}:{externalTransactionId}`), o grupo é o `walletId` e o `correlationId` é novo.

Antes de enviar, recusa, nomeando a opção e a regra, um `--reference` com `--kind BET` e a falta de `--reference` com `REFUND` ou `ROLLBACK`; o resto fica para o esquema do consumidor, que valida a mensagem antes do envio. Imprime uma linha JSON por cópia (`messageId`, `brokerMessageId`, `externalTransactionId`, `correlationId`).

`--repeat n` (de 1 a 10) envia o mesmo corpo `n` vezes, cada cópia com outro `MessageDeduplicationId` (`<messageId>`, depois `<messageId>-copy-2` e assim por diante). O broker entrega todas, e a inbox deduplica: é, ao vivo, o que a seção 8 diz (a deduplicação do broker é otimização, a garantia é a inbox). O passo a passo, com a saída real, está no [`README.md`](../../README.md).
