# Arquitetura

Este documento registra as decisões técnicas do projeto, as alternativas descartadas e as limitações conhecidas. Ele cresce junto com o código e só descreve o que já está implementado. O enunciado está em [`docs/CHALLENGE.md`](docs/CHALLENGE.md); as seções citadas abaixo são dele.

## Estado atual

Fundação e modelo de domínio. A aplicação sobe com configuração validada, logs estruturados, health checks, executor de migrations e criação das filas. O modelo de domínio existe e é coberto por testes de unidade: `Money`, `Wallet`, lançamento do ledger, `WagerTransaction`, política de referência, códigos de falha, hash do payload, eventos de integração, inbox e outbox.

Ainda não há persistência (as tabelas não existem), API HTTP de transações, consumidor da fila nem worker de outbox. Tudo o que a seção "Modelo de domínio" descreve vale para objetos em memória; as garantias que dependem do banco estão listadas ali e em "Limitações conhecidas".

## Stack

| Item                                          | Escolha                         | Versão |
| --------------------------------------------- | ------------------------------- | ------ |
| Runtime, gerenciador de pacotes e test runner | Bun                             | 1.4.4  |
| Linguagem                                     | TypeScript em modo estrito      | 7.0.2  |
| Framework                                     | NestJS, adaptador Express       | 12.6.3 |
| ORM                                           | MikroORM, driver PostgreSQL     | 7.2.12 |
| Banco                                         | PostgreSQL                      | 17.12  |
| Mensageria                                    | AWS SQS, emulado pelo MiniStack | 1.5.44 |
| Aritmética decimal exata (`Money`)            | decimal.js                      | 10.6.0 |
| Validação de configuração                     | zod                             | 4.6.7  |
| Logs                                          | pino                            | 10.4.0 |
| Lint e formatação                             | Biome                           | 2.6.9  |

Todas as dependências estão fixadas em versão exata e o `bun.lock` é versionado. Quem avalia instala exatamente o que foi testado.

### MikroORM

A seção 4 o indica como preferencial. A justificativa completa, com o mapeamento do `Money` e a estratégia transacional, entra neste documento junto com a camada de persistência.

### MiniStack no lugar do LocalStack

A seção 4 aceita os dois. As imagens atuais do LocalStack exigem um token de autenticação, mudança que entrou em vigor em março de 2026. Com ele, quem avalia teria de criar uma conta antes de rodar `docker compose up`. O MiniStack é de código aberto e sobe sem conta.

A escolha não foi feita por confiança na documentação. O arquivo `test/integration/sqs-emulator.test.ts` prova, no próprio emulador, os seis comportamentos de que o consumidor vai depender:

1. a ordem é preservada dentro de um `MessageGroupId`;
2. uma mensagem recebida e não apagada volta a ficar visível quando o visibility timeout expira;
3. `ChangeMessageVisibility` com valor 0 devolve a mensagem na hora;
4. um segundo envio com o mesmo `MessageDeduplicationId` não é entregue de novo;
5. depois de `maxReceiveCount` recebimentos sem delete, a mensagem vai para a DLQ;
6. enquanto uma mensagem de um grupo está em processamento, a próxima do mesmo grupo não é entregue, mas a de outro grupo é.

Dois detalhes observados nesses testes:

- **O redrive para a DLQ acontece em uma tentativa de recebimento, não por temporizador.** A mensagem só é movida quando alguém tenta recebê-la de novo depois de atingido o limite. O consumidor precisa continuar fazendo polling na fila de origem.
- **O emulador guarda as filas em memória.** Sem persistência, reiniciar o container apaga as filas e o readiness fica em 503. Por isso o serviço `sqs` do Compose liga `PERSIST_STATE` e usa um volume.

## Decisões da fundação

### Sem etapa de build

O Bun executa TypeScript diretamente, então a imagem Docker copia `src/` e não há transpilação. A consequência é que o `tsconfig.json` passa a ser lido em tempo de execução: é dele que o Bun tira `experimentalDecorators` e `emitDecoratorMetadata`, e sem essas duas opções a injeção de dependência do NestJS falha. Por isso o `tsconfig.json` é copiado para a imagem.

O custo é que um erro de tipo não impede a aplicação de iniciar. A checagem de tipos roda separada, com `tsc --noEmit`, no script `check` e no CI.

### Um job de setup altera a infraestrutura; a aplicação, não

No Compose, o serviço `setup` aplica as migrations, cria as filas e termina. O serviço `app` só inicia depois que ele termina com sucesso.

O motivo é a restrição 8 da seção 5: a solução precisa estar correta com várias instâncias. Se cada instância aplicasse migrations ao subir, três instâncias iniciando juntas disputariam a mesma alteração de schema. Com um job único, a pergunta "quem migra?" tem uma resposta só. Em produção esse papel é do pipeline de deploy.

