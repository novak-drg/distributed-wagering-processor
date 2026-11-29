# Arquitetura

Este documento reúne as decisões técnicas, os trade-offs e as limitações do processador de apostas. As seções citadas (§) são as do enunciado, [`docs/CHALLENGE.md`](docs/CHALLENGE.md). Setup e comandos estão no [`README.md`](README.md). O detalhe de cada assunto, com os testes que o provam, está nos onze arquivos de [`docs/architecture/`](docs/architecture/), e o texto daqui aponta para o arquivo de cada assunto.

**Índice**

- [O sistema em uma página](#o-sistema-em-uma-página): o caminho de uma aposta e onde mora cada garantia.
- [Núcleo obrigatório e diferenciais opcionais](#núcleo-obrigatório-e-diferenciais-opcionais).
- [Onde está cada exigência do enunciado](#onde-está-cada-exigência-do-enunciado): §2 e §4 a §13, com código, teste e detalhe.
- [Decisões e trade-offs](#decisões-e-trade-offs): [ORM](#orm-mikroorm-como-executor-de-statements), [dinheiro](#dinheiro-exato), [transação SQL](#uma-transação-sql-por-operação), [trava pessimista e quanto custa](#trava-pessimista-por-carteira-e-quanto-custa), [idempotência](#idempotência), [reversão em dobro](#reversão-única-e-aposta-liquidada), [referências pendentes](#referências-pendentes), [outbox](#inbox-outbox-e-publisher), [fila e DLQ](#fila-classificação-dos-desfechos-e-dlq), [encerramento](#encerramento), [autenticação](#autenticação).
- [Contratos](#contratos): [estados e transições](#transações-estados-e-transições), [códigos de falha](#códigos-de-falha), [hash do payload](#hash-do-payload), [status HTTP](#status-http).
- [Interpretações do enunciado](#interpretações-do-enunciado).
- [Limitações](#limitações): o que o sistema não garante.
- [Testes](#testes) e [teste de carga](#teste-de-carga).

## O sistema em uma página

Provedores de jogos enviam `BET`, `WIN`, `LOSS`, `REFUND` e `ROLLBACK` por HTTP ou pela fila SQS `wager-transactions.fifo`. O serviço aplica cada uma no saldo de uma carteira, grava o ledger e publica eventos em `wager-events.fifo`. Nada pode ser debitado ou creditado duas vezes, perdido ou deixar saldo negativo, com várias instâncias, mensagens duplicadas e processos que morrem no meio. A garantia final está sempre no PostgreSQL; nada em memória, nem a ordem ou a deduplicação do broker, conta como garantia.

### O caminho de uma aposta

```mermaid
sequenceDiagram
    participant P as Provedor
    participant E as API ou consumidor
    participant U as ApplyWagerTransactionUseCase
    participant A as WalletAdmission
    participant DB as PostgreSQL
    participant O as Publisher da outbox
    participant Q as SQS
    alt pela API
        P->>E: POST com Idempotency-Key
    else pela fila
        P->>Q: mensagem em wager-transactions.fifo
        E->>Q: ReceiveMessage
    end
    E->>U: execute
    Note over U: validação sem I/O, create em PENDING
    opt carteira sem vaga
        U->>DB: transação curta que lê a key ou a inbox
        Note over U: com resposta gravada, responde sem entrar na fila
    end
    U->>A: vaga da carteira, espera até 5 s
    U->>DB: BEGIN, inbox (fila), key, SELECT ... FOR UPDATE
    Note over U: key relida, regras, decisão
    U->>DB: INSERT da transação, UPDATE da carteira, lançamento, contrapartida, outbox, inbox marcada
    U->>DB: COMMIT, triggers adiadas conferem
    U-->>E: resultado
    alt pela API
        E-->>P: 200, 202 ou 422
    else pela fila
        E->>Q: DeleteMessage (ack)
    end
    O->>DB: claimDue com FOR UPDATE SKIP LOCKED
    O->>Q: SendMessageBatch em wager-events.fifo
    O->>DB: marca as linhas, COMMIT
```

1. **Entrada e conferência sem I/O.** A API (`POST /wagering/transactions`) e a fila chamam o mesmo caso de uso (`src/wagering/application/apply-wager-transaction.use-case.ts`): esquema estrito, hash do payload e `WagerTransaction.create` em `PENDING`. O que o domínio recusa é 400 (ou DLQ) e não pega conexão.
2. **Admissão por carteira.** As transações de escrita de uma carteira usam no máximo um quinto do pool (4 de 20) por instância; o resto espera em memória, por ordem de chegada, até 5 s. Sem vaga, uma transação curta lê antes a resposta que já pode existir (a transação sob a key, ou a linha da inbox), e com resposta o pedido não entra na fila. Essa leitura também usa uma conexão por pedido, por poucos milissegundos (medido: 45 pedidos numa carteira ocuparam 16 das 20).
3. **Transação SQL** em `READ COMMITTED`, na ordem fixa do diagrama. Uma key já gravada responde como replay ou 409 sem pedir a trava; só a entrega da fila avaliada de novo pula essa leitura. Sob a trava, a key é relida e as regras (dono, moeda, referência, saldo) decidem: `PROCESSED`, `REJECTED` com `failureCode` ou `PENDING_REFERENCE`. No `COMMIT`, triggers adiadas conferem que saldo, lançamento e contrapartida fecham.
4. **Depois do commit**, a API responde ou o consumidor faz o ack; o publisher envia os eventos, e o worker de referências retoma o que ficou em `PENDING_REFERENCE`.

### As garantias e onde moram

| Garantia                           | Como                                                     | Onde mora                                            |
| ---------------------------------- | -------------------------------------------------------- | ---------------------------------------------------- |
| Dinheiro exato                     | `Money` (`decimal.js`) com 2 casas; somas em `MoneySum`  | `src/shared/money.ts`; `numeric(19,2)`               |
| Nada aplicado duas vezes           | Key e provedor + id externo únicos; hash; inbox na fila  | `UNIQUE` da key, `inbox_messages_pkey`               |
| Sem lost update nem saldo negativo | Trava da carteira; `UPDATE` guardado por versão e saldo  | `lockById`, `applyMovement`, `wallets_guard`         |
| Saldo igual ao ledger              | Uma transação SQL; triggers adiadas conferem no `COMMIT` | triggers `*_has_ledger_entry_*`, `*_has_counterpart` |
| Ledger imutável                    | Triggers recusam `UPDATE`, `DELETE` e `TRUNCATE`         | `wallet_ledger_entries_append_only`                  |
| Evento só depois do commit         | Outbox na mesma transação; deduplicação pelo `eventId`   | `OutboxPublisher`, `FOR UPDATE SKIP LOCKED`          |
| Correto com várias instâncias      | Trava, deduplicação e reivindicações no banco            | `test/processes/`, com três processos reais          |

Como cada garantia está no schema: [persistence.md](docs/architecture/persistence.md#como-cada-garantia-está-no-schema).

## Núcleo obrigatório e diferenciais opcionais

**Núcleo**, o que as §§5 a 13 exigem: `src/shared`, `src/wallet`, `src/wagering`, `src/messaging`, `src/database`, `src/http` (com o `AnonymousAuthenticator`, que aceita tudo), `src/observability` sem `tracing/`, `src/platform`, `src/config`, `src/workers`, `src/main.ts`, `src/app.module.ts`, `migrations/` e os comandos `sqs:send-example` e `dlq:redrive`. Para começar a ler: `src/wagering/domain/wager-transaction.ts` (estados), `src/wagering/application/apply-wager-transaction.use-case.ts` (ordem e trava), `src/wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts` (`lockById`, `applyMovement`) e `src/messaging/sqs/sqs-queue-consumer.ts`.

**Diferenciais**, além do que o enunciado exige:

| Diferencial               | Base | Onde mora                                            | Liga e desliga                       | O que encosta no caminho obrigatório             |
| ------------------------- | ---- | ---------------------------------------------------- | ------------------------------------ | ------------------------------------------------ |
| Partidas dobradas         | §6.4 | `src/wallet/domain/system-ledger-entry.ts`           | Não desliga                          | Contrapartida no `COMMIT`; ~0,8 ms por transação |
| OpenTelemetry e dashboard | §12  | `src/observability/tracing/`, `infra/observability/` | `OTEL_EXPORTER_OTLP_ENDPOINT`        | Spans manuais, que nada fazem sem o SDK          |
| Keycloak (OIDC)           | §2   | `src/http/auth/`, `infra/keycloak/`                  | `AUTH_MODE=oidc` (`bun run auth:up`) | No `oidc`, a key ganha o prefixo do provedor     |
| Teste de carga            | §14  | `test/load/`, `docs/LOAD_TEST.md`                    | `bun run test:load`                  | Nada: `src` não importa `test/load`              |

## Onde está cada exigência do enunciado

Caminhos de teste sem prefixo estão em `test/integration/`. "+ spec" é o teste de unidade ao lado do arquivo (`money.ts`, `money.spec.ts`).

| O enunciado pede                            | Código · teste que prova                                       | Detalhe                                                                |
| ------------------------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------- |
| §2 Autenticação: IdP externo ou extensão    | `src/http/auth/oidc-authenticator.ts` · `api/oidc.test.ts`     | [Autenticação](#autenticação)                                          |
| §2 Pela fila, as mesmas regras de domínio   | `consumer/internal-provider.test.ts`                           | [Autenticação](#autenticação)                                          |
| §4 Stack: Bun, NestJS, PostgreSQL, SQS      | `package.json`, `docker-compose.yml` · `sqs-emulator.test.ts`  | [stack](docs/architecture/foundation.md#stack)                         |
| §4 Migrations versionadas e reversíveis     | `migrations/` · `database/migrations.test.ts`                  | [migrations](docs/architecture/persistence.md#migrations)              |
| §4 ORM, `Money` e estratégia transacional   | `database/transaction-runner.test.ts`                          | [ORM](#orm-mikroorm-como-executor-de-statements)                       |
| §5.1 Sem `number` para dinheiro             | `src/shared/money.ts` + spec · `database/migrations.test.ts`   | [Money](docs/architecture/domain.md#money)                             |
| §5.2 Idempotência fora da memória           | `UNIQUE` da key · `wagering/idempotency-concurrency.test.ts`   | [Idempotência](#idempotência)                                          |
| §5.3 Não confiar só no SQS FIFO             | inbox e trava · `consumer/inbox-redelivery.test.ts`            | [inbox](docs/architecture/messaging.md#a-inbox-e-o-messageid-do-corpo) |
| §5.4 Nenhum evento antes do commit          | `OutboxPublisher` · `outbox/uncommitted-event.test.ts`         | [outbox](docs/architecture/messaging.md#publisher-da-outbox)           |
| §5.5 Ledger sem sobrescrita nem exclusão    | `wallet_ledger_entries_append_only`                            | [triggers](docs/architecture/persistence.md#funções-e-triggers)        |
| §5.6 Sem lock global                        | `lockById`, `WalletAdmission` · `wallet/wallet-lock.test.ts`   | [Trava pessimista](#trava-pessimista-por-carteira-e-quanto-custa)      |
| §5.7 `read → calculate → update` protegido  | `wallets_guard` · `persistence/wallet-concurrency.test.ts`     | [guardas](docs/architecture/concurrency.md#duas-guardas-além-da-trava) |
| §5.8 Correto com várias instâncias          | `WorkersModule` · `test/processes/multi-instance.test.ts`      | [Garantias](#as-garantias-e-onde-moram)                                |
| §5.9 Unicidade e imutabilidade no schema    | `migrations/` · `database/schema-constraints.test.ts`          | [Garantias](#as-garantias-e-onde-moram)                                |
| §6.0 Construtor privado e factories         | `WagerTransaction` + spec · `src/architecture.spec.ts`         | [camadas](docs/architecture/domain.md#camadas-e-fronteiras)            |
| §6.1 `Money`                                | `src/shared/money.ts` + spec                                   | [Money](docs/architecture/domain.md#money)                             |
| §6.2 `Wallet`                               | `src/wallet/domain/wallet.ts` + spec                           | [Wallet](docs/architecture/domain.md#wallet-e-ledger)                  |
| §6.3 `WagerTransaction` e transições        | `src/wagering/domain/wager-transaction.ts` + spec              | [Estados e transições](#transações-estados-e-transições)               |
| §6.3 API e fila recusam `OPENING`           | `api/wager-transactions.test.ts`                               | [estados](docs/architecture/domain.md#transação-e-estados)             |
| §6.4 `WalletLedgerEntry` imutável           | `src/wallet/domain/wallet-ledger-entry.ts` + spec              | [ledger](docs/architecture/domain.md#wallet-e-ledger)                  |
| §6.4 Um lançamento por carteira e transação | `wallet_ledger_entries_transaction_wallet_key`                 | [índices](docs/architecture/persistence.md#índices)                    |
| §6.5 Inbox e outbox na mesma transação SQL  | `wagering-application/inbox-atomicity.test.ts`                 | [inbox e outbox](docs/architecture/domain.md#inbox-e-outbox)           |
| §7 Efeito de cada tipo no saldo e ledger    | `ledgerDirectionFor` · `wagering-application/rules.test.ts`    | [estados](docs/architecture/domain.md#transação-e-estados)             |
| §7 Regras 1 a 3: referência, dono e tipo    | `evaluateReference` + spec · `api/reference-mismatch.test.ts`  | [referência](docs/architecture/domain.md#política-de-referência)       |
| §7 Regra 4: sem reversão em dobro           | `wager_transactions_single_reversal_key`                       | [Reversão única](#reversão-única-e-aposta-liquidada)                   |
| §7 Regra 5: valor igual ao da referência    | `evaluateReference` + spec                                     | [referência](docs/architecture/domain.md#política-de-referência)       |
| §7 Regra 6: `REJECTED` não move saldo       | `double-entry/balance.test.ts`                                 | [triggers](docs/architecture/persistence.md#funções-e-triggers)        |
| §7 Regra 7: replay com o saldo de então     | `observedBalance` · `wagering-application/idempotency.test.ts` | [aplicar](docs/architecture/use-cases-and-api.md#aplicar-transação)    |
| §7 Regra 8: `PENDING_REFERENCE`             | caso de uso de aplicar · `api/wager-transactions.test.ts`      | [Referências pendentes](#referências-pendentes)                        |
| §7 Regra 9: estorno sem saldo               | `wagering-application/rules.test.ts`                           | [Códigos de falha](#códigos-de-falha)                                  |
| §7 Interpretações adicionais documentadas   | este documento                                                 | [Interpretações](#interpretações-do-enunciado)                         |
| §7.1 Worker, backoff, limite justificado    | `RetryPendingReferencesUseCase`                                | [Referências pendentes](#referências-pendentes)                        |
| §7.2 Taxonomia de `failureCode`             | `failure-code.ts`, `failure-code.docs.spec.ts`                 | [Códigos de falha](#códigos-de-falha)                                  |
| §8 Concorrência por carteira e o cenário    | `api/concurrency.test.ts`, `api/hot-wallet-isolation.test.ts`  | [Trava pessimista](#trava-pessimista-por-carteira-e-quanto-custa)      |
| §9 Carteira com `OPENING`; duplicada é 409  | `OpenWalletUseCase` · `api/wallets.test.ts`                    | [abrir](docs/architecture/use-cases-and-api.md#abrir-carteira)         |
| §9 Consultas e cursor estável do ledger     | `src/http/ledger-cursor.ts` + spec · `api/wallets.test.ts`     | [cursor](docs/architecture/use-cases-and-api.md#cursor-do-ledger)      |
| §9 Idempotência e algoritmo do hash         | `src/wagering/application/payload-hash.ts` + spec              | [Hash do payload](#hash-do-payload)                                    |
| §9 Status HTTP distintos                    | `src/http/exception.filter.ts` · `api/failures.test.ts`        | [Status HTTP](#status-http)                                            |
| §9 Reconciliação sem correção silenciosa    | `ReconcileWalletUseCase` · `double-entry/detection.test.ts`    | [reconciliar](docs/architecture/use-cases-and-api.md#reconciliação)    |
| §9 Health aberto, liveness e readiness      | `HealthService` · `readiness.test.ts`                          | [health](docs/architecture/observability.md#health)                    |
| §10 O mesmo caso de uso da API              | `workers/cross-channel-replay.test.ts`                         | [O caminho](#o-caminho-de-uma-aposta)                                  |
| §10 Inbox e redelivery                      | `inbox_messages_pkey` · `consumer/inbox-redelivery.test.ts`    | [inbox](docs/architecture/messaging.md#a-inbox-e-o-messageid-do-corpo) |
| §10 Ack só depois do commit                 | `test/processes/crash-after-commit.test.ts`                    | [Fila e DLQ](#fila-classificação-dos-desfechos-e-dlq)                  |
| §10 Negócio, transitório e permanente       | `message-disposition.ts` · `consumer/classification.test.ts`   | [Fila e DLQ](#fila-classificação-dos-desfechos-e-dlq)                  |
| §10 Limite de tentativas antes da DLQ       | `SqsQueueConsumer` · `consumer/retries.test.ts`                | [Fila e DLQ](#fila-classificação-dos-desfechos-e-dlq)                  |
| §10 `SIGTERM`: concluir ou devolver         | `SqsQueueConsumer.stop()` · `consumer/shutdown.test.ts`        | [Encerramento](#encerramento)                                          |
| §11 Atomicidade do saldo ao evento          | `persistence/atomicity.test.ts`                                | [transação](docs/architecture/foundation.md#estratégia-transacional)   |
| §11 Publishers concorrentes                 | `outbox/concurrent-publishers.test.ts`                         | [publishers](docs/architecture/messaging.md#vários-publishers)         |
| §11 O cenário de cinco passos               | `outbox/publisher-takeover.test.ts`                            | [Outbox](#inbox-outbox-e-publisher)                                    |
| §11 Eventos mínimos e envelope abstrato     | `src/shared/integration-event.ts` + spec                       | [eventos](docs/architecture/domain.md#eventos-de-integração)           |
| §12 Logs JSON sem dado sensível             | `src/observability/logging/logger.ts` · `api/logs.test.ts`     | [logs](docs/architecture/observability.md#linhas-de-log)               |
| §12 Métricas                                | `src/platform/metric-catalog.ts`                               | [métricas](docs/architecture/observability.md#métricas)                |
| §12 Liveness e readiness separados          | `observability/readiness-shutdown.test.ts`                     | [health](docs/architecture/observability.md#health)                    |
| §12 OpenTelemetry e dashboard (opcionais)   | `src/observability/tracing/` · `tracing/`                      | [OTel](docs/architecture/observability.md#rastreamento-opentelemetry)  |
| §13 Unidade: os cinco itens                 | `money.spec.ts`, `wallet.spec.ts`, `wager-transaction.spec.ts` | [§13](docs/architecture/tests.md#os-itens-da-seção-13)                 |
| §13 Integração: os seis itens               | `database/`, `persistence/`, `consumer/`, `outbox/`            | [§13](docs/architecture/tests.md#os-itens-da-seção-13)                 |
| §13 Concorrência 1 a 3                      | `test/processes/multi-instance.test.ts`                        | [§13](docs/architecture/tests.md#os-itens-da-seção-13)                 |
| §13 Concorrência 4: três ou mais processos  | `test/processes/multi-instance.test.ts`                        | [§13](docs/architecture/tests.md#os-itens-da-seção-13)                 |
| §13 Concorrência 5: entre commit e ack      | `test/processes/crash-after-commit.test.ts`                    | [§13](docs/architecture/tests.md#os-itens-da-seção-13)                 |
| §13 Concorrência 6: dois publishers         | `test/processes/outbox-crash.test.ts`                          | [§13](docs/architecture/tests.md#os-itens-da-seção-13)                 |
| §13 Concorrência 7: estorno antes da aposta | `workers/pending-references.test.ts`                           | [§13](docs/architecture/tests.md#os-itens-da-seção-13)                 |
| §13 Concorrência 8: reinício                | `test/processes/restart.test.ts`                               | [§13](docs/architecture/tests.md#os-itens-da-seção-13)                 |
| §13 Invariante: saldo igual ao ledger       | `balanceEqualsLedger`, no `drop()` de `support/database.ts`    | [§13](docs/architecture/tests.md#os-itens-da-seção-13)                 |

## Decisões e trade-offs

| Decisão                                                                       | Alternativa descartada                 | Por quê                                                                       | Custo                                                                           |
| ----------------------------------------------------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| MikroORM como executor de statements, sem `persist` nem Identity Map          | TypeORM; o `flush` do Unit of Work     | Preferido pela §4; a ordem dos statements é das triggers, não do `flush`      | Statements à mão; o que o ORM não expressa vai em SQL (`em.execute`)            |
| `Money` em texto de 2 casas (`decimal.js`); `numeric(19,2)` lido como texto   | Centavos em `bigint`                   | Exato, e a escala está no tipo: o valor no banco é o do domínio               | O PostgreSQL arredonda em silêncio mais casas; a barreira é o `Money`           |
| Uma transação SQL por operação, `READ COMMITTED`, ordem fixa, sem savepoint   | Savepoints; `REPEATABLE READ`          | A unidade da §6.5 é uma transação; quem esperou relê o saldo confirmado       | Uma falha desfaz tudo; quem repete é o cliente (mesma key) ou a fila            |
| Trava pessimista por carteira; `UPDATE` guardado por versão e saldo           | Otimista com `version` e retry         | A decisão precisa de leitura consistente; esperar não perde trabalho          | Uma operação por vez por carteira; uma espera de trava chega a ~10 s            |
| Admissão em memória: um quinto do pool para as escritas de cada carteira      | Sem admissão                           | Sem ela, os pedidos parados numa carteira quente ocupavam o pool              | A leitura da key antes da fila também usa conexão (45 pedidos: 16 das 20)       |
| `UNIQUE` na key e em provedor + id externo; SHA-256; key lida antes da trava  | Idempotência em memória (§5 proíbe)    | Um reenvio decidido responde sem esperar a carteira                           | Key única no sistema, não por provedor; todo pedido novo lê a key duas vezes    |
| Uma reversão por referência, mesmo desfeita; `REFUND` antes de outro desfecho | A regra 4 literal ("pelo mesmo tipo")  | A literal credita a `BET` duas vezes; contar a desfeita é simples (um índice) | Após `REFUND → ROLLBACK`, a `BET` não é revertida; rodada paga: dois `ROLLBACK` |
| Pendentes: backoff de 1 a 300 s, sem jitter, 10 tentativas (~18,5 min)        | TTL desde `createdAt`; antecipação     | Com `SQS_MAX_RECEIVE_COUNT` 10, cobre a janela (~8,5 min) da `BET` na fila    | Com 12 ou mais (aceita até 1000), a `BET` pode chegar depois da rejeição        |
| Outbox na transação de negócio; `FOR UPDATE SKIP LOCKED` durante o envio      | Concessão em coluna (`claimed_until`)  | Sem migration nem expiração: um publisher que morre solta as linhas           | Uma conexão aberta durante o envio (até ~20 s); sem ordem entre publishers      |
| Fila: ack do gravado, retry do transitório, DLQ explícita com motivo          | Só o redrive do SQS; ack com log       | A cópia leva o motivo e libera o grupo FIFO; o provedor sabe do conflito      | A contagem de recebimentos ainda sobe sem avaliação em três casos               |
| Consumidor com 10 laços, uma mensagem por recebimento                         | Lote de até 10 por recebimento         | Uma mensagem presa segura só o seu laço, e nenhuma volta sem avaliação        | Uma `ReceiveMessage` por mensagem: na AWS, teto de ~300 msg/s por fila FIFO     |
| 4xx é desfecho decidido, 5xx é reenviar; 422 em `REJECTED` e `FAILED`         | 500 ou 424 para `FAILED`               | O provedor decide pelo status, sem ler a mensagem                             | `404 WALLET_NOT_FOUND` no `POST` é a exceção: o pedido pode passar depois       |
| Encerramento: workers, depois o HTTP com `Connection: close` e prazo de 10 s  | `forceCloseConnections`; só as ociosas | Conclui ou devolve as mensagens (§10) sem cortar pedidos em andamento         | Pior caso somado ~34 s, dentro dos 45 s; com o banco mudo, pode vir o `SIGKILL` |
| Autenticação opcional com Keycloak (OIDC); `AUTH_MODE` obrigatório            | Usuários próprios (a §2 exclui)        | A §2 espera um IdP externo; a porta `Authenticator` isola o provedor          | Sem revogação de token; qualquer provedor movimenta qualquer carteira           |

### ORM: MikroORM como executor de statements

A §4 aceita MikroORM ou TypeORM e prefere o MikroORM. Ele dá um `EntityManager` por transação (guardado num `AsyncLocalStorage`, em `src/database/mikro-orm-transaction-runner.ts`), o `LockMode` do `FOR UPDATE` e do `FOR UPDATE SKIP LOCKED`, `numeric` lido como texto e o `Migrator`. Os repositórios escrevem com statements explícitos, nenhum chama `persist`, e toda leitura usa `disableIdentityMap: true`, porque o cache não veria essas escritas. O que o ORM não expressa, como a reivindicação com `FOR NO KEY UPDATE SKIP LOCKED`, vai por `em.execute`. Detalhe: [foundation.md](docs/architecture/foundation.md#mikroorm).

### Dinheiro exato

`Money` (`src/shared/money.ts`) aceita só `^(0|[1-9]\d{0,16})\.\d{2}$`, calcula com `decimal.js` (precisão 40) e lança erro, sem truncar, num resultado fora de `numeric(19,2)`. Valor e moeda ficam em colunas separadas, lidas como texto e convertidas por `Money.from`; as somas do ledger são `MoneySum`, centavos num `bigint`. Detalhe: [foundation.md](docs/architecture/foundation.md#mapeamento-do-money) e [domain.md](docs/architecture/domain.md#money).

### Uma transação SQL por operação

Os casos de uso só conhecem a porta `TransactionRunner` (`run(work)`); fora de `run`, escrita e trava lançam `TransactionRequiredError`. Cada transação tem, locais, `lock_timeout` de 5 s, `statement_timeout` de 15 s e `idle_in_transaction_session_timeout` de 30 s. O `lock_timeout` vale para cada aquisição de trava, e um `SELECT ... FOR UPDATE` atrás de outros esperadores faz duas, então uma espera pela carteira chega a ~10 s ([concurrency.md](docs/architecture/concurrency.md#timeouts-por-transação)). A ordem dos statements é a do [diagrama](#o-caminho-de-uma-aposta): evita deadlock e é a que as triggers exigem. Um erro do driver sai como `TransientFailureError` ou `PersistenceError`, sem a mensagem do banco, que repete valores da linha. Detalhe: [foundation.md](docs/architecture/foundation.md#estratégia-transacional).

### Trava pessimista por carteira, e quanto custa

A §8 deixa a estratégia em aberto. A otimista refaria leitura, decisão e todas as gravações a cada disputa perdida; a pessimista (`lockById`, `SELECT ... FOR UPDATE`) serializa a carteira e não perde trabalho. A `version` virou rede: `applyMovement` só atualiza se versão e saldo são os de partida, e a trigger `wallets_guard` recusa saldo que muda sem a versão subir 1.

Sem a admissão (`src/wagering/application/wallet-admission.ts`), os pedidos parados na trava de uma carteira quente ocupavam o pool. Medido à parte (`--quick`, uma instância): as frias ao lado de uma quente foram de 12 para 308 req/s com a admissão, e a quente de 125 para 106. Na execução de referência, as frias ao lado da quente ficaram em 89% da vazão da linha de base com uma instância e em 104% com três ([`docs/LOAD_TEST.md`](docs/LOAD_TEST.md#a-carteira-quente-ao-lado-de-carteiras-frias)). Todas as medições: [concurrency.md](docs/architecture/concurrency.md#admissão-por-carteira).

### Idempotência

A garantia é o banco: `wager_transactions_idempotency_key_key`, `wager_transactions_provider_external_key` e, na fila, `inbox_messages_pkey (consumer_name, message_id)`. Uma key gravada responde antes da trava (replay ou 409), porque a identidade gravada é imutável por trigger; sem ela, a key é relida sob a trava. Pedidos iguais em carteiras diferentes não se encontram na trava: o perdedor recebe `DuplicateTransactionError` e relê numa transação nova. Detalhe: [use-cases-and-api.md](docs/architecture/use-cases-and-api.md#idempotency-key) e [concurrency.md](docs/architecture/concurrency.md#idempotência-concorrente).

### Reversão única e aposta liquidada

A mesma reversão reenviada com a mesma key é replay. Uma segunda reversão de verdade (outra key) é `REJECTED` com `REFERENCE_ALREADY_REVERSED` (422, gravada, sem lançamento, com `WagerTransactionRejected`): a regra 4 da §7 lida ao pé da letra ("pelo mesmo tipo") deixaria um `REFUND` e um `ROLLBACK` creditarem a mesma `BET` duas vezes, então vale uma reversão `PROCESSED` por referência, de qualquer tipo. A vaga continua ocupada depois que um `ROLLBACK` desfaz o `REFUND`, por simplicidade: um índice único parcial, `wager_transactions_single_reversal_key`, segura a regra no banco, também contra duas reversões simultâneas.

O `REFUND` de uma `BET` com `WIN` ou `LOSS` de pé é `REFERENCE_ALREADY_SETTLED`, porque a §3 põe o `REFUND` entre os desfechos da rodada (`BET → WIN | LOSS | REFUND | ROLLBACK`) e ele não vem depois de outro. O `ROLLBACK` é a correção: reverte a referência que nomeia, uma vez, qualquer que seja o estado da rodada. Cancelar uma rodada paga são os dois `ROLLBACK`, o da `WIN` e o da `BET`, em qualquer ordem, terminando no saldo de antes da `BET` (de 100,00, `BET` 25,00 e `WIN` 50,00 levam a 125,00; os dois `ROLLBACK` passam por 75,00 ou 150,00 e voltam a 100,00). Provas: `api/wager-transactions.test.ts` (as duas ordens), `api/concurrency.test.ts` (os dois ao mesmo tempo) e `workers/cancelled-paid-round.test.ts` (pela fila, no mesmo grupo FIFO). A regra está em `src/wagering/domain/reference-policy.ts`; detalhe: [domain.md](docs/architecture/domain.md#política-de-referência).

### Referências pendentes

Uma transação cuja referência não existe é gravada em `PENDING_REFERENCE` (202, evento `WagerTransactionPendingReference`). O worker (`RetryPendingReferencesUseCase`, em `retry-pending-references.use-case.ts`) reivindica cada vencida com `FOR NO KEY UPDATE SKIP LOCKED`, trava a carteira e decide com a mesma classe do caso de uso de aplicar (`WagerTransactionSettlement`). Na 11ª avaliação, por volta de 1111 s (cerca de 18,5 minutos), sem a referência, a transação é `REJECTED` com `REFERENCE_NOT_FOUND`. A §7.1 pede um código "que identifique a referência inexistente", então o limite rejeita só quando a referência não existe: se ela existe e ainda espera (um `ROLLBACK` cuja `WIN` espera a `BET`), o dependente espera até ela ser decidida, e a espera termina porque essa referência tem o próprio limite.

O limite de 10 (`REFERENCE_RETRY_MAX_ATTEMPTS`) passa dos cerca de 8,5 minutos em que a fila ainda pode entregar a `BET` com `SQS_MAX_RECEIVE_COUNT` 10, o valor do `.env.example` e do Compose. O 10 das pendentes é uma constante do código; `SQS_MAX_RECEIVE_COUNT` é configuração e aceita de 1 a 1000: com 12 ou mais, uma `BET` ainda em retry na fila pode chegar depois que a dependente foi rejeitada. Com o banco fora, a janela da fila não corre ([Fila](#fila-classificação-dos-desfechos-e-dlq)). Detalhe: [messaging.md](docs/architecture/messaging.md#o-backoff-e-o-limite).

### Inbox, outbox e publisher

A linha da outbox é gravada na transação de negócio e só fica visível ao `claimDue` depois do commit. Uma passada do publisher (`src/messaging/application/outbox-publisher.ts`) é uma transação: reivindica até 10 linhas com `FOR UPDATE SKIP LOCKED`, envia um `SendMessageBatch` com `MessageDeduplicationId` igual ao `eventId` e marca o lote. Se o processo morre antes do commit, o PostgreSQL solta as linhas; se o broker já tinha aceitado o lote, o evento sai de novo com o mesmo `eventId`, que o consumidor dos eventos usa para deduplicar. A publicação não tem limite de tentativas: desistir perderia um evento confirmado. Detalhe: [messaging.md](docs/architecture/messaging.md#publisher-da-outbox).

### Fila: classificação dos desfechos e DLQ

A regra: ack quando o desfecho está gravado ou a mensagem já foi tratada, e só depois do commit ([pontos de queda](docs/architecture/messaging.md#ack-só-depois-do-commit-e-cada-ponto-de-queda)); retry com backoff quando tentar de novo pode dar certo; DLQ, com o motivo em `deadLetterReason`, quando a mensagem nunca poderá ser aplicada como está. O retry troca a visibilidade (1, 2, 4... s, até 300 s); no 10º recebimento (`SQS_MAX_RECEIVE_COUNT`), cerca de 8,5 minutos depois do primeiro, vira envio explícito à DLQ com `RETRIES_EXHAUSTED`. A `RedrivePolicy` do SQS fica no dobro, como rede para o que o consumidor não classifica. A DLQ guarda as mensagens por 14 dias, o máximo do SQS (as outras filas, 4 dias), e `bun run dlq:redrive` as devolve à fila; a inbox impede efeito duplo. Detalhe: [messaging.md](docs/architecture/messaging.md#classificação-de-cada-desfecho).

Cada instância roda 10 laços de recebimento; cada um pede uma mensagem (`MaxNumberOfMessages: 1`, espera longa de 5 s), trata e só então recebe de novo. O SQS FIFO não entrega outra mensagem do grupo enquanto uma está em voo ou no backoff, então nenhuma volta sem avaliação, e uma carteira presa segura só o seu laço (`consumer/held-wallet.test.ts`). Com o PostgreSQL fora (conexão, pool, `statement_timeout`), a mensagem recebe o backoff de sempre e o consumidor para de receber até uma transação vazia responder (logs `queue receiving paused` e `queue receiving resumed`): a queda não gasta as tentativas das mensagens (`consumer/database-outage.test.ts`). Detalhe: [messaging.md](docs/architecture/messaging.md#recebimento).

O custo é uma chamada `ReceiveMessage` por mensagem (a `DeleteMessage` já era uma por mensagem). Numa fila FIFO da AWS sem o modo de alta vazão, a [cota documentada](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/quotas-messages.html) é de 300 chamadas por segundo por ação, o que vira o teto de consumo por fila, perto de 300 mensagens/s somando as instâncias. O modo de alta vazão eleva a cota, e o bootstrap não o liga. O emulador não aplica cota; na execução de referência, a fila consumiu 263 mensagens/s com 1 instância e 343 com 3, com o emulador perto do teto dele (cerca de um núcleo) ([`docs/LOAD_TEST.md`](docs/LOAD_TEST.md)).

### Encerramento

No `SIGTERM`, o readiness passa a 503 `shutting_down` e o `WorkersModule` para os três workers; o consumidor termina a mensagem em mãos em até 10 s, ou a devolve com visibilidade 0. Só então o `DrainingExpressAdapter` (`src/http/draining-express-adapter.ts`) fecha o servidor HTTP: fecha as conexões ociosas, responde com `Connection: close` aos pedidos em andamento e, passados 10 s, fecha o que sobrar. Medido no Compose, antes dos 10 laços de recebimento: sem ele, um cliente keep-alive levava ao `SIGKILL` aos 30 s, o prazo de então (código 137); com ele, código 0 em 5,0 a 9,7 s.

Somados, os prazos dão até cerca de 33 s com um pedido cortado esperando trava, mais até 1 s dos logs, cerca de 34 s, dentro do `stop_grace_period` de 45 s das instâncias. Com o banco sem responder, a instrução do pedido cortado vai a 20 s (o prazo de consulta), a soma a ~44 s, e fechar as conexões com o banco mudo não tem prazo próprio: a parada pode passar dos 45 s e levar `SIGKILL`. Aí a transação em voo confirma ou é desfeita pelo PostgreSQL, a mensagem volta pela visibilidade, o pedido cortado se resolve com o reenvio da mesma key, e as últimas linhas de log podem se perder. São prazos somados, não medidos: [messaging.md](docs/architecture/messaging.md#encerramento-sigterm).

### Autenticação

`AUTH_MODE` é obrigatório no código, para que uma API aberta tenha de ser pedida; `bun run auth:up` sobe o Keycloak com `oidc`. No `oidc`, o `OidcAuthenticator` aceita só `RS256` com as chaves públicas do IdP (JWKS), confere `iss`, `aud`, `exp`, `typ` e a claim `provider_id`, e o `providerId` vem só do token: o do corpo tem de ser igual (403) e a key tem de começar com `<providerId>:` (400). Health e `/metrics` ficam abertos; a fila, canal interno confiável, não passa pelo guard, mas segue as mesmas regras de domínio. Fica aberto: não há revogação de token, qualquer provedor autenticado movimenta qualquer carteira, e o papel de operador não está decidido. Detalhe: [authentication.md](docs/architecture/authentication.md#autenticação).

## Contratos

### Transações: estados e transições

`PENDING` só existe em memória: a transação é gravada já no estado decidido. `PROCESSED`, `REJECTED` e `FAILED` são terminais; qualquer método de transição chamado sobre eles lança `InvalidTransactionStateError`, e o banco repete a regra (`wager_transactions_guard`). A `OPENING` nasce `PROCESSED` por `createOpening` e nunca passa por `PENDING`. A mesma tabela está em `src/wagering/domain/wager-transaction-status.ts`.

```mermaid
stateDiagram-v2
    [*] --> PENDING: create
    [*] --> PROCESSED: createOpening
    PENDING --> PROCESSED: markProcessed
    PENDING --> REJECTED: reject
    PENDING --> PENDING_REFERENCE: markPendingReference
    PENDING --> FAILED: fail
    PENDING_REFERENCE --> PROCESSED: markProcessed
    PENDING_REFERENCE --> REJECTED: reject
    PENDING_REFERENCE --> FAILED: fail
    PENDING_REFERENCE --> PENDING_REFERENCE: scheduleReferenceRetry
```

| De                  | Para                | Método                   | Quem faz                                      |
| ------------------- | ------------------- | ------------------------ | --------------------------------------------- |
| `PENDING`           | `PROCESSED`         | `markProcessed`          | O caso de uso de aplicar (API ou fila)        |
| `PENDING`           | `REJECTED`          | `reject`                 | O caso de uso de aplicar                      |
| `PENDING`           | `PENDING_REFERENCE` | `markPendingReference`   | O caso de uso, quando a referência não existe |
| `PENDING`           | `FAILED`            | `fail`                   | Nenhum caminho: só o worker grava `FAILED`    |
| `PENDING_REFERENCE` | `PROCESSED`         | `markProcessed`          | O worker de referências                       |
| `PENDING_REFERENCE` | `REJECTED`          | `reject`                 | O worker, inclusive `REFERENCE_NOT_FOUND`     |
| `PENDING_REFERENCE` | `FAILED`            | `fail`                   | O worker, num erro permanente no limite       |
| `PENDING_REFERENCE` | `PENDING_REFERENCE` | `scheduleReferenceRetry` | O worker, ao reagendar                        |

`reject` recusa `INFRASTRUCTURE_FAILURE` e `fail` só aceita esse código, então `REJECTED` é sempre regra de negócio e `FAILED` sempre infraestrutura. Detalhe: [domain.md](docs/architecture/domain.md#transação-e-estados).

### Códigos de falha

Toda transação `REJECTED` ou `FAILED` carrega um código de `src/wagering/domain/failure-code.ts`, e `src/wagering/domain/failure-code.docs.spec.ts` confere que esta tabela tem exatamente os códigos do enum. O resultado é terminal: repetir a mesma key devolve a mesma rejeição. Por isso "transação nova" abaixo quer dizer outro `externalTransactionId`, e portanto outra key.

| Código                        | Quando                                                                                               | O que o provedor deve fazer                                                                                                                              |
| ----------------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `INSUFFICIENT_FUNDS`          | Uma `BET` deixaria o saldo abaixo de zero. Nada é debitado.                                          | Desistir desta aposta.                                                                                                                                   |
| `REVERSAL_INSUFFICIENT_FUNDS` | Um `ROLLBACK` de `WIN` ou `REFUND` deixaria o saldo negativo. Nada é debitado; fica gravado.         | Não repetir automaticamente; tratar por reconciliação manual.                                                                                            |
| `BALANCE_LIMIT_EXCEEDED`      | Um crédito passaria de `99999999999999999.99`. Nada é creditado.                                     | Não repetir; contatar o operador.                                                                                                                        |
| `REFERENCE_NOT_FOUND`         | A referência não chegou em 10 tentativas (~18,5 min). Uma que chegou e ainda espera não conta.       | Enviar a referência que faltou e depois uma transação nova.                                                                                              |
| `REFERENCE_MISMATCH`          | A referência é de outro player, wallet ou rodada (a de outro provedor não é achada).                 | Corrigir a referência; transação nova.                                                                                                                   |
| `REFERENCE_KIND_NOT_ALLOWED`  | `REFUND`, `WIN` e `LOSS` só referenciam `BET`; `ROLLBACK` referencia `BET`, `WIN` ou `REFUND`.       | Corrigir a referência ou o tipo; transação nova.                                                                                                         |
| `REFERENCE_NOT_PROCESSED`     | A referência terminou `REJECTED` ou `FAILED`.                                                        | Desistir.                                                                                                                                                |
| `REFERENCE_AMOUNT_MISMATCH`   | O valor de um `REFUND` ou `ROLLBACK` difere do da referência.                                        | Corrigir o valor; transação nova.                                                                                                                        |
| `REFERENCE_ALREADY_REVERSED`  | Reversão de referência já revertida, mesmo desfeita; `WIN` ou `LOSS` sobre `BET` com reversão de pé. | Numa reversão, desistir. Numa `WIN` ou `LOSS` barrada por um `REFUND`, o `ROLLBACK` dele e uma nova; por um `ROLLBACK`, desistir.                        |
| `REFERENCE_ALREADY_SETTLED`   | Só o `REFUND` de uma `BET` com `WIN` ou `LOSS` que nenhum `ROLLBACK` desfez. Nada é creditado.       | Desistir do `REFUND`. Para cancelar a rodada, enviar o `ROLLBACK` da `BET` e o da `WIN`. `REFUND` novo só depois do da `WIN`; `LOSS` não tem `ROLLBACK`. |
| `CURRENCY_MISMATCH`           | A moeda difere da moeda da carteira ou da referência.                                                | Corrigir a moeda; transação nova.                                                                                                                        |
| `PLAYER_MISMATCH`             | O `playerId` não é o dono da carteira.                                                               | Corrigir o jogador ou a carteira; transação nova.                                                                                                        |
| `INFRASTRUCTURE_FAILURE`      | O único código de `FAILED`: erro permanente numa transação em espera, no limite. Nada é aplicado.    | Contatar o operador; transação nova quando resolvido.                                                                                                    |

`INSUFFICIENT_FUNDS` e `REVERSAL_INSUFFICIENT_FUNDS` são distintos porque a regra 9 da §7 exige: uma aposta sem saldo é o jogo funcionando, e um estorno que não cabe no saldo é desacordo entre provedor e plataforma. Quem emite cada código: [domain.md](docs/architecture/domain.md#códigos-de-falha).

### Hash do payload

O `payloadHash` decide, quando uma key já existe, entre replay (mesmo hash) e conflito (hash diferente). `computePayloadHash` (`src/wagering/application/payload-hash.ts`) faz:

1. escolhe, campo a campo, `providerId`, `externalTransactionId`, `playerId`, `walletId`, `roundId`, `gameId`, `kind`, `money` (pelo `toJSON()` do `Money`, sempre com 2 casas) e, só quando existe, `referenceExternalTransactionId`;
2. serializa em JSON canônico (`canonicalJson`): chaves ordenadas em todos os níveis, arrays na ordem, sem espaços, `undefined` omitido; um valor sem forma JSON óbvia (`Date`, `bigint`, número não finito) lança `TypeError`;
3. codifica em UTF-8, aplica SHA-256 e escreve 64 caracteres hexadecimais minúsculos.

Ficam fora o header `Idempotency-Key` e os metadados da fila (`messageId`, `occurredAt`, `type`), então a mesma operação tem o mesmo hash pela API e pela fila. Os textos não são normalizados: `"Round-1"` e `"round-1"` são payloads diferentes. O texto que entra no SHA-256 para uma `BET` sem referência:

```text
{"externalTransactionId":"t-1","gameId":"g-1","kind":"BET","money":{"amount":"25.00","currency":"BRL"},"playerId":"p-1","providerId":"provider-a","roundId":"r-1","walletId":"w-1"}
```

Detalhe: [domain.md](docs/architecture/domain.md#hash-do-payload).

### Status HTTP

**4xx quer dizer que o desfecho está decidido: reenviar o mesmo pedido não muda nada. 5xx quer dizer que o servidor não chegou a um desfecho: reenviar com a mesma key é seguro.** A §9 exige distinguir cinco situações: payload inválido (400), conflito de idempotência (409), rejeição de negócio (422), aceite pendente (202) e falha transitória (503). A exceção é `404 WALLET_NOT_FOUND` num `POST /wagering/transactions`: não grava nada, e o mesmo pedido passa depois de a carteira existir. Todo erro da API tem o corpo `{ code, message, details?, correlationId }`, menos o 503 de `GET /health/ready`, que responde `{ status, checks }`; cada check tem prazo de 2 s (`DEFAULT_HEALTH_CHECK_TIMEOUT_MS`, constante do código), e o do SQS aborta as chamadas nesse prazo.

| Situação                                           | Status                | `code` ou corpo                            | O que o provedor deve fazer                    |
| -------------------------------------------------- | --------------------- | ------------------------------------------ | ---------------------------------------------- |
| Aplicada (nova ou replay), inclusive `LOSS`        | 200                   | resultado, `status: PROCESSED`             | Seguir.                                        |
| Aceite com processamento pendente                  | 202                   | `status: PENDING_REFERENCE`, sem `balance` | Consultar pelo `GET` ou reenviar.              |
| Rejeição por regra de negócio                      | 422                   | `status: REJECTED`, `failureCode`          | Seguir o [código de falha](#códigos-de-falha). |
| Falha permanente registrada                        | 422                   | `status: FAILED`, `INFRASTRUCTURE_FAILURE` | Contatar o operador; depois, transação nova.   |
| Corpo inválido ou campo a mais                     | 400                   | `INVALID_REQUEST`, com `details`           | Corrigir.                                      |
| Regra do domínio (valor zero, por exemplo)         | 400                   | `INVALID_REQUEST`, sem `details`           | Corrigir.                                      |
| JSON malformado                                    | 400                   | `MALFORMED_JSON`                           | Corrigir.                                      |
| `Idempotency-Key` ausente ou vazia                 | 400                   | `IDEMPOTENCY_KEY_REQUIRED`                 | Enviar a key.                                  |
| `Idempotency-Key` fora da regra                    | 400                   | `INVALID_REQUEST`                          | Corrigir.                                      |
| Cursor inválido ou de outra carteira               | 400                   | `INVALID_CURSOR`                           | Recomeçar a listagem sem cursor.               |
| Mesma key, outro payload (também em paralelo)      | 409                   | `IDEMPOTENCY_KEY_CONFLICT`                 | Operação nova: key e id externo novos.         |
| Mesma transação do provedor sob outra key          | 409                   | `EXTERNAL_TRANSACTION_ID_CONFLICT`         | Usar a key e o payload originais.              |
| Carteira duplicada (jogador e moeda)               | 409                   | `WALLET_ALREADY_EXISTS`                    | Não abrir outra.                               |
| Carteira inexistente ou id que não é UUID          | 404                   | `WALLET_NOT_FOUND`                         | Corrigir o `walletId`; nada foi gravado.       |
| Transação inexistente, id inválido, outro provedor | 404                   | `TRANSACTION_NOT_FOUND`                    | Corrigir o id.                                 |
| Rota ou método inexistente                         | 404                   | `ROUTE_NOT_FOUND`                          | Corrigir a chamada.                            |
| Corpo acima de 100 KB                              | 413                   | `PAYLOAD_TOO_LARGE`                        | Reduzir o corpo.                               |
| Sem identidade válida (modo `oidc`)                | 401                   | `UNAUTHENTICATED`                          | Enviar um token de acesso válido.              |
| Provedor do token diferente do pedido (`oidc`)     | 403                   | `PROVIDER_ACCESS_DENIED`                   | Enviar só em nome do próprio provedor.         |
| Falha transitória, inclusive o IdP fora do ar      | 503, `Retry-After: 1` | `TEMPORARILY_UNAVAILABLE`                  | Reenviar o mesmo pedido com a mesma key.       |
| Erro inesperado                                    | 500                   | `INTERNAL_ERROR`                           | Reenviar (mesma key); persistindo, o operador. |

Por que 200 e não 201 numa aplicada, 422 e não 500 ou 424 em `FAILED`, e 404 e não 403 para a transação de outro provedor: [use-cases-and-api.md](docs/architecture/use-cases-and-api.md#a-regra-dos-status).

## Interpretações do enunciado

A §7 manda documentar toda interpretação adicional. Estas são as que mudam o que o provedor ou o consumidor dos eventos vê.

- **Dinheiro** ([domain.md](docs/architecture/domain.md#money)): o `amount` tem exatamente 2 casas, sem sinal nem zeros à esquerda (`"25"` e `"25.5"` são recusados, não normalizados). A moeda é conferida só pelo formato, não contra a ISO-4217. Valor e saldo têm no máximo 17 dígitos inteiros (`BALANCE_LIMIT_EXCEEDED`); as somas do ledger, não.
- **Transações** ([domain.md](docs/architecture/domain.md#transação-e-estados)): `0.00` é um `Money` válido, mas uma transação de valor zero é recusada. `BET` não aceita referência; `WIN` e `LOSS` aceitam uma, opcional, só de `BET`. Uma transação não referencia a si mesma.
- **Reversões** ([domain.md](docs/architecture/domain.md#política-de-referência)): uma reversão por referência na vida, `REFUND` ou `ROLLBACK`, e a vaga continua ocupada se ela for desfeita. Um `REFUND` desfeito reabre a `BET` para `WIN` e `LOSS`, não para outra reversão. O `REFUND` de uma `BET` com `WIN` ou `LOSS` de pé é `REFERENCE_ALREADY_SETTLED`; o `ROLLBACK` reverte a referência que nomeia, qualquer que seja o estado da rodada; liquidar uma `BET` com reversão de pé é `REFERENCE_ALREADY_REVERSED`.
- **Referências** ([domain.md](docs/architecture/domain.md#política-de-referência)): várias `WIN` sobre a mesma `BET` são aceitas, e o `gameId` não é comparado. `WIN` e `LOSS` sem a referência esperam em `PENDING_REFERENCE`, como as reversões. A referência é buscada por `(providerId, referenceExternalTransactionId)`: a de outro provedor não é achada, e a transação espera até `REFERENCE_NOT_FOUND`, que só vale para a que não existe.
- **Limites** ([messaging.md](docs/architecture/messaging.md#limite-de-tentativas-e-backoff)): 10 recebimentos antes da DLQ; 10 tentativas, cerca de 18,5 minutos, para uma referência que não chega.
- **`Idempotency-Key`** ([use-cases-and-api.md](docs/architecture/use-cases-and-api.md#idempotency-key)): única no sistema, não por provedor. Só ASCII imprimível (`0x20` a `0x7E`), sem espaço nas pontas, de 1 a 255 caracteres e sem o prefixo `internal:`, igual no header e na fila; o `providerId` `internal` é reservado. O par provedor + id externo também é único (409 `EXTERNAL_TRANSACTION_ID_CONFLICT`).
- **Respostas** ([use-cases-and-api.md](docs/architecture/use-cases-and-api.md#aplicar-transação)): o reenvio de uma transação que esperava a referência devolve o estado do momento. Uma key gravada responde antes da trava; a entrega da fila avaliada de novo ainda espera. `PLAYER_MISMATCH` não grava nem devolve saldo observado. Campo desconhecido, ou `null` num campo opcional, é 400, e um `walletId` que não é UUID é `WALLET_NOT_FOUND`. `FAILED` responde 422, como `REJECTED`, e não tem evento.
- **Carteira** ([use-cases-and-api.md](docs/architecture/use-cases-and-api.md#abrir-carteira)): o crédito de abertura não sobe a versão (fica 1, como no exemplo da §9) e publica `WagerTransactionProcessed` e `WalletBalanceChanged`. A reconciliação devolve também `unbalancedEntries`; `consistent` exige `difference` e `unbalancedEntries` zero, e `calculatedBalance` e `difference` podem ser negativos.
- **Fila** ([messaging.md](docs/architecture/messaging.md#classificação-de-cada-desfecho)): a identidade da mensagem é o `messageId` do corpo, não o `MessageId` do SQS; o mesmo `messageId` com outro payload é `MESSAGE_ID_CONFLICT`. A rejeição de negócio recebe ack; os conflitos, a carteira inexistente e a mensagem inválida vão para a DLQ.

## Limitações

As que mais pesam. A lista completa, com o que é medido e o que é conta do código, está em [limitations.md](docs/architecture/limitations.md).

- **As triggers podem ser desligadas** pelo dono da tabela ou por um superusuário, e com elas caem a imutabilidade do ledger, as guardas e as partidas dobradas. No Compose a aplicação conecta como `wagering`, superusuário e dono.
- **Uma dependente cuja referência não chega em cerca de 18,5 minutos é rejeitada**, e a referência que chega depois é aplicada normalmente (medido: um `REFUND` de 10,00 rejeitado, e a `BET` seguinte levou o saldo de 100,00 a 90,00).
- **A chegada da referência não antecipa a tentativa** (até 300 s), e a precedência entre operações da mesma referência é a do processamento.
- **A `Idempotency-Key` é única globalmente, não por provedor**: no modo `anonymous` e na fila, um provedor pode ocupar a key de outro.
- **O vencimento das pendentes usa o relógio de cada instância** (medido: uma instância 10 minutos adiantada rejeitou de 2 a 4 minutos antes).
- **Cancelar uma rodada paga depende de dois `ROLLBACK`**: entre eles, com o da `BET` primeiro, o jogador pode apostar o prêmio e a aposta devolvida; sem o da `WIN`, fica com o prêmio; se o da `WIN` for recusado por saldo, o da `BET` continua aceito e a recusa fica gravada (inferido do código; [limitations.md](docs/architecture/limitations.md)).
- **A contagem de recebimentos da fila ainda sobe sem avaliação** nas devoluções de um `SIGTERM`, nas entregas que uma queda do processo deixou e no recebimento em que a queda do banco foi percebida.
- **Uma mensagem presa ocupa um dos 10 laços do consumidor**: 10 carteiras presas ao mesmo tempo param o recebimento da instância até as travas soltarem ou as esperas estourarem; as outras instâncias seguem (com 3 instâncias, 40 presas deixaram as livres em p50 de 0,84 s e máximo de 5 s; 12 não mudaram nada).
- **A admissão não isola as carteiras por completo**: cinco carteiras quentes esgotam o pool de 20 de uma instância (medido: com 5 presas, uma aposta de carteira fria levou de 1,7 s a 4,7 s, conforme a trava durasse 2 s ou 7 s; com tráfego nas 5, as frias caíram de 287 para 73 req/s).
- **A espera pela trava não é limitada a 5 s**: chega a ~10 s, e um pedido HTTP pode somar ~15 s com a fila da carteira ([timeouts](docs/architecture/concurrency.md#timeouts-por-transação)).
- **Com o banco sem responder, o encerramento pode passar dos 45 s do Compose** (com ele respondendo, o pior caso somado é ~34 s), e o `SIGKILL` que vem é recuperado como uma queda ([encerramento](docs/architecture/messaging.md#encerramento-sigterm)).
- **A ordem dos eventos de uma carteira não é garantida com mais de um publisher**; quem os consome precisa usar `eventId` e `walletVersion`.
- **`FAILED` não tem evento de integração**: só o `GET` da transação ou um reenvio (422) mostram esse desfecho.
- **O MiniStack não é a AWS.** A janela de deduplicação, o aborto de um long poll, o receipt handle vencido e os limites de tamanho não estão provados na AWS. Ele só grava o estado no desligamento gracioso: `docker kill` perde as filas e as mensagens desde a última parada.

## Testes e teste de carga

### Testes

Três suítes. Unidade (`bun run test`: `src`, `tools` e `test/load`, sem infraestrutura); integração (`bun run test:integration`: `test/integration`, contra o PostgreSQL e o MiniStack reais do Compose); e processos (`bun run test:processes`: `test/processes`, cada instância é um processo do Bun com o `src/main.ts` real, e as mortes são `SIGKILL` de verdade). No Windows, a unidade tem 2810 testes em 117 arquivos, a integração 1396 em 109 arquivos, e os processos 24 em 7 arquivos, com 18 passando e 6 pulados: os que dependem de o `SIGTERM` chegar ao processo, o que o Bun não faz no Windows. No Linux os de processos são 22, com 21 passando e 1 pulado. `bun run test:keycloak` roda à parte, contra o Keycloak do profile `auth`. Integração e processos passam por uma [varredura dos logs](docs/architecture/observability.md#a-varredura-de-logs-das-suítes) contra dado sensível. O que cada suíte prova e o que não prova: [tests.md](docs/architecture/tests.md).

### Teste de carga

`bun run test:load` (`test/load/run.ts`, diferencial da §14) sobe instâncias reais (`src/main.ts`), um banco e filas próprios, e apaga tudo no fim. Roda cinco cenários em laço fechado (`distinct`, `hot`, `hot-cold`, `mixed`, `queue`), com uma e com três instâncias, mede vazão, latência, erros, conflitos e atraso da outbox, e confere a corretude no fim de cada repetição (saldo igual ao ledger, nenhum débito duplicado, livros fechados); uma execução que não confere não vale. Ambiente, resultados e análise: [`docs/LOAD_TEST.md`](docs/LOAD_TEST.md).
