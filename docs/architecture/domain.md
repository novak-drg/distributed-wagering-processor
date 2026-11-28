# Modelo de domínio

Este arquivo descreve o domínio do serviço: as camadas e a direção das dependências, o `Money` e o `MoneySum`, a `Wallet` e o ledger, a transação e seus estados, a política de referência, os códigos de falha, o hash do payload, os eventos de integração e os registros de inbox e outbox. É onde estão as regras de negócio e as decisões de interpretação do enunciado.

_Parte do detalhamento de [ARCHITECTURE.md](../../ARCHITECTURE.md)._

### Camadas e fronteiras

| Pasta                       | O que contém                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/shared`                | `Money`, erros de domínio, backoff, JSON canônico, envelope `IntegrationEvent`, `safeErrorFields` (o que se pode registrar de um erro), as conferências de formato (`isUuid`, `isStorableText` e `isCorrelationId`), portas `Clock`, `IdGenerator`, `TransactionRunner`, `Metrics` e `ApplicationLogger`.                                                                                                                                                                 |
| `src/wallet/domain`         | `Wallet`, `WalletLedgerEntry`, `LedgerDirection`, o lado da casa do ledger (`SystemLedgerEntry` e `SystemAccount`), os totais do livro (`ledger-books`) e o evento `WalletBalanceChanged`.                                                                                                                                                                                                                                                                                |
| `src/wagering/domain`       | `WagerTransaction`, tipos e estados, política de referência, códigos de falha e os três eventos de transação.                                                                                                                                                                                                                                                                                                                                                             |
| `src/wagering/application`  | Casos de uso de transações (aplicar, consultar e reprocessar as que esperam uma referência), a decisão de liquidação que o aplicar e o reprocessamento compartilham, a admissão por carteira (`WalletAdmission`, que limita por instância quantas execuções de uma mesma carteira seguram conexão do banco ao mesmo tempo; ver [Aplicar transação](use-cases-and-api.md#aplicar-transação)) e o cálculo do hash do payload (`computePayloadHash`, que usa `node:crypto`). |
| `src/wallet/application`    | Casos de uso de carteira: abrir, consultar e reconciliar; e `checkLedgerBooks`, que decide se os livros fecham.                                                                                                                                                                                                                                                                                                                                                           |
| `src/messaging/domain`      | `InboxMessage`, `OutboxMessage` e as portas `InboxRepository` e `OutboxRepository`.                                                                                                                                                                                                                                                                                                                                                                                       |
| `src/messaging/application` | Os tipos da mensagem da fila (`QueueMessage`, `Disposition`), as portas `QueueMessageHandler` e `EventPublisher` e o `OutboxPublisher`, sem framework.                                                                                                                                                                                                                                                                                                                    |
| `src/messaging/sqs`         | Os adaptadores do SQS: cliente, criação das filas, cache das URLs, consumidor, mensagem da DLQ, publicador de eventos e corpo da mensagem.                                                                                                                                                                                                                                                                                                                                |
| `src/wagering/messaging`    | A entrada da fila em `wagering`: esquema da mensagem, mapeamento do desfecho para a disposição e o tratador.                                                                                                                                                                                                                                                                                                                                                              |
| `src/platform`              | As implementações das portas `Clock`, `IdGenerator` e `Metrics` (`PrometheusMetrics`: contadores e histogramas em memória, no formato do Prometheus, com o catálogo e o serializador do texto), o laço de polling dos workers (`PollingLoop`) e o `PlatformModule` que registra as portas.                                                                                                                                                                                |
| `src/observability`         | Health (liveness e readiness), logging (o logger, o `correlationId`, o `NestLogger` e a linha `fatal` de arranque) metrics (`GET /metrics` e a leitura das medidas do banco e das filas) e tracing (o registro do OpenTelemetry e o middleware HTTP).                                                                                                                                                                                                                     |
| `src/workers`               | A composição dos papéis de segundo plano: as opções (`WORKERS_OPTIONS`) e o `WorkersModule`, que os inicia e os para.                                                                                                                                                                                                                                                                                                                                                     |
| `tools`                     | Ferramentas de linha de comando que cruzam camadas: o envio da mensagem de exemplo (`sqs:send-example`), a conferência dos livros (`ledger:check`), a devolução das mensagens da DLQ (`dlq:redrive`), o pedido de token ao Keycloak (`auth:token`) e a conferência do profile de observabilidade (`observability:check`).                                                                                                                                                 |
| `src/http`                  | O que é comum aos endpoints: corpo de erro, filtro de exceções, validação, cursor do ledger e a autenticação (a porta, o guard, o autenticador anônimo e o OIDC).                                                                                                                                                                                                                                                                                                         |
| `src/<área>/http`           | Controllers, esquemas de entrada e apresentadores (resultado do caso de uso para status e corpo) de `wallet` e de `wagering`.                                                                                                                                                                                                                                                                                                                                             |

As portas de persistência ficam nas pastas `domain` de cada área: `WalletRepository`, `LedgerReader` e `LedgerBooksReader` em `wallet/domain`, `WagerTransactionRepository` em `wagering/domain`, os dois repositórios de mensagens em `messaging/domain` e `TransactionRunner` em `shared`. As implementações com MikroORM (registros, mappers e repositórios) ficam em `src/<área>/infrastructure/persistence`, e `src/database` guarda o que é comum a elas: a configuração do ORM, o executor de transações, os erros de persistência, a classificação de falhas transitórias, a conversão de `Money` para colunas e as conferências de texto que o PostgreSQL guarda sem alterar (a verificação de `uuid` e a regra `isStorableText` ficam em `shared`). Quem liga cada implementação à sua porta são os módulos do NestJS: os `*-persistence.module.ts` registram os repositórios sob os tokens das portas, e `wallet.module.ts` e `wagering.module.ts` montam os casos de uso com essas portas e declaram os controllers.

A direção das dependências é fixa:

- `shared` não importa nenhuma outra pasta do projeto;
- `wallet/domain` importa só `shared`;
- `wagering/domain` importa `shared` e dois arquivos de fora, `wallet/domain/ledger-direction.ts` e `wallet/domain/system-account.ts`, porque a direção do lançamento de um `ROLLBACK` depende do enum `LedgerDirection`, e a conta da casa de cada transação, do enum `SystemAccount`. Importar só os enums evita acoplar a transação à `Wallet`;
- `messaging/domain` importa só `shared`;
- `messaging/application` importa só a si mesma, `shared` e `messaging/domain`, e nenhum pacote externo: a fila e o broker são alcançados por portas;
- `messaging/sqs` importa a si mesma, `shared`, `config`, `observability/logging`, `messaging/application` e `messaging/domain`; dos pacotes externos, `@aws-sdk/client-sqs`, `@nestjs/*` e `node:*`;
- `wagering/messaging` importa a si mesma, `shared`, `wagering/domain`, `wagering/application` e `messaging/application`, mais dois arquivos da HTTP (`src/http/validation.ts` e `wager-transaction.schemas.ts`, para validar a mensagem pelas regras do corpo HTTP); do exterior, só `zod`;
- a pasta `infrastructure/persistence` de cada área (`wallet`, `wagering`, `messaging`) importa só a si mesma, o `domain` da própria área, `shared` e `src/database`. Dos pacotes externos, só `@mikro-orm/*` e `@nestjs/common`;
- `src/database` importa só a si mesma, `shared`, `config` e `observability/logging`, e, dos arquivos de persistência, apenas os seis registros que o `mikro-orm.config.ts` registra. Dos pacotes externos, `@mikro-orm/*`, `@nestjs/*`, `node:*` e `pg` (o driver sob o MikroORM: o pool recebe dele a classe do cliente);
- `wagering/application` importa `shared`, `wagering/domain`, `wallet/domain` e `messaging/domain`; do exterior, só `node:crypto`. `wallet/application` importa `shared`, `wallet/domain`, `wagering/domain`, `messaging/domain` e o arquivo `payload-hash.ts` (a abertura grava uma transação com hash, como qualquer outra); nenhum pacote externo. É o que faz os casos de uso não conhecerem NestJS nem MikroORM;
- `platform` importa `shared` e `observability/logging` (o `PlatformModule` aponta `APPLICATION_LOGGER` para o logger); do exterior, só `@nestjs/common`;
- `database` e `messaging/sqs` importam, do OpenTelemetry, só `@opentelemetry/api` (os spans das transações, dos statements, das chamadas ao SQS e do consumidor); o SDK só é importado pelo registro, em `src/observability/tracing`, e só os arquivos de teste dessas duas camadas podem usá-lo;
- `observability/metrics` importa a si mesma, `shared`, `platform`, `config` e `messaging/sqs`, mais o arquivo `http/auth/public.decorator.ts` (o endpoint fica aberto como o health); do exterior, `@nestjs/common`, `@aws-sdk/client-sqs` e `pg` (a conexão própria dos gauges do banco, fora do ORM). Não importa domínio, caso de uso nem persistência de uma área;
- `http` importa `shared`, `config` (o módulo lê a configuração para escolher o autenticador), `observability/logging` e o arquivo `wagering/domain/wager-transaction.ts` (a constante do provedor reservado `internal`, que o autenticador recusa); a conferência de `uuid` e a de texto armazenável, que a validação usa, vêm de `shared`; do exterior, `@nestjs/*`, `zod`, `node:*` e `jose` (a verificação dos tokens);
- `wallet/http` e `wagering/http` importam `shared`, o `domain` e o `application` das duas áreas, `http` e `observability/logging`; do exterior, `@nestjs/*` e `zod`. Nenhuma dessas pastas importa `infrastructure/persistence` nem `src/database`;
- nenhum arquivo de `src` fora de `infrastructure/persistence` e do `mikro-orm.config.ts` importa um `*.record.ts`. O domínio e o código de aplicação nunca veem as classes do ORM.

As quatro primeiras pastas (`shared` e as três de domínio) não importam framework. O único pacote externo permitido nelas é o `decimal.js`; `node:*`, NestJS, MikroORM, zod e pino são recusados. Quem faz essa conferência é o `src/architecture.spec.ts`: ele lê o código-fonte de cada pasta, extrai todo `import`, `export ... from`, `import()` e `require()` (expressões regulares somadas ao scanner de imports do próprio Bun, que cobre formas que elas não enxergam) e falha se algum aponta para fora do permitido.

Cada camada é uma entrada de uma lista, com o que ela pode importar (pastas, arquivos soltos e pacotes), os pacotes que só os specs dela usam e um arquivo âncora. São 26 camadas: as quatro acima, as três de persistência, `src/database`, `platform`, `wagering/application`, `wallet/application`, `messaging/application`, `messaging/sqs`, `wagering/messaging`, `observability/metrics`, `http`, as duas de `http` de área, `config`, `observability/logging`, `observability/tracing`, `observability/health`, o módulo de observabilidade, `workers`, `tools` e a montagem da aplicação (`app.module.ts` e `main.ts`). O teste:

- exige que cada pasta exista, tenha arquivos e contenha o arquivo âncora, para que uma pasta movida ou esvaziada não passe em silêncio;
- exige que o conjunto de regras testadas seja exatamente o das camadas, para que uma camada nova sem regra falhe;
- testa cada camada numa tabela (`RULES`), com pelo menos uma linha por camada (31 linhas para as 26 camadas: `database` tem três, e `http`, `wagering/messaging` e `wallet/infrastructure/persistence` duas), cada uma com um import que ela admite (as exceções incluídas) e um que recusa;
- confere a regra dos `*.record.ts` em todos os arquivos de `src`.

Outros testes cobrem o que só os specs podem importar, o OpenTelemetry fora das camadas que não instrumentam (e o `jose` fora de tudo, menos `http`), o extrator de imports e um import indevido acrescentado ao texto de arquivos reais, que a regra tem de pegar. Assim a regra não depende de revisão manual: uma dependência nova e indevida, de `tools` para um repositório concreto, por exemplo, passa a falhar.

As oito camadas que as listas acima não descrevem (`config`, `observability/logging`, `observability/tracing`, `observability/health`, o módulo de observabilidade, `workers`, `tools` e a montagem da aplicação) importam o que está em `src/architecture.spec.ts`. As exceções que o teste admite, quase todas com um comentário no código dele que diz o motivo, são as que as listas acima já citam (`wagering/domain`, `database`, `wallet/application`, `wagering/messaging` e `http`) e estas:

- `observability/metrics` importa `http/auth/public.decorator.ts`; `observability/health`, o mesmo arquivo e `http/http-errors.ts` (e, dos pacotes externos, também o `pg`, para a conexão própria do readiness; ver [Liveness e readiness separados](foundation.md#liveness-e-readiness-separados)); o módulo de observabilidade importa `messaging/sqs/sqs.module.ts`;
- `workers` importa seis arquivos de fora das suas camadas: os módulos do banco e da persistência da mensageria, os contratos dos dois casos de uso de `wagering`, o tratador da fila e o `wagering.module.ts`; `tools`, onze: o ORM, o executor de transações e o cliente com prazo de `src/database`, o leitor dos livros e o que ele usa em `wallet` (o `ledger:check` abre o ORM sozinho), mais o esquema da mensagem, o `validation.ts` e o domínio de `wagering` que a mensagem de exemplo usa;
- a montagem da aplicação (`app.module.ts` e `main.ts`) importa os nove módulos de `src` (banco, HTTP, SQS, métricas, observabilidade, `platform`, `wagering`, `wallet` e `workers`).

Uma regra própria prende a promessa de que a API e a fila usam o mesmo caso de uso, contra a árvore real: o controller HTTP e o tratador da fila de `wagering` importam o contrato do caso de uso de aplicar, e nenhum arquivo dessas duas pastas (fora os specs) importa repositório (porta ou implementação), registro, ORM, `pg`, a pasta `infrastructure` nem `src/database`. Um teste sintético prova que a regra pega um adaptador que alcança a persistência ou que deixa de importar o contrato. Só os módulos de composição das áreas (`wallet.module.ts` e `wagering.module.ts`) ficam fora das regras de camada, porque ligam as pontas, mas continuam sob a regra dos `*.record.ts`.

O domínio também não lê o relógio nem gera identificadores. Datas e ids entram por parâmetro (`at`, `createdAt`, `id`, `entryId`). As portas `Clock` (`now()`) e `IdGenerator` (`next()`) existem em `shared` para quem orquestra, e `src/platform` as implementa: `SystemClock` devolve `new Date()` e `UuidV7IdGenerator` devolve `Bun.randomUUIDv7()`, um UUID versão 7 na forma canônica minúscula (a que `isUuid`, em `src/shared/uuid.ts`, exige). A versão 7 é ordenada pelo tempo: ids gerados em sequência saem crescentes, o que dá um desempate estável a linhas com o mesmo instante e mantém as inserções nas chaves primárias no fim do índice. A consequência prática é que os testes não dependem de hora real nem de sorteio, e tudo o que muda junto numa operação pode usar o mesmo instante.

Os erros de domínio herdam de `DomainError` e têm um `code` estável. As mensagens nunca repetem o valor recebido, porque a seção 12 proíbe payload financeiro em log.

Seguindo a seção 6.0, todas as classes de domínio têm construtor privado (ou protegido, nos eventos) e são criadas por factories estáticas: `Money.from`, `Money.zero` e `Money.max`, `Wallet.open`, `WalletLedgerEntry.create`, `SystemLedgerEntry.counterpartOf`, `WagerTransaction.create` e `createOpening`, `InboxMessage.receive`, `OutboxMessage.enqueue`, `XxxEvent.from` (as de `MoneySum` estão em [Somas (`MoneySum`)](#somas-moneysum)). As classes de erro de `src/shared/errors.ts` ficam de fora: têm construtor público. A factory `rehydrate`, usada para reconstruir um objeto lido do banco, não valida nada de novo: confia no estado, que já foi validado quando foi gravado. Validar de novo na leitura faria uma regra nova tornar ilegível um registro antigo.

As factories que recebem texto de fora (`Wallet.open`, `WalletLedgerEntry.create`, `WagerTransaction.create` e `createOpening`, `InboxMessage.receive`) recusam texto em branco (vazio ou só espaços) com a mesma função, `isBlank` em `src/shared/blank.ts`; `OutboxMessage.enqueue` e `XxxEvent.from` recebem objetos já montados e não conferem texto. Nenhuma factory guarda um `Date` de quem chamou: como o `Date` é mutável no JavaScript, cada objeto de domínio guarda uma cópia de toda data que recebe (inclusive em `rehydrate`) e devolve uma cópia a cada leitura.

### Money

`Money` recebe e devolve `amount` como string. O formato aceito é `^(0|[1-9]\d{0,16})\.\d{2}$`:

- parte inteira de 1 a 17 dígitos, sem zeros à esquerda (`"0025.50"` e `"007.00"` são recusados);
- parte decimal obrigatória, com exatamente 2 dígitos: `"25.00"` e `"0.00"` são aceitos; `"25"`, `"25.5"`, `"25.500"`, `"25."` e `".50"` são recusados;
- recusados também: sinal (`+` ou `-`), espaço, string vazia, notação científica, `NaN`, `Infinity` e valor que não seja string.

A entrada exige exatamente 2 casas decimais, e a saída (`toJSON`, `toString`) também tem sempre 2. A seção 6.1 diz que o `amount` é "recebido e serializado como string decimal, sempre com escala fixa de 2 casas": a escala fixa vale para o que entra, não só para o que sai. A alternativa, aceitar `"25"` e normalizar para `"25.00"`, foi descartada porque o contrato fixa a escala também na entrada.

Os 17 dígitos inteiros existem para o valor caber em `numeric(19,2)` (17 inteiros mais 2 decimais), que é o tipo das colunas de dinheiro (ver [Mapeamento do `Money`](foundation.md#mapeamento-do-money)). A escala fixa e a proibição de zeros à esquerda dão um único texto para cada valor, e a proibição faz o limite de 17 contar dígitos de verdade: sem ela, `"000000000000000001.00"` seria recusado por tamanho embora valha 1.

Pontos de projeto:

- **Nunca `number`.** A restrição 1 da seção 5 proíbe. O valor interno é um `Decimal`; o contrato é string.
- **Nenhum arredondamento.** Soma e subtração de valores com 2 casas são exatas, e uma entrada com 3 casas é recusada, nunca arredondada. Se um resultado sair do intervalo de `NUMERIC(19,2)` (módulo maior que `99999999999999999.99`), a operação lança `InvalidMoneyError`: não trunca nem satura. A `Wallet` não deixa um crédito chegar a esse ponto: confere o limite antes de somar e lança `BalanceLimitExceededError`, que o caso de uso de aplicar transação registra como rejeição `BALANCE_LIMIT_EXCEEDED` (ver [Códigos de falha](#códigos-de-falha)).
- **Negativo só como resultado.** `from` nunca aceita sinal, então um valor negativo só existe como resultado de `subtract` ou `negate` (por exemplo, `Money.zero(c).subtract(x)`). Zero nunca é negativo: `negate()` de zero devolve `"0.00"`, `isNegative()` é falso e é igual ao zero.
- **Moeda.** O formato é três letras maiúsculas. O código confere só o formato, não consulta a lista ISO-4217. `add`, `subtract` e `isLessThan` entre moedas diferentes lançam `CurrencyMismatchError` (seção 6.1). `equals` devolve `false`: igualdade entre objetos de valor sempre tem resposta (moedas diferentes são valores diferentes), enquanto somar ou ordenar moedas diferentes não faz sentido.
- **Imutável.** Toda operação devolve uma instância nova e a instância é congelada (`Object.freeze`).

Sobre o `decimal.js`: por padrão ele arredonda resultados com mais de 20 dígitos significativos, e a soma de dois valores no limite de `NUMERIC(19,2)` pode precisar de exatamente 20. Por isso `Money` usa uma cópia isolada do construtor (`Decimal.clone`) com precisão 40, e uma chamada global a `Decimal.set()` em outro ponto do código não consegue alterar a aritmética monetária.

### Somas (`MoneySum`)

`MoneySum` (`src/shared/money-sum.ts`) é a soma exata de valores de uma moeda: os totais do ledger, que podem passar do intervalo de um saldo. O `Money` é um saldo e tem o intervalo da coluna (`numeric(19,2)`); uma soma de muitos lançamentos não é um saldo e não é gravada numa coluna de dinheiro, então não cabe no `Money`, e aumentar o `Money` só para ela alargaria o intervalo de todo saldo. Por isso é um tipo à parte.

- **Centavos inteiros num `bigint`.** A escala é fixa em 2, então a soma é um número inteiro de centavos. `add` e `subtract` são aritmética de inteiros, exata, sem arredondamento, sem precisão a configurar e sem teto de magnitude, e o valor tem sinal.
- **Entrada.** Texto com sinal opcional e exatamente 2 casas, sem limite de dígitos (`^-?(0|[1-9]\d*)\.\d{2}$`); recusa `-0.00`, notação científica, `NaN` e `Infinity` com `InvalidMoneyError`. A moeda segue a regra do `Money`. Operar moedas diferentes lança `CurrencyMismatchError`.
- **Construção e saída.** Construtor privado e imutável; as factories são `from`, `zero` e `fromMoney`. `toJSON` tem o formato do `Money` (`{ "amount": "-25.00", "currency": "BRL" }`), então o JSON da API e o da ferramenta não mudam.
- **Onde é usada.** O resumo do ledger de uma carteira (`totalCredits` e `totalDebits`), `calculatedBalance` e `difference` da reconciliação (o `storedBalance` continua `Money`) e os totais dos livros de partidas dobradas e do `ledger:check`. É lida de `SUM(...)::numeric(38,2)::text`, só comparada ou impressa, e nunca é gravada numa coluna de dinheiro.

### Wallet e ledger

A `Wallet` tem `open`, `debit` e `credit`.

- `Wallet.open` devolve `{ wallet, openingEntry? }`. O saldo inicial não pode ser negativo e a versão começa em 1. Se o saldo inicial é maior que zero, também devolve o lançamento `CREDIT` de abertura (`balanceBefore` zero, `balanceAfter` igual ao saldo inicial). Esse lançamento exige que o chamador informe o id da transação `OPENING` e o id do lançamento. Com saldo zero não há lançamento (a seção 9 só pede o `OPENING` quando o saldo é maior que zero).
- `debit` e `credit` recebem `{ money, transactionId, entryId, at }` e devolvem o `WalletLedgerEntry` correspondente.

**Por que o agregado devolve o lançamento.** A seção 6.2 exige que saldo e ledger andem juntos. Se a `Wallet` só mudasse o saldo e o chamador criasse o lançamento depois, bastaria esquecer a segunda chamada para os dois divergirem. Do jeito implementado, não existe forma de alterar o saldo sem receber o lançamento que deve ser gravado com ele. A assinatura é decisão nossa, como o enunciado permite.

**Ordem das checagens** em `debit` e `credit`:

1. moeda da operação igual à da wallet, senão `CurrencyMismatchError`;
2. valor positivo, senão `InvalidWalletError` (zero e negativo são recusados);
3. no débito: saldo suficiente, senão `InsufficientFundsError`. No crédito: o saldo depois de somar não passa do maior valor que o `Money` guarda (`99999999999999999.99`), senão `BalanceLimitExceededError`. A conta é feita como "máximo menos saldo atual é pelo menos o valor", que não sai do intervalo;
4. cálculo do novo saldo e montagem do lançamento, que valida a própria aritmética;
5. só então o saldo, a versão e `updatedAt` mudam.

Uma operação que falha em qualquer passo não altera nada na wallet.

**Versão.** Começa em 1 na abertura e sobe de 1 em 1 a cada `debit` ou `credit` que dá certo. O crédito de abertura não incrementa: o exemplo da seção 9 mostra `version: 1` na resposta de criar uma wallet com 1000.00, então a abertura conta como parte da criação. Uma operação que falha não muda a versão. `LOSS` não move saldo (`affectsBalance()` é falso), então não gera lançamento nem muda a versão.

**`walletVersion` no lançamento.** É um campo a mais, decisão nossa: a versão da wallet logo depois do lançamento. Dá a cada lançamento uma posição fixa na sequência da sua wallet, que não depende de relógio (dois lançamentos podem ter o mesmo `createdAt`). Serve de base para o cursor estável da listagem do ledger (seção 9) e para uma chave única `(walletId, walletVersion)` no banco, que pega lançamento duplicado ou fora de ordem. Em termos precisos: o lançamento de abertura tem `walletVersion` 1, então numa wallet aberta com saldo a sequência é 1, 2, 3, ...; numa wallet aberta com saldo zero não há lançamento de abertura e o primeiro lançamento já nasce na versão 2.

**Imutabilidade estrutural.** Todos os campos de `WalletLedgerEntry` são `readonly`, não há setters nem métodos de transição, e o construtor chama `Object.freeze(this)`. `Money` também é congelado. O congelamento não alcança o interior de um `Date`, que o JavaScript deixa mutável; por isso o lançamento guarda uma cópia do `createdAt` recebido e devolve outra cópia a cada leitura, e mudar uma data de fora não altera o lançamento. `WalletLedgerEntry.create` valida: ids não vazios nem só espaços, valor positivo, mesma moeda nos três valores, saldos não negativos, `walletVersion` inteiro maior ou igual a 1 e a aritmética (`isBalanced()`: crédito soma, débito subtrai). Falha vira `InvalidLedgerEntryError`. A aritmética é conferida pela diferença entre os dois saldos, e não por `balanceBefore + money`, que poderia sair do intervalo do `Money`.

**O que o objeto não garante.** Da seção 6.2, ficam fora do alcance de um objeto em memória e dependem do banco e da estratégia de lock. Cada item abaixo diz onde a garantia está:

- no máximo uma wallet por `playerId` e `currency`: o objeto não enxerga as outras wallets. Quem garante é a `UNIQUE` `wallets_player_currency_key` (ver [Persistência](persistence.md#persistência));
- ausência de lost update: duas instâncias da aplicação podem ler o mesmo saldo e as duas debitar, e cada objeto, sozinho, está correto. A estratégia que a seção 8 manda escolher e justificar é a trava pessimista por carteira, com duas guardas a mais (ver [Concorrência](concurrency.md#concorrência));
- saldo e lançamento gravados na mesma transação SQL: o objeto entrega os dois, mas é a persistência que precisa gravá-los juntos. `applyMovement` atualiza a carteira e insere o lançamento no mesmo `run`, e uma trigger adiada recusa no commit um saldo que mudou sem lançamento. Outra recusa uma transação `PROCESSED` que move saldo sem o lançamento dela, e a trigger que confere cada lançamento exige que ele parta do saldo em que o anterior terminou, de modo que a soma dos lançamentos é sempre o saldo (ver [Persistência](persistence.md#persistência));
- lançamento que nunca é alterado ou apagado (restrição 5 da seção 5) e no máximo um lançamento por transação por wallet: em memória o lançamento é congelado, e no banco uma trigger recusa `UPDATE`, `DELETE` e `TRUNCATE` e uma `UNIQUE` impede o segundo lançamento da mesma transação;
- uma contrapartida da casa para cada lançamento: o `WalletLedgerEntry` não conhece o outro lado. O domínio monta a contrapartida e uma trigger adiada confere, no commit, que ela existe (ver [Partidas dobradas](double-entry.md#partidas-dobradas)).

A não-negatividade do saldo é garantida pelo objeto, e a restrição 9 da seção 5 exige que o schema a repita: é o `CHECK` `wallets_balance_non_negative`.

### Transação e estados

`WagerTransaction` nasce `PENDING` por `create`, que valida: textos obrigatórios que não estejam em branco, valor maior que zero, `kind` conhecido e diferente de `OPENING`, `providerId` diferente de `internal`, a regra de referência por tipo (tabela abaixo) e a referência diferente do próprio `externalTransactionId` (uma transação que referencia a si mesma nunca se resolveria). Falha vira `InvalidWagerTransactionError`.

**Transições válidas.** A seção 6.3 pede que sejam definidas e documentadas. A tabela, com o método de cada transição e quem a faz, está em [Transações: estados e transições](../../ARCHITECTURE.md#transações-estados-e-transições), no `ARCHITECTURE.md`; o comentário de `wager-transaction-status.ts` traz a mesma lista no código.

`PROCESSED`, `REJECTED` e `FAILED` são terminais. Qualquer método de transição chamado sobre eles lança `InvalidTransactionStateError`, como a seção 6.3 pede: é erro de programação, não caminho de negócio. Não existe volta de `PENDING_REFERENCE` para `PENDING`. Todo método valida todas as precondições antes de mudar qualquer campo, então uma chamada que lança deixa a transação intacta. As transações terminais também não mudam por fora: `processedAt` e `nextAttemptAt` são cópias guardadas no objeto e devolvidas como cópias, então alterar a data recebida ou a devolvida não muda o resultado já decidido.

Regras de cada transição:

- `markPendingReference(now)` só sai de `PENDING` e só vale para transação que declara referência. Zera `attempts` e agenda a primeira tentativa 1 segundo depois.
- `reject(code, observedBalance, at)` recusa `INFRASTRUCTURE_FAILURE`, e `fail(code, at)` aceita só esse código. Assim `REJECTED` significa sempre regra de negócio e `FAILED` sempre erro permanente de infraestrutura, e um código não vira o outro por engano.
- `markProcessed(referenceTransactionId, observedBalance, at)` exige o id interno da referência exatamente quando a transação declara `referenceExternalTransactionId`, e `observedBalance` na moeda da transação. `markProcessed` e `reject` recusam um `observedBalance` negativo, porque a wallet nunca tem saldo negativo.
- Toda transição para estado terminal zera `nextAttemptAt`.

**Campos além do esqueleto da seção 6.3:**

- `observedBalance`: saldo da wallet no momento em que o resultado foi decidido. A regra 7 da seção 7 manda o replay devolver "o saldo observado naquele momento", e o saldo atual da wallet pode já ser outro. É obrigatório em `markProcessed`, opcional em `reject` (só quando um saldo foi lido) e não é gravado em `fail`.
- `attempts` e `nextAttemptAt`: controlam o reprocessamento de `PENDING_REFERENCE` (seção 7.1). `attempts` conta as retentativas já agendadas. Ao entrar em espera o primeiro prazo é de 1 s (`attempts` zero); cada `scheduleReferenceRetry` incrementa `attempts` e agenda o prazo seguinte da curva de backoff (2 s, 4 s, 8 s, ...). `isReferenceRetryDue(now)` diz se já venceu e `hasExhaustedReferenceAttempts(max)` compara `attempts` com um limite que vem de fora. O domínio não fixa esse limite: ele vem de fora, do worker de referências (ver [Worker de referências pendentes](messaging.md#worker-de-referências-pendentes)).

**`processedAt`** é o instante em que a transação chegou a qualquer estado terminal, e não só a `PROCESSED`. O nome vem do esqueleto da seção 6.3. Para uma transação `REJECTED` ou `FAILED` ele é o instante da rejeição ou da falha, e é o que o evento de rejeição publica como `rejectedAt`.

**`OPENING`** é o crédito de abertura da wallet, interno: `create` o recusa, então não entra pela API nem pela fila. É criado por `createOpening`, com identidade fixa:

| Campo                   | Valor                         |
| ----------------------- | ----------------------------- |
| `providerId`            | `internal`                    |
| `externalTransactionId` | `opening:{walletId}`          |
| `idempotencyKey`        | `internal:opening:{walletId}` |
| `roundId` e `gameId`    | `opening`                     |

O `providerId` `internal` é reservado: `WagerTransaction.create` o recusa, para que um pedido externo não colida com o `(providerId, externalTransactionId)` nem com a idempotency key da abertura. A identidade derivada do `walletId` dá uma única abertura por wallet. Ela nasce `PROCESSED`, com `observedBalance` igual ao valor e `processedAt` igual ao instante de criação, porque é gravada na mesma transação SQL que cria a wallet (seção 9) e não tem como falhar sozinha: nunca passa por `PENDING`.

**Referência e lançamento por tipo:**

| Tipo       | Referência                             | Direção do lançamento                                                      |
| ---------- | -------------------------------------- | -------------------------------------------------------------------------- |
| `OPENING`  | não se aplica                          | `CREDIT`                                                                   |
| `BET`      | proibida                               | `DEBIT`                                                                    |
| `WIN`      | opcional (só `BET`)                    | `CREDIT`                                                                   |
| `LOSS`     | opcional (só `BET`)                    | nenhuma: `affectsBalance()` é falso                                        |
| `REFUND`   | obrigatória (só `BET`)                 | `CREDIT`                                                                   |
| `ROLLBACK` | obrigatória (`BET`, `WIN` ou `REFUND`) | inversa da referência: `BET` gera `CREDIT`; `WIN` e `REFUND` geram `DEBIT` |

A regra 1 da seção 7 exige referência em `REFUND` e `ROLLBACK`. Que `BET` não aceite referência e que `WIN` e `LOSS` aceitem uma opcional é interpretação nossa: a `BET` abre a rodada e não tem o que liquidar, e aceitá-la com referência a ignoraria em silêncio. `LOSS` não tem direção, e pedir `ledgerDirectionFor` de uma `LOSS` é erro de programação. Um `ROLLBACK` só descobre sua direção olhando a transação referenciada, por isso `ledgerDirectionFor(reference)` recebe a referência.

A regra 9 da seção 7 pede códigos distintos para saldo insuficiente. `insufficientFundsFailureCode()` devolve `REVERSAL_INSUFFICIENT_FUNDS` para `ROLLBACK` e `INSUFFICIENT_FUNDS` para os demais. Só um `ROLLBACK` que debita (de uma `WIN` ou de um `REFUND`) pode faltar saldo entre as reversões.

### Política de referência

`evaluateReference(tx, reference, facts)` é uma função pura. Quem chama busca a referência por `(providerId, referenceExternalTransactionId)` e lê dois fatos que os campos da referência não guardam: `reversal`, para toda transação que declara referência (o estado da reversão da referência, definido a seguir), e `settlements`, só para um `REFUND` cuja referência é uma `BET` (`win` e `loss`: existe uma `WIN`, ou uma `LOSS`, `PROCESSED` apontando para a `BET` que nenhum `ROLLBACK` `PROCESSED` desfez; uma consulta só devolve os dois). Nos outros casos `settlements` fica vazio sem ir ao banco. Os fatos são lidos na mesma transação SQL, depois da trava da carteira.

A **reversão** de uma referência é o `REFUND` ou `ROLLBACK` `PROCESSED` que aponta para ela (no máximo um, pelo índice `wager_transactions_single_reversal_key`). Seu estado, `reversal`, é `NONE` quando não há reversão, `STANDING` quando há e ela vale, e `UNDONE` quando um `ROLLBACK` `PROCESSED` aponta para ela, desfazendo-a. Só um `REFUND` pode ser desfeito: nada referencia um `ROLLBACK` (regra 3 da seção 7). A função devolve uma de três decisões:

- **`ACCEPT`**: pode ser aplicada.
- **`WAIT`**: ainda não dá para decidir; a transação fica em `PENDING_REFERENCE` (regra 8 da seção 7).
- **`REJECT`** com um código de falha: não pode ser aplicada, e esperar não mudaria isso.

Por que três resultados e não dois: uma referência que existe mas ainda não foi resolvida (por exemplo, um `REFUND` que ele mesmo está em `PENDING_REFERENCE`) não é motivo para rejeitar. Quem depende dela espera.

A ordem das checagens é esta:

1. A transação não declara referência: `ACCEPT`.
2. A referência não foi encontrada: `WAIT`.
3. A referência tem `externalTransactionId`, provider, player, wallet ou rodada diferentes do pedido: `REJECT` com `REFERENCE_MISMATCH`.
4. Moeda diferente da referência: `REJECT` com `CURRENCY_MISMATCH`.
5. O tipo da referência não é permitido: `REJECT` com `REFERENCE_KIND_NOT_ALLOWED`. `REFUND`, `WIN` e `LOSS` só referenciam `BET`; `ROLLBACK` referencia `BET`, `WIN` ou `REFUND`.
6. `REFUND` ou `ROLLBACK` com valor diferente do da referência: `REJECT` com `REFERENCE_AMOUNT_MISMATCH`.
7. A referência ainda não é terminal: `WAIT`. Se é terminal mas não `PROCESSED`: `REJECT` com `REFERENCE_NOT_PROCESSED`.
8. A referência tem uma reversão (`reversal` diferente de `NONE`): para um `REFUND` ou `ROLLBACK`, `REJECT` com `REFERENCE_ALREADY_REVERSED`, esteja a reversão de pé ou desfeita; para um `WIN` ou `LOSS`, `REJECT` com `REFERENCE_ALREADY_REVERSED` só enquanto ela estiver de pé.
9. Um `REFUND` de uma `BET` com `WIN` ou `LOSS` que nada desfez: `REJECT` com `REFERENCE_ALREADY_SETTLED`. O `ROLLBACK` não passa por este passo.
10. Caso contrário: `ACCEPT`.

A ordem vai do que nunca muda para o que depende de estado. Os passos 3 a 6 comparam fatos fixos das duas transações; só depois olhamos em que estado a referência está. Com isso, um pedido que nunca poderá ser aplicado (um valor errado, uma rodada diferente) é rejeitado na hora, mesmo que a referência ainda esteja pendente, e `WAIT` só aparece quando nada fixo já condenou o pedido.

**Reversão única.** A regra 4 da seção 7 diz que uma referência "não pode ser revertida duas vezes pelo mesmo tipo de operação". Lida ao pé da letra, ela permitiria um `REFUND` e um `ROLLBACK` sobre a mesma `BET`, e a aposta seria creditada duas vezes, embora a tabela da seção 7 diga que cada um dos dois reverte "uma única vez". Adotamos a leitura mais restrita: uma transação aceita no máximo uma reversão `PROCESSED`, seja `REFUND` ou `ROLLBACK`. A leitura literal deixaria passar o crédito em dobro; a restrita só rejeita o que o enunciado deixa ambíguo. Garantir que duas reversões concorrentes da mesma referência não passem juntas é trabalho do banco e do lock, e não da função: o índice parcial `wager_transactions_single_reversal_key` e a trava da carteira (ver [Persistência](persistence.md#persistência) e [Concorrência](concurrency.md#concorrência)).

A vaga continua ocupada depois que um `ROLLBACK` desfaz o `REFUND`: o `REFUND` desfeito segue `PROCESSED`, e um novo `REFUND` ou `ROLLBACK` da mesma `BET` é recusado com `REFERENCE_ALREADY_REVERSED`, pela política e, se ela falhasse, pelo índice. Uma referência é revertida uma única vez na vida. A razão é a simplicidade: assim o índice único parcial segura a regra no próprio banco. Não é para evitar crédito em dobro, risco que só existe enquanto a primeira reversão está de pé.

**Liquidação de uma `BET` revertida.** O enunciado não diz se uma `BET` estornada ainda pode ser liquidada, nem o que vale depois que um estorno é desfeito. As duas decisões são nossas. Um `WIN` ou `LOSS` que referencia uma `BET` com um `REFUND` ou `ROLLBACK` `PROCESSED` **de pé** é rejeitado com `REFERENCE_ALREADY_REVERSED`: aceitar um `WIN` depois de um `REFUND` creditaria o jogador por uma aposta que já foi devolvida. Quando um `ROLLBACK` `PROCESSED` desfaz o `REFUND` (a tabela da seção 7 define o `ROLLBACK` como o inverso da referência), a aposta volta a valer no saldo e a rodada está aberta de novo (seção 3: `BET → WIN | LOSS | REFUND | ROLLBACK`), então um `WIN` ou `LOSS` da `BET` passa a ser aceito. Um `ROLLBACK` não pode ser desfeito, porque a regra 3 da seção 7 não deixa nada referenciar um `ROLLBACK`: uma `BET` com um `ROLLBACK` próprio não volta a ser liquidável. A reversão desfeita continua contando para a reversão única (acima). O passo 8 vale, por isso, para toda transação com referência, com a diferença entre reversão de pé e desfeita só para `WIN` e `LOSS`.

Exemplo, com saldo `100.00`: a `BET` de `25.00` deixa `75.00`; o `REFUND` devolve `100.00`; o `ROLLBACK` do `REFUND` leva a `75.00`; um `WIN` de `50.00` que referencia a `BET` é `PROCESSED` e leva a `125.00`. Um novo `REFUND` da `BET`, ou um `ROLLBACK` dela, é `REJECTED` com `REFERENCE_ALREADY_REVERSED`.

**`REFUND` de uma `BET` liquidada.** É a outra ordem da regra anterior. A seção 3 põe o `REFUND` entre os desfechos da rodada (`BET → WIN | LOSS | REFUND | ROLLBACK`), então ele não vem depois de outro desfecho. Um `REFUND` de uma `BET` com uma `WIN` ou `LOSS` `PROCESSED` apontando para ela, que nenhum `ROLLBACK` `PROCESSED` desfez, é `REFERENCE_ALREADY_SETTLED`: depois de uma `WIN` ele pagaria a rodada duas vezes; depois de uma `LOSS`, devolveria uma aposta que a rodada já deu como perdida. A interpretação é nossa e fica documentada, como a seção 7 pede.

Como toda rejeição, fica gravada, não move saldo nem gera lançamento, publica `WagerTransactionRejected` e sai como 422. A checagem (passo 9) vem depois da de `REFERENCE_ALREADY_REVERSED` (passo 8), então uma `BET` revertida e liquidada responde a primeira. Para reembolsar depois de uma `WIN`, o caminho é o `ROLLBACK` dela primeiro e, depois, um `REFUND` novo da `BET`. Continuam aceitos:

- o `ROLLBACK` da `BET`, qualquer que seja a liquidação (depois de `WIN`, de `LOSS` ou das duas). Depois de uma `LOSS` ele é o único caminho de correção, porque a regra 3 da seção 7 não deixa um `ROLLBACK` referenciar uma `LOSS`;
- mais de uma `WIN` sobre a mesma `BET`, e o `ROLLBACK` de cada `WIN`;
- o `REFUND` ou o `ROLLBACK` de uma `BET` que ainda não foi liquidada;
- o `REFUND` da `BET` depois de `BET → WIN → ROLLBACK` da `WIN`: a liquidação foi desfeita, e a rodada fecha com saldo líquido zero.

**Cancelar uma rodada paga.** O `ROLLBACK` é a correção: reverte a referência que nomeia, uma vez, qualquer que seja o estado da rodada (tabela da seção 7). Para cancelar uma rodada paga, o provedor manda o `ROLLBACK` da `WIN` e o da `BET`, em qualquer ordem, e as duas ordens terminam no saldo de antes da `BET`. Com `100.00`, `BET` de `25.00` e `WIN` de `50.00` (saldo `125.00`):

- o da `WIN` primeiro leva a `75.00`, e o da `BET`, a `100.00`;
- o da `BET` primeiro leva a `150.00`, e o da `WIN`, a `100.00`.

Recusar o `ROLLBACK` da `BET` com a `WIN` de pé faria o resultado depender da ordem de chegada: com ele primeiro, a recusa seria terminal (o replay devolve o mesmo 422), o da `WIN` passaria e a carteira ficaria em `75.00`. A seção 1 pede que o sistema continue correto com mensagens fora de ordem ou simultâneas. Os testes, em `test/integration`: `api/wager-transactions.test.ts` e `workers/cancelled-paid-round.test.ts` (as duas ordens, pela API e pela fila, no mesmo grupo FIFO) e `api/concurrency.test.ts` (os dois `ROLLBACK` ao mesmo tempo, com a ordem de envio alternada).

O que sobra (ver [Limitações conhecidas](limitations.md#limitações-conhecidas)):

- entre os dois `ROLLBACK`, com o da `BET` primeiro, a carteira tem a aposta de volta e o prêmio (`150.00` no exemplo), e o jogador pode apostar esse saldo;
- se o provedor nunca mandar o `ROLLBACK` da `WIN`, o jogador fica com o prêmio;
- se o `ROLLBACK` da `WIN` for recusado por saldo (`REVERSAL_INSUFFICIENT_FUNDS`), o da `BET` continua aceito, e a recusa fica gravada, com `WagerTransactionRejected` (leitura do código, sem teste de cenário).

Uma `WIN` ou `LOSS` e uma reversão da mesma `BET` são sempre da mesma carteira (o passo 3 rejeita outra carteira), e a trava da carteira já as põe em fila: a que chega primeiro à trava decide, e a outra lê o resultado confirmado. Em paralelo:

- uma `WIN` e um `REFUND` da mesma `BET` terminam numa de duas formas, ambas válidas: a `WIN` `PROCESSED` e o `REFUND` `REFERENCE_ALREADY_SETTLED`, ou o `REFUND` `PROCESSED` e a `WIN` `REFERENCE_ALREADY_REVERSED`. Nunca os dois créditos;
- uma `WIN` e um `ROLLBACK` da `BET` terminam numa de duas formas, as duas coerentes com o ledger: a `WIN` antes e os dois `PROCESSED` (com `100.00`, `BET` de `25.00` e `WIN` de `50.00`, o fim é `150.00`: a aposta volta e o prêmio fica, porque quem desfaz a `WIN` é o `ROLLBACK` dela), ou o `ROLLBACK` antes e a `WIN` `REFERENCE_ALREADY_REVERSED` (`100.00`). Vale a ordem de chegada à trava da carteira; pela fila, no mesmo grupo FIFO, a ordem do grupo. Numa medição à parte, com 3 instâncias, as duas formas apareceram (12 a 8 e 9 a 11 em duas séries de 20 corridas). É interpretação nossa, apoiada na seção 7 (o `ROLLBACK` reverte a transação que nomeia, uma única vez, e a interpretação adicional fica documentada) e na seção 8 (a unidade de concorrência é a carteira). Para cancelar a rodada paga, o provedor manda os dois `ROLLBACK`, e o fim é sempre o saldo de antes da `BET` (medido à parte: 48 de 48 pela API e 50 de 50 pela fila).

Não há constraint no schema para a regra do `REFUND` (um índice único não expressa "existe uma liquidação que nada desfez"): quem a garante é a trava. A consulta (`findUnreversedSettlements`) usa o índice parcial `wager_transactions_settlement_reference_idx` (ver [Índices](persistence.md#índices)).

Do mesmo jeito, o `ROLLBACK` do `REFUND` e o `WIN` da `BET` são da mesma carteira e se enfileiram na trava. Em paralelo, terminam numa de duas formas: o `WIN` decide antes e sai `REFERENCE_ALREADY_REVERSED` (o `REFUND` ainda estava de pé) e o `ROLLBACK` é `PROCESSED`, ou o `ROLLBACK` decide antes e o `WIN` sai `PROCESSED`. O estado da reversão (`findReversalState`) é lido com a carteira travada, depois de quem estava na frente ter confirmado.

**Limitações da política, ditas com franqueza:**

- `gameId` não é comparado entre a transação e a referência, porque a regra 2 da seção 7 lista provider, player, wallet, moeda e rodada, e não o jogo.
- O valor de `WIN` e `LOSS` não é comparado com o da aposta: um prêmio não precisa ser igual à aposta.
- Quantas liquidações uma `BET` admite não é limitado: o enunciado não define a liquidação de uma aposta, e várias `WIN` sobre a mesma `BET` continuam aceitas.
- A regra da `BET` liquidada só enxerga a liquidação que nomeia a `BET`. Uma `WIN` sem referência não se liga a aposta nenhuma (nem à da mesma rodada), então não impede o `REFUND` dela.
- Depois de `BET → REFUND → ROLLBACK do REFUND`, a `BET` não pode ser cancelada de novo: um novo `REFUND` ou `ROLLBACK` dela é `REFERENCE_ALREADY_REVERSED`, e ela só fecha por `WIN` ou `LOSS`. É o preço de ler "uma única vez" da tabela da seção 7 como uma reversão por referência na vida toda, e não por reversão de pé, escolha feita pela simplicidade (ver **Reversão única**, acima).

### Códigos de falha

A seção 7.2 deixa a taxonomia por nossa conta. Os códigos estão em `src/wagering/domain/failure-code.ts`. Toda transação `REJECTED` ou `FAILED` carrega um deles, e só `INFRASTRUCTURE_FAILURE` vai com `FAILED`.

O resultado de uma transação é terminal, e pela regra 7 da seção 7 e pela seção 9, repetir a mesma idempotency key devolve o resultado original, nunca reavalia. Por isso "corrigir" e "reenviar" nas orientações sempre significam enviar uma transação nova, com outro `externalTransactionId` (e, portanto, outra idempotency key). Reenviar o mesmo pedido não muda nada.

A tabela dos códigos, com quando cada um sai e o que o provedor deve fazer, está em [Códigos de falha](../../ARCHITECTURE.md#códigos-de-falha), no `ARCHITECTURE.md`; o spec `src/wagering/domain/failure-code.docs.spec.ts` confere que ela tem exatamente os códigos do enum. Os parágrafos abaixo explicam as escolhas que a tabela não explica.

**`INSUFFICIENT_FUNDS` e `REVERSAL_INSUFFICIENT_FUNDS` são códigos distintos porque a regra 9 exige.** São situações operacionalmente diferentes. Uma aposta sem saldo é o jogo funcionando: o jogador não tem dinheiro e o provedor encerra a jogada. Um estorno que não cabe no saldo significa que o provedor e a plataforma discordam sobre o que aconteceu, e isso pede investigação, não nova tentativa.

**`BALANCE_LIMIT_EXCEEDED` é rejeição registrada, não erro.** O saldo máximo é o limite do modelo (`numeric(19,2)`), uma regra de negócio como o saldo insuficiente. A alternativa, deixar o `InvalidMoneyError` do `Money` subir, daria um 500 sem registro, e o provedor reenviaria em laço uma operação que nunca vai passar. Registrada, a tentativa fica rastreável, sai como 422 e publica `WagerTransactionRejected`, sem lançamento. A coluna `failure_code` não tem lista fechada (ver [Tabelas](persistence.md#tabelas)), então o código novo não exigiu migration.

Hoje, `evaluateReference` produz `REFERENCE_MISMATCH`, `CURRENCY_MISMATCH`, `REFERENCE_KIND_NOT_ALLOWED`, `REFERENCE_AMOUNT_MISMATCH`, `REFERENCE_NOT_PROCESSED`, `REFERENCE_ALREADY_REVERSED` e `REFERENCE_ALREADY_SETTLED`. O caso de uso de aplicar transação produz `PLAYER_MISMATCH`, `CURRENCY_MISMATCH` (contra a carteira), `INSUFFICIENT_FUNDS` e `REVERSAL_INSUFFICIENT_FUNDS` (por `insufficientFundsFailureCode()`) e `BALANCE_LIMIT_EXCEEDED`. O worker de referências pendentes produz `REFERENCE_NOT_FOUND` (limite de tentativas esgotado sem a referência existir, com evento de rejeição) e `INFRASTRUCTURE_FAILURE` (o único caminho que grava `FAILED`, sem evento); ver [Worker de referências pendentes](messaging.md#worker-de-referências-pendentes). Na API, todo `REJECTED` e todo `FAILED` saem como 422 com o código em `failureCode` (ver [API HTTP](use-cases-and-api.md#api-http)).

### Hash do payload

A seção 9 exige que o algoritmo do `payloadHash` esteja documentado. O hash serve para decidir, quando chega uma idempotency key já conhecida, se o pedido é um replay (mesmo hash) ou um conflito (hash diferente). O cálculo, em `src/wagering/application/payload-hash.ts`, é:

1. Escolhe um por um os campos de negócio: `providerId`, `externalTransactionId`, `playerId`, `walletId`, `roundId`, `gameId`, `kind`, `money` e, só quando existe, `referenceExternalTransactionId`. Escolher campo a campo impede que uma propriedade extra do objeto recebido entre no hash. Antes disso, `computePayloadHash` lança `TypeError` se `providerId`, `externalTransactionId`, `playerId`, `walletId`, `roundId`, `gameId` ou `kind` estão em branco, ou se `referenceExternalTransactionId` foi informado em branco: um campo ausente sairia do JSON canônico e ainda assim geraria um hash.
2. `money` entra como `{ "amount", "currency" }` pelo `toJSON()` do `Money`, com o valor sempre em 2 casas.
3. Serializa em JSON canônico (`canonicalJson`):
   - as chaves de cada objeto são ordenadas, em todos os níveis, pela ordem padrão de `Array.prototype.sort`;
   - a ordem dos arrays é mantida;
   - não há espaços;
   - propriedades `undefined` são omitidas (é assim que a referência ausente some do hash);
   - só aceita texto, booleano, `null`, número finito, array e objeto simples. Qualquer outra coisa (número não finito, `bigint`, `Date`, `Map`, instância de classe, estrutura circular) lança `TypeError`, para que um valor sem forma JSON óbvia nunca entre no hash por acidente.
4. Codifica em UTF-8, aplica SHA-256 e escreve o resultado em hexadecimal minúsculo (64 caracteres).

Exemplo do texto que vai para o SHA-256, para uma `BET` sem referência (numa linha só, sem espaços nem quebras, como o JSON canônico o produz):

```text
{"externalTransactionId":"t-1","gameId":"g-1","kind":"BET","money":{"amount":"25.00","currency":"BRL"},"playerId":"p-1","providerId":"provider-a","roundId":"r-1","walletId":"w-1"}
```

**Fora do hash:** o header `Idempotency-Key`, o `messageId`, o `occurredAt` e o `type` da mensagem. São metadados de transporte, como a seção 9 pede. Com eles fora, a mesma operação gera o mesmo hash pela API HTTP e pela fila. A idempotency key é a chave da busca, e o hash é o que se compara depois de achá-la. Os textos dos campos não são normalizados (sem `trim`, sem mudança de caixa): `"Round-1"` e `"round-1"` são payloads diferentes.

O domínio só compara (`matchesPayload`, igualdade de texto). O cálculo vive na camada de aplicação porque usa `node:crypto`, que o domínio não importa.

### Eventos de integração

Os eventos seguem a seção 11. `IntegrationEvent<T>` é uma classe abstrata com o envelope `eventId`, `eventType`, `aggregateId`, `correlationId`, `causationId?`, `occurredAt`, `version` e `data`. Cada evento é uma subclasse que fixa `eventType` e `version` (hoje `1` nos quatro) no tipo. `toJSON()` serializa `occurredAt` em ISO-8601 e omite `causationId` quando ele não existe. O `data` carrega `MoneyProps` (texto), nunca a instância de `Money`: o payload precisa ser JSON estável e versionável. Cada evento declara o próprio tipo de `data` por inteiro, sem herdar de um tipo comum, para que cada contrato possa evoluir sozinho.

| Evento                             | Quando deve ser emitido (seção 11)             | `aggregateId`   | Exige                      |
| ---------------------------------- | ---------------------------------------------- | --------------- | -------------------------- |
| `WagerTransactionProcessed`        | Qualquer transação aplicada, inclusive `LOSS`. | id da transação | status `PROCESSED`         |
| `WagerTransactionRejected`         | Transação rejeitada por regra de negócio.      | id da transação | status `REJECTED`          |
| `WalletBalanceChanged`             | Somente quando o saldo muda.                   | id da wallet    | lançamento da mesma wallet |
| `WagerTransactionPendingReference` | Referência ausente.                            | id da transação | status `PENDING_REFERENCE` |

Todos os quatro levam `walletId` em `data`. Os três de transação levam também `transactionId`, `providerId`, `externalTransactionId`, `playerId`, `roundId`, `gameId`, `kind` e `money`, e cada um acrescenta:

- `WagerTransactionProcessed`: `balance` (o saldo observado), `referenceTransactionId` (omitido se não há) e `processedAt`;
- `WagerTransactionRejected`: `failureCode`, `balance` (omitido se nenhum saldo foi lido) e `rejectedAt`;
- `WagerTransactionPendingReference`: `referenceExternalTransactionId` e `nextAttemptAt`.

`WalletBalanceChanged.from(wallet, entry, ctx)` carrega `walletId`, `transactionId`, `direction`, `money`, `balanceBefore`, `balanceAfter` e `walletVersion`, exatamente como a seção 11. Se o lançamento pertence a outra wallet, lança `InvalidWalletError`. Nos outros três, `from(tx, ctx)` lança `InvalidTransactionStateError` se a transação não está no status exigido. Não há evento para `FAILED`.

Os casos de uso criam os eventos e os gravam em `outbox_messages` na mesma transação SQL que muda a carteira (ver [Casos de uso](use-cases-and-api.md#casos-de-uso)). Uma linha fica pendente (`published_at` nulo) até o publisher da outbox enviá-la para a fila de eventos (ver [Publisher da outbox](messaging.md#publisher-da-outbox)); o repositório que lê e reivindica as pendentes está em [Persistência](persistence.md#persistência).

### Inbox e outbox

`InboxMessage` guarda `messageId`, `consumerName`, `payloadHash`, `receivedAt` e `processedAt`. `receive` recusa texto em branco nos três primeiros e `markProcessed` lança `InvalidMessageStateError` se a mensagem já foi processada. Ele só modela o registro: a deduplicação de verdade é a chave primária composta `(consumer_name, message_id)` de `inbox_messages` (ver [Persistência](persistence.md#persistência) e [Concorrência](concurrency.md#concorrência)). `processedAt` quer dizer que o efeito da mensagem está gravado, e não só que ela foi recebida (ver [A inbox e o `messageId` do corpo](messaging.md#a-inbox-e-o-messageid-do-corpo)).

`OutboxMessage` guarda o evento já serializado. `enqueue(event)` recebe um único argumento, como no enunciado, e copia `eventId`, `aggregateId`, `eventType` e `occurredAt`. O `payload` é um instantâneo JSON independente de `event.toJSON()` (serializado e lido de volta), então uma mudança posterior no evento ou nos seus dados não altera o que será publicado. O **`id` da outbox é o `eventId`**: uma linha por evento, e o mesmo id serve ao consumidor como chave de deduplicação. A seção 11 manda a duplicata ser segura: se o processo cai depois de publicar e antes de `markPublished`, o evento sai de novo, com o mesmo id, e o consumidor o reconhece.

- `isPending()` é verdadeiro até haver `publishedAt`. `isDue(now)` exige pendente e (`nextAttemptAt` ausente ou menor ou igual a `now`), então uma mensagem nova já está pronta.
- `markPublished(at)` grava `publishedAt` e limpa `nextAttemptAt`. `scheduleRetry(now)` soma 1 a `attempts` e agenda `nextAttemptAt = now + backoff(attempts)`. As duas lançam `InvalidMessageStateError` numa mensagem já publicada. O schema repete essas regras com triggers: uma linha da inbox só muda ao ser marcada processada, uma vez; um evento da outbox só muda `attempts`, `next_attempt_at` e `published_at` enquanto está pendente, e publicado não muda mais; nenhuma das duas tabelas aceita `DELETE` nem `TRUNCATE` (ver [Como cada garantia está no schema](persistence.md#como-cada-garantia-está-no-schema)).

**Backoff.** A função única `exponentialBackoffMs(attempt)` devolve `min(1000 ms × 2^(attempt − 1), 300000 ms)`, para `attempt` inteiro maior ou igual a 1 (outro valor lança `RangeError`). A outbox e a espera por referência usam a mesma função. Os atrasos são:

| Tentativa | 1   | 2   | 3   | 4   | 5    | 6    | 7    | 8     | 9     | 10 em diante |
| --------- | --- | --- | --- | --- | ---- | ---- | ---- | ----- | ----- | ------------ |
| Atraso    | 1 s | 2 s | 4 s | 8 s | 16 s | 32 s | 64 s | 128 s | 256 s | 300 s (teto) |

O teto é de 5 minutos. **Não há jitter** (variação aleatória): a curva é determinística, de modo que os testes conferem os valores exatos e que o domínio continua sem fonte de aleatoriedade, assim como não tem relógio nem gerador de id. A alternativa, somar um sorteio ao atraso, evita que várias mensagens que falharam juntas tentem de novo ao mesmo tempo, mas exigiria uma nova porta para o sorteio dentro do domínio. O custo dessa escolha está em [Limitações conhecidas](limitations.md#limitações-conhecidas).