A criação das filas é idempotente: cria a fila se ela não existe e, se existe, converge os atributos. Um `CreateQueue` simples falharia no SQS real ao encontrar uma fila com atributos diferentes.

### Migrations escritas à mão, em SQL, sempre reversíveis

A seção 4 pede migrations versionadas e reversíveis, e a restrição 9 exige que unicidade, imutabilidade e não-negatividade sejam garantidas pelo schema. Constraints, índices parciais e triggers são parte do desenho avaliado, então são escritos explicitamente, e não gerados por comparação automática entre entidades e banco.

Cada migration roda dentro de uma transação. O `down()` é obrigatório: a classe base do MikroORM traz um `down()` vazio, e esquecê-lo passaria sem erro. Um teste de unidade confere o nome de cada arquivo e a presença do `down()`.

### Configuração validada na subida

Todas as variáveis de ambiente são obrigatórias e passam por um schema. Configuração inválida derruba o processo na inicialização com um único erro que lista cada variável e o motivo. O erro cita só os nomes, nunca os valores, porque algumas variáveis são credenciais.

A alternativa, valores padrão dentro do código, foi descartada: uma variável esquecida em produção cairia silenciosamente em um valor de desenvolvimento.

### Liveness e readiness separados

As seções 9 e 12 pedem os dois.

- `GET /health/live` responde 200 sem consultar nenhuma dependência. Diz apenas que o processo está de pé.
- `GET /health/ready` consulta PostgreSQL e SQS em paralelo, com limite de 2 segundos para cada um. Responde 200 se os dois estão acessíveis e 503 caso contrário, indicando qual falhou.

A aplicação inicia mesmo com o PostgreSQL fora do ar e passa a responder 503 no readiness. Derrubar o processo nesse caso causaria um ciclo de reinícios que não ajuda em nada, porque o problema está fora dele.

O readiness confere a existência da fila principal, e não só se o endpoint do SQS responde. Um SQS acessível mas sem a fila ainda é um ambiente em que a aplicação não consegue trabalhar.

### Logs estruturados

A seção 12 pede logs em JSON com identificadores de correlação e sem dados sensíveis.

- Uma linha JSON por evento, com `level` em texto, `time` em ISO-8601 e `service`.
- O `correlationId` vem do header `x-correlation-id` ou é gerado, fica em um `AsyncLocalStorage` e é acrescentado automaticamente a toda linha de log da requisição. Nenhuma função precisa recebê-lo por parâmetro.
- O header só é aceito se for curto e formado por caracteres seguros. Ele é devolvido na resposta e escrito nos logs, então aceitar qualquer conteúdo abriria espaço para injeção de linhas de log.
- O log de requisição registra método, caminho, status e duração. Corpo, cabeçalhos e query string nunca são registrados.

Os demais campos pedidos pela seção 12 (`messageId`, `transactionId`, `walletId`, `providerId`) entram com o processamento de transações.

### Encerramento

Ao receber `SIGTERM`, o NestJS fecha o servidor HTTP e as conexões, e o container termina com código 0. O tratamento das mensagens em andamento, pedido na seção 10, entra com o consumidor da fila.

### Testes de integração contra containers reais

A seção 13 exige PostgreSQL e emulador de SQS reais, e trocar os dois por mocks é falha eliminatória na seção 14. Os testes de integração rodam contra os containers do Compose. Os testes de unidade ficam ao lado do código e não precisam de infraestrutura.

## Modelo de domínio

### Camadas e fronteiras

| Pasta                      | O que contém                                                                                                    |
| -------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `src/shared`               | `Money`, erros de domínio, backoff, JSON canônico, envelope `IntegrationEvent`, portas `Clock` e `IdGenerator`. |
| `src/wallet/domain`        | `Wallet`, `WalletLedgerEntry`, `LedgerDirection` e o evento `WalletBalanceChanged`.                             |
| `src/wagering/domain`      | `WagerTransaction`, tipos e estados, política de referência, códigos de falha e os três eventos de transação.   |
| `src/wagering/application` | Cálculo do hash do payload (`computePayloadHash`). Fica fora do domínio porque usa `node:crypto`.               |
| `src/messaging/domain`     | `InboxMessage` e `OutboxMessage`.                                                                               |

A direção das dependências é fixa:

- `shared` não importa nenhuma outra pasta do projeto;
- `wallet/domain` importa só `shared`;
- `wagering/domain` importa `shared` e um único arquivo de fora, `wallet/domain/ledger-direction.ts`, porque a direção do lançamento de um `ROLLBACK` depende do enum `LedgerDirection`. Importar só o enum evita acoplar a transação à `Wallet`;
- `messaging/domain` importa só `shared`.

Nenhuma dessas quatro pastas importa framework. O único pacote externo permitido é o `decimal.js`; `node:*`, NestJS, MikroORM, zod e pino são recusados. Quem faz essa conferência é o `src/architecture.spec.ts`: ele lê o código-fonte de cada pasta, extrai todo `import`, `export ... from`, `import()` e `require()` (expressões regulares somadas ao scanner de imports do próprio Bun, que cobre formas que elas não enxergam) e falha se algum aponta para fora do permitido. O teste também exige que as quatro pastas existam, tenham arquivos e contenham um arquivo âncora, para que uma pasta movida ou esvaziada não passe em silêncio. Assim a regra não depende de revisão manual. O teste não olha `wagering/application`, que usa `node:crypto` por desenho.

O domínio também não lê o relógio nem gera identificadores. Datas e ids entram por parâmetro (`at`, `createdAt`, `id`, `entryId`). As portas `Clock` (`now()`) e `IdGenerator` (`next()`) existem em `shared` para quem orquestra; ainda não há implementação delas. A consequência prática é que os testes não dependem de hora real nem de sorteio, e tudo o que muda junto numa operação pode usar o mesmo instante.

Os erros de domínio herdam de `DomainError` e têm um `code` estável. As mensagens nunca repetem o valor recebido, porque a seção 12 proíbe payload financeiro em log.

Seguindo a seção 6.0, todas as classes têm construtor privado (ou protegido, nos eventos) e são criadas por factories estáticas: `Money.from` e `Money.zero`, `Wallet.open`, `WalletLedgerEntry.create`, `WagerTransaction.create` e `createOpening`, `InboxMessage.receive`, `OutboxMessage.enqueue`, `XxxEvent.from`. A factory `rehydrate`, usada para reconstruir um objeto lido do banco, não revalida nada: confia no estado, que já foi validado quando foi gravado. Revalidar na leitura faria uma regra nova tornar ilegível um registro antigo.

Todas as factories recusam texto em branco (vazio ou só espaços) com a mesma função, `isBlank` em `src/shared/blank.ts`, e nenhuma delas guarda um `Date` de quem chamou: como o `Date` é mutável no JavaScript, cada objeto de domínio guarda uma cópia de toda data que recebe (inclusive em `rehydrate`) e devolve uma cópia a cada leitura.

### Money

`Money` recebe e devolve `amount` como string. O formato aceito é `^(0|[1-9]\d{0,16})(\.\d{1,2})?$`:

- parte inteira de 1 a 17 dígitos, sem zeros à esquerda (`"0025.50"` e `"007"` são recusados);
- parte decimal opcional, com 1 ou 2 dígitos;
- recusados também: sinal (`+` ou `-`), espaço, string vazia, notação científica, `NaN`, `Infinity`, valor que não seja string e valor com 3 casas ou mais.

A saída (`toJSON`, `toString`) tem sempre 2 casas: `"25"` entra e sai `"25.00"`. A seção 6.1 lista como inválido "mais de 2 casas", não "menos de 2", e o texto também diz que o valor é serializado com escala fixa de 2. Adotamos a leitura que aceita 0, 1 ou 2 casas na entrada e normaliza a saída. A alternativa, exigir exatamente 2 casas na entrada, recusaria `"25"`, que o enunciado não proíbe. Se a avaliação preferir a leitura estrita, a mudança é uma linha no padrão.

Os 17 dígitos inteiros existem para o valor caber em `NUMERIC(19,2)` (17 inteiros mais 2 decimais) quando houver banco, sem estouro. A proibição de zeros à esquerda dá um único texto para cada valor, e faz o limite de 17 contar dígitos de verdade: sem ela, `"000000000000000001"` seria recusado por tamanho embora valha 1.

Pontos de projeto:

- **Nunca `number`.** A restrição 1 da seção 5 proíbe. O valor interno é um `Decimal`; o contrato é string.
- **Nenhum arredondamento.** Soma e subtração de valores com 2 casas são exatas, e uma entrada com 3 casas é recusada, nunca arredondada. Se um resultado sair do intervalo de `NUMERIC(19,2)` (módulo maior que `99999999999999999.99`), a operação lança `InvalidMoneyError`: não trunca nem satura.
- **Negativo só como resultado.** `from` nunca aceita sinal, então um valor negativo só existe como resultado de `subtract` ou `negate` (por exemplo, a diferença de uma reconciliação). Zero nunca é negativo: `negate()` de zero devolve `"0.00"`, `isNegative()` é falso e é igual ao zero.
- **Moeda.** O formato é três letras maiúsculas. O código confere só o formato, não consulta a lista ISO-4217. `add`, `subtract` e `isLessThan` entre moedas diferentes lançam `CurrencyMismatchError` (seção 6.1). `equals` devolve `false`: igualdade entre objetos de valor sempre tem resposta (moedas diferentes são valores diferentes), enquanto somar ou ordenar moedas diferentes não faz sentido.
- **Imutável.** Toda operação devolve uma instância nova e a instância é congelada (`Object.freeze`).

Sobre o `decimal.js`: por padrão ele arredonda resultados com mais de 20 dígitos significativos, e a soma de dois valores no limite de `NUMERIC(19,2)` pode precisar de exatamente 20. Por isso `Money` usa uma cópia isolada do construtor (`Decimal.clone`) com precisão 40, e uma chamada global a `Decimal.set()` em outro ponto do código não consegue alterar a aritmética monetária.

### Wallet e ledger

A `Wallet` tem `open`, `debit` e `credit`.

- `Wallet.open` devolve `{ wallet, openingEntry? }`. O saldo inicial não pode ser negativo e a versão começa em 1. Se o saldo inicial é maior que zero, também devolve o lançamento `CREDIT` de abertura (`balanceBefore` zero, `balanceAfter` igual ao saldo inicial). Esse lançamento exige que o chamador informe o id da transação `OPENING` e o id do lançamento. Com saldo zero não há lançamento (a seção 9 só pede o `OPENING` quando o saldo é maior que zero).
- `debit` e `credit` recebem `{ money, transactionId, entryId, at }` e devolvem o `WalletLedgerEntry` correspondente.

**Por que o agregado devolve o lançamento.** A seção 6.2 exige que saldo e ledger andem juntos. Se a `Wallet` só mudasse o saldo e o chamador criasse o lançamento depois, bastaria esquecer a segunda chamada para os dois divergirem. Do jeito implementado, não existe forma de alterar o saldo sem receber o lançamento que deve ser gravado com ele. A assinatura é decisão nossa, como o enunciado permite.

**Ordem das checagens** em `debit` e `credit`:

1. moeda da operação igual à da wallet, senão `CurrencyMismatchError`;
2. valor positivo, senão `InvalidWalletError` (zero e negativo são recusados);
3. só no débito: saldo suficiente, senão `InsufficientFundsError`;
4. cálculo do novo saldo (pode lançar `InvalidMoneyError` se estourar o intervalo) e montagem do lançamento, que valida a própria aritmética;
5. só então o saldo, a versão e `updatedAt` mudam.

Uma operação que falha em qualquer passo não altera nada na wallet.

**Versão.** Começa em 1 na abertura e sobe de 1 em 1 a cada `debit` ou `credit` que dá certo. O crédito de abertura não incrementa: o exemplo da seção 9 mostra `version: 1` na resposta de criar uma wallet com 1000.00, então a abertura conta como parte da criação. Uma operação que falha não muda a versão. `LOSS` não move saldo (`affectsBalance()` é falso), então não gera lançamento nem muda a versão.

**`walletVersion` no lançamento.** É um campo a mais, decisão nossa: a versão da wallet logo depois do lançamento. Dá a cada lançamento uma posição fixa na sequência da sua wallet, que não depende de relógio (dois lançamentos podem ter o mesmo `createdAt`). Serve de base para o cursor estável da listagem do ledger (seção 9) e para uma chave única `(walletId, walletVersion)` no banco, que pega lançamento duplicado ou fora de ordem. Em termos precisos: o lançamento de abertura tem `walletVersion` 1, então numa wallet aberta com saldo a sequência é 1, 2, 3, ...; numa wallet aberta com saldo zero não há lançamento de abertura e o primeiro lançamento já nasce na versão 2.

**Imutabilidade estrutural.** Todos os campos de `WalletLedgerEntry` são `readonly`, não há setters nem métodos de transição, e o construtor chama `Object.freeze(this)`. `Money` também é congelado. O congelamento não alcança o interior de um `Date`, que o JavaScript deixa mutável; por isso o lançamento guarda uma cópia do `createdAt` recebido e devolve outra cópia a cada leitura, e mudar uma data de fora não altera o lançamento. `WalletLedgerEntry.create` valida: ids não vazios nem só espaços, valor positivo, mesma moeda nos três valores, saldos não negativos, `walletVersion` inteiro maior ou igual a 1 e a aritmética (`isBalanced()`: crédito soma, débito subtrai). Falha vira `InvalidLedgerEntryError`. A aritmética é conferida pela diferença entre os dois saldos, e não por `balanceBefore + money`, que poderia sair do intervalo do `Money`.

**O que o objeto não garante.** Da seção 6.2, ficam fora do alcance de um objeto em memória e dependem do banco e da estratégia de lock, que ainda não existem:

- no máximo uma wallet por `playerId` e `currency`: o objeto não enxerga as outras wallets;
- ausência de lost update: duas instâncias da aplicação podem ler o mesmo saldo e as duas debitar, e cada objeto, sozinho, está correto. A seção 8 pede que a estratégia (lock pessimista, otimista com `version`, update condicionado) seja escolhida e justificada, e isso entra junto com a persistência;
- saldo e lançamento gravados na mesma transação SQL: o objeto entrega os dois, mas é a persistência que precisa gravá-los juntos;
- lançamento que nunca é alterado ou apagado (restrição 5 da seção 5) e no máximo um lançamento por transação por wallet: em memória o lançamento é congelado, mas só o schema impede um `UPDATE` ou `DELETE`.

A não-negatividade do saldo é garantida pelo objeto, e a restrição 9 da seção 5 exige que o schema a repita.

### Transação e estados

`WagerTransaction` nasce `PENDING` por `create`, que valida: textos obrigatórios que não estejam em branco, valor maior que zero, `kind` conhecido e diferente de `OPENING`, `providerId` diferente de `internal` e a regra de referência por tipo (tabela abaixo). Falha vira `InvalidWagerTransactionError`.

**Transições válidas** (seção 6.3 pede que sejam definidas e documentadas; a mesma tabela está no código, em `wager-transaction-status.ts`):

| De                  | Para                | Método                   |
| ------------------- | ------------------- | ------------------------ |
| `PENDING`           | `PROCESSED`         | `markProcessed`          |
| `PENDING`           | `REJECTED`          | `reject`                 |
| `PENDING`           | `PENDING_REFERENCE` | `markPendingReference`   |
| `PENDING`           | `FAILED`            | `fail`                   |
| `PENDING_REFERENCE` | `PROCESSED`         | `markProcessed`          |
| `PENDING_REFERENCE` | `REJECTED`          | `reject`                 |
| `PENDING_REFERENCE` | `FAILED`            | `fail`                   |
| `PENDING_REFERENCE` | `PENDING_REFERENCE` | `scheduleReferenceRetry` |

`PROCESSED`, `REJECTED` e `FAILED` são terminais. Qualquer método de transição chamado sobre eles lança `InvalidTransactionStateError`, como a seção 6.3 pede: é erro de programação, não caminho de negócio. Não existe volta de `PENDING_REFERENCE` para `PENDING`. Todo método valida todas as precondições antes de mudar qualquer campo, então uma chamada que lança deixa a transação intacta. As transações terminais também não mudam por fora: `processedAt` e `nextAttemptAt` são cópias guardadas no objeto e devolvidas como cópias, então alterar a data recebida ou a devolvida não muda o resultado já decidido.

Regras de cada transição:

- `markPendingReference(now)` só sai de `PENDING` e só vale para transação que declara referência. Zera `attempts` e agenda a primeira tentativa 1 segundo depois.
- `reject(code, observedBalance, at)` recusa `INFRASTRUCTURE_FAILURE`, e `fail(code, at)` aceita só esse código. Assim `REJECTED` significa sempre regra de negócio e `FAILED` sempre erro permanente de infraestrutura, e um código não vira o outro por engano.
- `markProcessed(referenceTransactionId, observedBalance, at)` exige o id interno da referência exatamente quando a transação declara `referenceExternalTransactionId`, e `observedBalance` na moeda da transação. `markProcessed` e `reject` recusam um `observedBalance` negativo, porque a wallet nunca tem saldo negativo.
- Toda transição para estado terminal zera `nextAttemptAt`.

**Campos além do esqueleto da seção 6.3:**

- `observedBalance`: saldo da wallet no momento em que o resultado foi decidido. A regra 7 da seção 7 manda o replay devolver "o saldo observado naquele momento", e o saldo atual da wallet pode já ser outro. É obrigatório em `markProcessed`, opcional em `reject` (só quando um saldo foi lido) e não é gravado em `fail`.
- `attempts` e `nextAttemptAt`: controlam o reprocessamento de `PENDING_REFERENCE` (seção 7.1). `attempts` conta as retentativas já agendadas. Ao entrar em espera o primeiro prazo é de 1 s (`attempts` zero); cada `scheduleReferenceRetry` incrementa `attempts` e agenda o prazo seguinte da curva de backoff (2 s, 4 s, 8 s, ...). `isReferenceRetryDue(now)` diz se já venceu e `hasExhaustedReferenceAttempts(max)` compara `attempts` com um limite que vem de fora. O domínio não fixa esse limite (ver "Limitações conhecidas").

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

`evaluateReference(tx, reference, alreadyReversed)` é uma função pura. Quem chama busca a referência por `(providerId, referenceExternalTransactionId)` e calcula `alreadyReversed` (existe outra transação `PROCESSED` do tipo `REFUND` ou `ROLLBACK` apontando para a mesma referência). A função devolve uma de três decisões:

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
8. `REFUND` ou `ROLLBACK` e `alreadyReversed` verdadeiro: `REJECT` com `REFERENCE_ALREADY_REVERSED`.
9. Caso contrário: `ACCEPT`.

A ordem vai do que nunca muda para o que depende de estado. Os passos 3 a 6 comparam fatos fixos das duas transações; só depois olhamos em que estado a referência está. Com isso, um pedido que nunca poderá ser aplicado (um valor errado, uma rodada diferente) é rejeitado na hora, mesmo que a referência ainda esteja pendente, e `WAIT` só aparece quando nada fixo já condenou o pedido.

**Reversão única.** A regra 4 da seção 7 diz que uma referência "não pode ser revertida duas vezes pelo mesmo tipo de operação". Lida ao pé da letra, ela permitiria um `REFUND` e um `ROLLBACK` sobre a mesma `BET`, e a aposta seria creditada duas vezes, embora a tabela da seção 7 diga que cada um dos dois reverte "uma única vez". Adotamos a leitura mais restrita: uma transação aceita no máximo uma reversão `PROCESSED`, seja `REFUND` ou `ROLLBACK`. A leitura literal deixaria passar o crédito em dobro; a restrita só rejeita o que o enunciado deixa ambíguo. Garantir que duas reversões concorrentes da mesma referência não passem juntas é trabalho do banco e do lock, e não da função.

**Limitações da política, ditas com franqueza:**

- Um `WIN` ou `LOSS` que referencia uma `BET` já revertida é aceito. O enunciado não define a liquidação de uma aposta (quantas liquidações uma `BET` aceita, se uma `BET` estornada ainda pode ser liquidada), e a regra de reversão única só se aplica a `REFUND` e `ROLLBACK`. Preferimos não inventar uma regra que o enunciado não pede.
- `gameId` não é comparado entre a transação e a referência, porque a regra 2 da seção 7 lista provider, player, wallet, moeda e rodada, e não o jogo.
- O valor de `WIN` e `LOSS` não é comparado com o da aposta: um prêmio não precisa ser igual à aposta.

### Códigos de falha

A seção 7.2 deixa a taxonomia por nossa conta. Os códigos estão em `src/wagering/domain/failure-code.ts`. Toda transação `REJECTED` ou `FAILED` carrega um deles, e só `INFRASTRUCTURE_FAILURE` vai com `FAILED`.

O resultado de uma transação é terminal, e pela regra 7 da seção 7 e pela seção 9, repetir a mesma idempotency key devolve o resultado original, nunca reavalia. Por isso "corrigir" e "reenviar" nas orientações abaixo sempre significam enviar uma transação nova, com outro `externalTransactionId` (e, portanto, outra idempotency key). Reenviar o mesmo pedido não muda nada.

| Código                        | Significado                                                                                                                                                  | O que o provedor deve fazer                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| `INSUFFICIENT_FUNDS`          | Uma `BET` deixaria o saldo abaixo de zero. Nada foi debitado.                                                                                                | Desistir desta aposta: foi recusada.                                             |
| `REVERSAL_INSUFFICIENT_FUNDS` | Um `ROLLBACK` que debita (reverte uma `WIN` ou um `REFUND`) deixaria o saldo abaixo de zero. Nada foi debitado e a tentativa fica registrada para auditoria. | Não repetir automaticamente; tratar por reconciliação manual.                    |
| `REFERENCE_NOT_FOUND`         | A transação referenciada não chegou dentro do limite de tentativas.                                                                                          | Enviar a transação referenciada que faltou e depois enviar uma transação nova.   |
| `REFERENCE_MISMATCH`          | A referência existe, mas é de outro provider, player, wallet ou rodada.                                                                                      | Corrigir a referência no payload e enviar uma transação nova.                    |
| `REFERENCE_KIND_NOT_ALLOWED`  | Este tipo não pode referenciar o tipo da transação referenciada.                                                                                             | Corrigir a referência ou o tipo e enviar uma transação nova.                     |
| `REFERENCE_NOT_PROCESSED`     | A referência terminou `REJECTED` ou `FAILED`, então não há o que liquidar ou reverter.                                                                       | Desistir.                                                                        |
| `REFERENCE_AMOUNT_MISMATCH`   | O valor de um `REFUND` ou `ROLLBACK` difere do da referência (reversão parcial não é suportada).                                                             | Corrigir o valor e enviar uma transação nova.                                    |
| `REFERENCE_ALREADY_REVERSED`  | A referência já tem um `REFUND` ou `ROLLBACK` processado.                                                                                                    | Desistir: a reversão já foi aplicada.                                            |
| `CURRENCY_MISMATCH`           | A moeda difere da moeda da referência (e, na camada de processamento, da wallet).                                                                            | Corrigir a moeda e enviar uma transação nova.                                    |
| `PLAYER_MISMATCH`             | O `playerId` não é o dono da wallet.                                                                                                                         | Corrigir o jogador ou a wallet e enviar uma transação nova.                      |
| `INFRASTRUCTURE_FAILURE`      | Erro permanente de infraestrutura, não regra de negócio. Nada foi aplicado; o registro fica para auditoria.                                                  | Contatar o operador e enviar uma transação nova quando o problema for resolvido. |

**`INSUFFICIENT_FUNDS` e `REVERSAL_INSUFFICIENT_FUNDS` são códigos distintos porque a regra 9 exige.** São situações operacionalmente diferentes. Uma aposta sem saldo é o jogo funcionando: o jogador não tem dinheiro e o provedor encerra a jogada. Um estorno que não cabe no saldo significa que o provedor e a plataforma discordam sobre o que aconteceu, e isso pede investigação, não nova tentativa.

Hoje, `evaluateReference` produz `REFERENCE_MISMATCH`, `CURRENCY_MISMATCH`, `REFERENCE_KIND_NOT_ALLOWED`, `REFERENCE_AMOUNT_MISMATCH`, `REFERENCE_NOT_PROCESSED` e `REFERENCE_ALREADY_REVERSED`, e `insufficientFundsFailureCode()` escolhe entre os dois de saldo. `REFERENCE_NOT_FOUND`, `PLAYER_MISMATCH` e `INFRASTRUCTURE_FAILURE` existem no enum, mas nenhum código os emite ainda: dependem da camada de processamento, que não existe.

### Hash do payload

A seção 9 exige que o algoritmo do `payloadHash` esteja documentado. O hash serve para decidir, quando chega uma idempotency key já conhecida, se o pedido é um replay (mesmo hash) ou um conflito (hash diferente). O cálculo, em `src/wagering/application/payload-hash.ts`, é:

1. Escolhe um por um os campos de negócio: `providerId`, `externalTransactionId`, `playerId`, `walletId`, `roundId`, `gameId`, `kind`, `money` e, só quando existe, `referenceExternalTransactionId`. Escolher campo a campo impede que uma propriedade extra do objeto recebido entre no hash. Antes disso, `computePayloadHash` lança `TypeError` se `providerId`, `externalTransactionId`, `playerId`, `walletId`, `roundId`, `gameId` ou `kind` estão em branco, ou se `referenceExternalTransactionId` foi informado em branco: um campo ausente sairia do JSON canônico e ainda assim geraria um hash.
2. `money` entra como `{ "amount", "currency" }` pelo `toJSON()` do `Money`, com o valor já normalizado para 2 casas.
3. Serializa em JSON canônico (`canonicalJson`):
   - as chaves de cada objeto são ordenadas, em todos os níveis, pela ordem padrão de `Array.prototype.sort`;
   - a ordem dos arrays é mantida;
   - não há espaços;
   - propriedades `undefined` são omitidas (é assim que a referência ausente some do hash);
   - só aceita texto, booleano, `null`, número finito, array e objeto simples. Qualquer outra coisa (número não finito, `bigint`, `Date`, `Map`, instância de classe, estrutura circular) lança `TypeError`, para que um valor sem forma JSON óbvia nunca entre no hash por acidente.
4. Codifica em UTF-8, aplica SHA-256 e escreve o resultado em hexadecimal minúsculo (64 caracteres).

Exemplo do texto que vai para o SHA-256, para uma `BET` sem referência:

```json
{
  "externalTransactionId": "t-1",
  "gameId": "g-1",
  "kind": "BET",
  "money": { "amount": "25.00", "currency": "BRL" },
  "playerId": "p-1",
  "providerId": "provider-a",
  "roundId": "r-1",
  "walletId": "w-1"
}
```

**Fora do hash:** o header `Idempotency-Key`, o `messageId`, o `occurredAt` e o `type` da mensagem. São metadados de transporte, como a seção 9 pede. Com eles fora, a mesma operação gera o mesmo hash pela API HTTP e pela fila. A idempotency key é a chave da busca, e o hash é o que se compara depois de achá-la. Os textos dos campos não são normalizados (sem `trim`, sem mudança de caixa): `"Round-1"` e `"round-1"` são payloads diferentes.

Como o valor entra normalizado, `"25"` e `"25.00"` são o mesmo payload: um provedor que reenvia o mesmo valor escrito de outro jeito recebe replay, não conflito. O domínio só compara (`matchesPayload`, igualdade de texto). O cálculo vive na camada de aplicação porque usa `node:crypto`, que o domínio não importa.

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

Os eventos estão modelados e testados, mas nada os cria nem publica ainda: não há processamento de transação nem worker de outbox.

### Inbox e outbox

`InboxMessage` guarda `messageId`, `consumerName`, `payloadHash`, `receivedAt` e `processedAt`. `receive` recusa texto em branco nos três primeiros e `markProcessed` lança `InvalidMessageStateError` se a mensagem já foi processada. Ele só modela o registro: a deduplicação de verdade depende de uma chave única no banco, que ainda não existe.

`OutboxMessage` guarda o evento já serializado. `enqueue(event)` recebe um único argumento, como no enunciado, e copia `eventId`, `aggregateId`, `eventType` e `occurredAt`. O `payload` é um instantâneo JSON independente de `event.toJSON()` (serializado e lido de volta), então uma mudança posterior no evento ou nos seus dados não altera o que será publicado. O **`id` da outbox é o `eventId`**: uma linha por evento, e o mesmo id serve ao consumidor como chave de deduplicação. A seção 11 manda a duplicata ser segura: se o processo cai depois de publicar e antes de `markPublished`, o evento sai de novo, com o mesmo id, e o consumidor o reconhece.

- `isPending()` é verdadeiro até haver `publishedAt`. `isDue(now)` exige pendente e (`nextAttemptAt` ausente ou menor ou igual a `now`), então uma mensagem nova já está pronta.
- `markPublished(at)` grava `publishedAt` e limpa `nextAttemptAt`. `scheduleRetry(now)` soma 1 a `attempts` e agenda `nextAttemptAt = now + backoff(attempts)`. As duas lançam `InvalidMessageStateError` numa mensagem já publicada.

**Backoff.** A função única `exponentialBackoffMs(attempt)` devolve `min(1000 ms × 2^(attempt − 1), 300000 ms)`, para `attempt` inteiro maior ou igual a 1 (outro valor lança `RangeError`). A outbox e a espera por referência usam a mesma função. Os atrasos são:

| Tentativa | 1   | 2   | 3   | 4   | 5    | 6    | 7    | 8     | 9     | 10 em diante |
| --------- | --- | --- | --- | --- | ---- | ---- | ---- | ----- | ----- | ------------ |
| Atraso    | 1 s | 2 s | 4 s | 8 s | 16 s | 32 s | 64 s | 128 s | 256 s | 300 s (teto) |

O teto é de 5 minutos. **Não há jitter** (variação aleatória): a curva é determinística, de modo que os testes conferem os valores exatos e que o domínio continua sem fonte de aleatoriedade, assim como não tem relógio nem gerador de id. A alternativa, somar um sorteio ao atraso, evita que várias mensagens que falharam juntas tentem de novo ao mesmo tempo, mas exigiria uma nova porta para o sorteio dentro do domínio. O custo dessa escolha está em "Limitações conhecidas".

## Limitações conhecidas

- Não há persistência. As garantias da seção 6.2 que dependem do banco (uma wallet por jogador e moeda, ausência de lost update, saldo e lançamento gravados juntos, lançamento imutável no schema) ainda não existem; ver "Wallet e ledger". Pelo mesmo motivo, ainda não há estratégia de concorrência escolhida.
- O limite de tentativas (ou TTL) da espera por referência, que a seção 7.1 manda definir e justificar, ainda não está definido. O domínio só expõe `hasExhaustedReferenceAttempts(max)` e recebe o limite de fora. Rejeitar com `REFERENCE_NOT_FOUND` ao esgotar o limite fica para a camada de processamento, que ainda não existe.
- O backoff não tem jitter. Muitas mensagens que falharam no mesmo instante (por exemplo, numa queda do broker) tentam de novo em sincronia. A escolha foi por previsibilidade e testabilidade.
- Um `WIN` ou `LOSS` que referencia uma `BET` já estornada é aceito, e `gameId` não é comparado com o da referência. Os dois motivos estão em "Política de referência".
- `PLAYER_MISMATCH`, `REFERENCE_NOT_FOUND` e `INFRASTRUCTURE_FAILURE` existem na taxonomia, mas nenhum código os emite ainda.
- A moeda é validada só pelo formato (três letras maiúsculas), não contra a lista ISO-4217. O modelo é multi-moeda, e o desafio permite assumir só `BRL`.
- A entrada de `Money` aceita `"25"` e normaliza para `"25.00"`; a leitura estrita da seção 6.1 (exigir 2 casas na entrada) recusaria. Ver "Money".
- `src/architecture.spec.ts` confere as quatro pastas de domínio por leitura do texto dos imports; uma pasta nova não é coberta até ser listada no teste. Um import só de tipo com `$` no nome ou com comentário dentro da cláusula escapa tanto das expressões regulares quanto do scanner, que ignora imports só de tipo.
- O emulador de SQS não é a AWS. Os testes fixam o comportamento observado na versão 1.5.44 do MiniStack; latência, limites de throughput e janelas de deduplicação reais não são reproduzidos.
- As credenciais do `docker-compose.yml` são fixas e fictícias. Servem ao ambiente local e não devem ser reaproveitadas.
- As portas do Compose são publicadas em todas as interfaces da máquina, o que é adequado apenas para desenvolvimento local.
