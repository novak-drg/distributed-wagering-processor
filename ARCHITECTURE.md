# Arquitetura

Este documento registra as decisões técnicas do projeto, as alternativas descartadas e as limitações conhecidas. Ele cresce junto com o código e só descreve o que já está implementado. O enunciado está em [`docs/CHALLENGE.md`](docs/CHALLENGE.md); as seções citadas abaixo são dele.

## Estado atual

Fundação, modelo de domínio e persistência. A aplicação sobe com configuração validada, logs estruturados, health checks, executor de migrations e criação das filas. O modelo de domínio existe e é coberto por testes de unidade: `Money`, `Wallet`, lançamento do ledger, `WagerTransaction`, política de referência, códigos de falha, hash do payload, eventos de integração, inbox e outbox.

A persistência também existe: o schema do PostgreSQL em quatro migrations reversíveis, os repositórios que o usam e a estratégia transacional (um executor de transações e a trava pessimista por carteira). A justificativa está em "MikroORM", "Persistência" e "Concorrência", e os testes contra um PostgreSQL real estão em "Testes de persistência".

Ainda não há casos de uso, API HTTP de transações, consumidor da fila nem worker de outbox. Os repositórios existem como classes e são exercitados pelos testes de integração, mas ainda não estão registrados em módulos de feature do NestJS: o único provider de persistência do container é o executor de transações, que o `DatabaseModule` exporta. Por isso as garantias que dependem de um fluxo completo (resposta da API, entrega da fila, publicação de eventos) ainda não existem; as que o banco e os repositórios podem dar sozinhos existem e estão provadas. O que falta está em "Limitações conhecidas".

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

A seção 4 pede que a escolha do ORM, o mapeamento do `Money` e a estratégia transacional sejam justificados aqui. As três justificativas seguem abaixo.

#### Por que MikroORM

A seção 4 aceita MikroORM ou TypeORM, indica o MikroORM como preferencial e exclui Prisma e os demais. Dos recursos que ela cita, usamos dois: `EntityManager.transactional()`, que abre a transação, confirma quando o trabalho termina e desfaz quando ele falha, e `LockMode`, que faz o ORM emitir `SELECT ... FOR UPDATE` (trava pessimista) e `FOR UPDATE SKIP LOCKED`. Não usamos o Unit of Work nem o Identity Map como mecanismo de gravação; o porquê está em "Estratégia transacional". Como o que precisamos o MikroORM já entrega e o enunciado o prefere, não houve motivo técnico para trocar de ORM. Ele também fornece o `Migrator` que roda as migrations de SQL escritas à mão.

#### Como o ORM é usado

- **Registros planos.** Cada tabela tem um registro definido com `defineEntity` (um arquivo `*.record.ts` em `infrastructure/persistence` de cada área). Os registros não usam decorators e não têm relações: uma chave estrangeira é uma coluna comum (`walletId` é um `uuid`, não um objeto `Wallet`). O domínio não conhece os registros.
- **Classes de domínio puras.** `Wallet`, `WagerTransaction` e os demais continuam sem importar MikroORM (o `src/architecture.spec.ts` confere). Deixar o ORM instanciar e alterar essas classes passaria por cima das factories e do congelamento dos objetos, e as invariantes da seção 6 deixariam de estar encapsuladas. Por isso há uma camada de tradução entre os dois.
- **Mappers puros.** São funções (`walletFromRow`, `walletToRow` e as equivalentes de cada tabela) sem acesso a banco. A leitura reconstrói o objeto de domínio por `rehydrate`, como manda a seção 6.0, sem revalidar o que já foi validado ao gravar. Duas conversões ficam nos mappers: `NULL` do banco vira `undefined` no domínio (o ORM devolve `null`) e um valor de `kind`, `status`, `direction` ou `failure_code` que não existe no domínio lança `Error`, porque dado corrompido deve falhar alto em vez de virar um objeto errado. Na gravação, os mappers também lançam `Error` para um texto que o PostgreSQL não guardaria igual ao original (ver "Convenções de tipo").

#### Mapeamento do `Money`

A seção 6.1 permite guardar valor e moeda em colunas separadas. O mapeamento é:

| No domínio                                      | No registro                              | No banco                                                |
| ----------------------------------------------- | ---------------------------------------- | ------------------------------------------------------- |
| `Money` (valor e moeda)                         | `string` com 2 casas e `string` da moeda | `numeric(19,2)` e `varchar(3)`                          |
| Saldo observado da transação                    | par de colunas próprio, anulável         | `observed_balance_amount` e `observed_balance_currency` |
| Valor, saldo antes e saldo depois do lançamento | três `string` e uma moeda                | três `numeric(19,2)` e uma coluna `currency`            |

- **Nunca `number`.** A restrição 1 da seção 5 proíbe dinheiro em `number`. No registro a coluna é declarada como decimal lido como `string` (`p.decimal('string')`), e um teste confere que o valor `7.5` gravado é lido como `"7.50"` e que `"99999999999999999.99"` volta sem perder um dígito (um `number` perderia). A gravação usa `amountColumn(money)` (o texto com 2 casas de `toJSON()`) e a leitura usa `moneyFromColumns(amount, currency)`, que passa por `Money.from`: um valor armazenado que não seja um dinheiro válido lança `InvalidMoneyError` em vez de entrar no domínio.
- **Por que `numeric(19,2)`.** É decimal exato, e a escala de 2 casas vem do tipo da coluna. O 19 é a soma de 17 dígitos inteiros e 2 decimais, o mesmo intervalo que o `Money` aceita (até `99999999999999999.99`). Assim todo `Money` válido cabe na coluna, e um resultado fora do intervalo já falha no `Money` antes de chegar ao banco. Um cuidado: o PostgreSQL arredonda em silêncio um valor com mais casas que a coluna. A barreira contra isso é o `Money`, que recusa 3 casas na entrada; o schema não tem `CHECK` de escala.
- **Alternativa descartada: inteiro em centavos (`bigint`).** Também é exato, mas a escala ficaria implícita no código, e qualquer consulta ou relatório feito direto no banco teria de lembrar de dividir por 100. Com `numeric(19,2)` o valor lido no banco é o valor do domínio.
- **Uma moeda por linha onde as moedas são sempre iguais.** O saldo da carteira usa a coluna `currency` da própria carteira. Os três valores do lançamento (`amount`, `balance_before`, `balance_after`) dividem uma única coluna `currency`, porque o domínio já exige a mesma moeda nos três. Duas colunas de moeda permitiriam gravar uma linha incoerente. Se um objeto chegar ao mapper com moedas misturadas, `walletToRow` e `ledgerEntryToRow` lançam `Error`: gravar assim perderia uma moeda em silêncio.
- **O saldo observado tem moeda própria.** Uma transação rejeitada por `CURRENCY_MISMATCH` observa o saldo da carteira, que está em outra moeda que a da transação. Por isso `wager_transactions` guarda `observed_balance_amount` e `observed_balance_currency` como um par: um `CHECK` exige que os dois existam ou que os dois sejam nulos, e que uma transação `PROCESSED` tenha saldo observado na moeda dela.

#### Estratégia transacional

- **Uma porta e uma implementação.** Os casos de uso dependem da porta `TransactionRunner` (`src/shared/transaction-runner.ts`), que tem um único método, `run(work)`: confirma a transação quando `work` termina e a desfaz quando `work` lança, e o erro sai intacto, com a mesma classe. O `MikroOrmTransactionRunner` implementa a porta com `em.fork().transactional(...)`. O domínio e os casos de uso não importam MikroORM.
- **`AsyncLocalStorage`.** O `EntityManager` da transação fica guardado em um `AsyncLocalStorage` (o mesmo mecanismo que já carrega o `correlationId` nos logs). Os repositórios o encontram sem receber a transação por parâmetro. A alternativa, passar o objeto da transação por todo método, poluiria as portas dos repositórios com um tipo do ORM. O contexto guardado traz uma marca de atividade, que o executor desliga quando o trabalho de `run` termina. Trabalho disparado sem `await` que ainda esteja rodando depois disso enxerga "nenhuma transação": uma escrita lança `TransactionRequiredError`, uma leitura usa um `EntityManager` descartável e um `run` novo abre uma transação nova. Sem a marca, esse trabalho esquecido herdaria o contexto e faria todo `run` seguinte lançar `NestedTransactionError`.
- **`READ COMMITTED`, explícito.** O executor abre a transação com `IsolationLevel.READ_COMMITTED`. O motivo é a trava por carteira (ver "Concorrência"): quem espera a trava, ao ser liberado, relê a linha já confirmada por quem estava na frente e segue com o saldo certo. Em `REPEATABLE READ` essa mesma espera terminaria em erro de serialização e exigiria retry. Escrever o nível no código, em vez de confiar no padrão do servidor, impede que uma mudança de configuração do banco mude o comportamento; um teste confere com `SHOW transaction_isolation`.
- **Sem transação aninhada.** Chamar `run` dentro de `run` lança `NestedTransactionError`. A transação de fora só é desfeita se esse erro se propagar até o fim do trabalho dela; quem o captura segue normalmente na transação de fora. Também não usamos savepoints (pontos de salvamento dentro de uma transação). A unidade atômica da seção 6.5 é uma transação SQL, e aninhar sugeriria que parte dela pode ser desfeita sozinha. Decisão nossa.
- **Escrita e trava exigem transação.** Toda escrita e toda leitura com trava pedem o `EntityManager` por `transactionalEntityManager()`, que lança `TransactionRequiredError` fora de `run`. Falhar alto é o ponto: fora de uma transação a escrita seria confirmada sozinha e a trava de `SELECT ... FOR UPDATE` seria solta na mesma hora, o que quebraria a atomicidade e a exclusão mútua sem nenhum aviso. Leituras simples usam `entityManager()`, que dentro de `run` devolve o da transação e fora dela devolve um `EntityManager` descartável, para uma única consulta em auto-commit.
- **Statements explícitos, sem `persist` e `flush`.** Os repositórios escrevem com `em.insert`, `em.insertMany`, `em.nativeUpdate` (um `UPDATE` com guarda no `WHERE`, que informa quantas linhas afetou) e, na inbox, um `INSERT ... ON CONFLICT DO NOTHING` montado pelo query builder. Não usamos o modo normal do MikroORM, em que se alteram objetos e o `flush` do Unit of Work decide o que gravar. Há dois motivos. Primeiro, o `flush` decide a ordem dos statements (inserts antes de updates) e aqui a ordem é regra: a trigger do ledger só aceita um lançamento se a carteira já foi atualizada. Segundo, uma violação de constraint só apareceria no `flush`, longe do código que a causou; com o statement explícito o erro sai na linha exata e o repositório pode traduzi-lo em um erro tipado. `em.transactional()` ainda chama `flush()` no fim, mas como nenhum repositório faz `persist`, não há nada a gravar.
- **Leituras que ignoram o Identity Map.** O Identity Map é o cache que o `EntityManager` mantém dos objetos já carregados: uma segunda leitura da mesma linha devolve o mesmo objeto, sem consultar o banco. Como as escritas dos repositórios passam por fora do Unit of Work, esse cache não saberia delas e devolveria um registro velho. Por isso toda leitura dos repositórios usa `disableIdentityMap: true`. Os testes conferem que ler depois de escrever, na mesma transação, devolve o estado novo.
- **O custo, dito com franqueza.** Abrimos mão da detecção automática de mudanças e do cache do Identity Map, que são justamente o que muita gente procura num ORM. Em um caminho de dinheiro não queremos nenhum dos dois: um cache pode devolver saldo velho e uma gravação automática esconde a ordem e o momento do `UPDATE`. O preço é escrever os statements à mão e tratar o número de linhas afetadas.
- **Ordem obrigatória dos statements.** As triggers, as chaves estrangeiras e as travas fixam a ordem:
  1. Abrir carteira: inserir a `wallets`; se o saldo inicial é maior que zero, inserir a transação `OPENING` (já `PROCESSED`) e só então o lançamento de abertura, que exige a transação e a carteira já gravadas.
  2. Aplicar uma transação: travar a carteira (`lockById`) antes de qualquer insert que a referencie; fazer as leituras; gravar a transação já no estado decidido (`insert`, ou `update` se ela estava `PENDING_REFERENCE`); depois, se houve movimentação, `applyMovement`, que atualiza a carteira e em seguida insere o lançamento (a trigger do ledger só o aceita com a carteira já atualizada e com a transação já `PROCESSED`).
  3. Quando a entrada vem da fila, a inbox vem primeiro e a carteira depois. A ordem completa é: `inbox.insertIfAbsent` → `wallets.lockById` → leituras → `transactions.insert` ou `update` → `wallets.applyMovement` → `outbox.insertAll` → `inbox.markProcessed`.

  O motivo das duas regras de ordem (a carteira antes de qualquer insert que a referencie, a inbox antes da carteira) é evitar deadlock, e está em "Trava pessimista por carteira". A outbox não tem chave estrangeira nem trigger que a prendam a um ponto exato, e entra depois das gravações da carteira. Os casos de uso ainda não existem: a regra vale para eles, e os testes entre repositórios (ver "Testes de persistência") seguem a ordem: o de atomicidade com a inbox primeiro, o de concorrência (que não passa pela fila) travando a carteira primeiro.
- **Erros do banco saem como `PersistenceError`.** Todo erro do driver que sai de `run`, inclusive o do `COMMIT` (onde chegam as triggers adiadas), é convertido por `toPersistenceError` em um `PersistenceError` (`src/shared/errors.ts`), que carrega só o código SQLSTATE, o nome da constraint e a tabela. O motivo é a seção 12, que proíbe dado sensível em log: o erro do PostgreSQL traz em `detail` a chave duplicada ou a linha inteira que violou um `CHECK`, com id do jogador e saldo, e o MikroORM repete isso na mensagem. A conversão descarta mensagem, detalhe e erro original. Os erros tipados dos repositórios (`WalletAlreadyExistsError`, `DuplicateTransactionError`) levam um `PersistenceError` como `cause`, nunca o erro cru. Qualquer erro que não seja do driver (de domínio, tipado, de programação) sai como está. Leituras feitas fora de `run` propagam o erro do driver como está: depois das guardas de texto (ver "Repositórios e seus erros") elas só falham por infraestrutura, e embrulhar cada leitura não compensava. Quem logar um erro de driver capturado fora de `run` deve passá-lo antes por `toPersistenceError`.
- **Depois de uma violação de unicidade.** No PostgreSQL, um erro dentro de uma transação a invalida: todo comando seguinte é recusado até o `ROLLBACK`. Por isso o repositório só traduz o erro (`DuplicateTransactionError`, `WalletAlreadyExistsError`) e quem chama deixa a transação desfazer e decide fora dela o que fazer (reler, tratar como replay ou conflito). Nunca se continua na mesma transação depois de um erro do banco.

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

Cada migration roda dentro de uma transação. O `down()` é obrigatório: a classe base do MikroORM traz um `down()` vazio, e esquecê-lo passaria sem erro. Um teste de unidade confere o nome de cada arquivo e a presença do `down()`. As quatro migrations do projeto estão descritas em "Persistência".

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

A seção 13 exige PostgreSQL e emulador de SQS reais, e trocar os dois por mocks é falha eliminatória na seção 14. Os testes de integração rodam contra os containers do Compose. Os testes de unidade ficam ao lado do código e não precisam de infraestrutura. Os de persistência estão descritos em "Testes de persistência".

## Modelo de domínio

### Camadas e fronteiras

| Pasta                      | O que contém                                                                                                                         |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `src/shared`               | `Money`, erros de domínio, backoff, JSON canônico, envelope `IntegrationEvent`, portas `Clock`, `IdGenerator` e `TransactionRunner`. |
| `src/wallet/domain`        | `Wallet`, `WalletLedgerEntry`, `LedgerDirection` e o evento `WalletBalanceChanged`.                                                  |
| `src/wagering/domain`      | `WagerTransaction`, tipos e estados, política de referência, códigos de falha e os três eventos de transação.                        |
| `src/wagering/application` | Cálculo do hash do payload (`computePayloadHash`). Fica fora do domínio porque usa `node:crypto`.                                    |
| `src/messaging/domain`     | `InboxMessage`, `OutboxMessage` e as portas `InboxRepository` e `OutboxRepository`.                                                  |

As portas de persistência ficam nas pastas `domain` de cada área: `WalletRepository` e `LedgerReader` em `wallet/domain`, `WagerTransactionRepository` em `wagering/domain`, os dois repositórios de mensagens em `messaging/domain` e `TransactionRunner` em `shared`. As implementações com MikroORM (registros, mappers e repositórios) ficam em `src/<área>/infrastructure/persistence`, e `src/database` guarda o que é comum a elas: a configuração do ORM, o executor de transações, os erros de persistência e a conversão de `Money` para colunas, a verificação de `uuid` e a de texto que o PostgreSQL guarda sem alterar.

A direção das dependências é fixa:

- `shared` não importa nenhuma outra pasta do projeto;
- `wallet/domain` importa só `shared`;
- `wagering/domain` importa `shared` e um único arquivo de fora, `wallet/domain/ledger-direction.ts`, porque a direção do lançamento de um `ROLLBACK` depende do enum `LedgerDirection`. Importar só o enum evita acoplar a transação à `Wallet`;
- `messaging/domain` importa só `shared`;
- a pasta `infrastructure/persistence` de cada área (`wallet`, `wagering`, `messaging`) importa só a si mesma, o `domain` da própria área, `shared` e `src/database`. Dos pacotes externos, só `@mikro-orm/*` e `@nestjs/common`;
- `src/database` importa só a si mesma, `shared`, `config` e `observability/logging`, e, dos arquivos de persistência, apenas os cinco registros que o `mikro-orm.config.ts` registra. Dos pacotes externos, `@mikro-orm/*`, `@nestjs/*` e `node:*`;
- nenhum arquivo de `src` fora de `infrastructure/persistence` e do `mikro-orm.config.ts` importa um `*.record.ts`. O domínio e o futuro código de aplicação nunca veem as classes do ORM.

As quatro primeiras pastas (`shared` e as três de domínio) não importam framework. O único pacote externo permitido nelas é o `decimal.js`; `node:*`, NestJS, MikroORM, zod e pino são recusados. Quem faz essa conferência é o `src/architecture.spec.ts`: ele lê o código-fonte de cada pasta, extrai todo `import`, `export ... from`, `import()` e `require()` (expressões regulares somadas ao scanner de imports do próprio Bun, que cobre formas que elas não enxergam) e falha se algum aponta para fora do permitido. O teste também exige que as oito pastas (as quatro acima, as três de persistência e `src/database`) existam, tenham arquivos e contenham um arquivo âncora, para que uma pasta movida ou esvaziada não passe em silêncio. A regra dos `*.record.ts` é conferida em todos os arquivos de `src`, inclusive os de pastas que ainda não existem. Assim a regra não depende de revisão manual. O teste não olha `wagering/application`, que usa `node:crypto` por desenho.

O domínio também não lê o relógio nem gera identificadores. Datas e ids entram por parâmetro (`at`, `createdAt`, `id`, `entryId`). As portas `Clock` (`now()`) e `IdGenerator` (`next()`) existem em `shared` para quem orquestra; ainda não há implementação delas. A consequência prática é que os testes não dependem de hora real nem de sorteio, e tudo o que muda junto numa operação pode usar o mesmo instante.

Os erros de domínio herdam de `DomainError` e têm um `code` estável. As mensagens nunca repetem o valor recebido, porque a seção 12 proíbe payload financeiro em log.

Seguindo a seção 6.0, todas as classes têm construtor privado (ou protegido, nos eventos) e são criadas por factories estáticas: `Money.from` e `Money.zero`, `Wallet.open`, `WalletLedgerEntry.create`, `WagerTransaction.create` e `createOpening`, `InboxMessage.receive`, `OutboxMessage.enqueue`, `XxxEvent.from`. A factory `rehydrate`, usada para reconstruir um objeto lido do banco, não revalida nada: confia no estado, que já foi validado quando foi gravado. Revalidar na leitura faria uma regra nova tornar ilegível um registro antigo.

Todas as factories recusam texto em branco (vazio ou só espaços) com a mesma função, `isBlank` em `src/shared/blank.ts`, e nenhuma delas guarda um `Date` de quem chamou: como o `Date` é mutável no JavaScript, cada objeto de domínio guarda uma cópia de toda data que recebe (inclusive em `rehydrate`) e devolve uma cópia a cada leitura.

### Money

`Money` recebe e devolve `amount` como string. O formato aceito é `^(0|[1-9]\d{0,16})\.\d{2}$`:

- parte inteira de 1 a 17 dígitos, sem zeros à esquerda (`"0025.50"` e `"007.00"` são recusados);
- parte decimal obrigatória, com exatamente 2 dígitos: `"25.00"` e `"0.00"` são aceitos; `"25"`, `"25.5"`, `"25.500"`, `"25."` e `".50"` são recusados;
- recusados também: sinal (`+` ou `-`), espaço, string vazia, notação científica, `NaN`, `Infinity` e valor que não seja string.

A entrada exige exatamente 2 casas decimais, e a saída (`toJSON`, `toString`) também tem sempre 2. A seção 6.1 diz que o `amount` é "recebido e serializado como string decimal, sempre com escala fixa de 2 casas": a escala fixa vale para o que entra, não só para o que sai. A alternativa, aceitar `"25"` e normalizar para `"25.00"`, foi descartada porque o contrato fixa a escala também na entrada.

Os 17 dígitos inteiros existem para o valor caber em `numeric(19,2)` (17 inteiros mais 2 decimais), que é o tipo das colunas de dinheiro (ver "Mapeamento do `Money`"). A escala fixa e a proibição de zeros à esquerda dão um único texto para cada valor, e a proibição faz o limite de 17 contar dígitos de verdade: sem ela, `"000000000000000001.00"` seria recusado por tamanho embora valha 1.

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

**O que o objeto não garante.** Da seção 6.2, ficam fora do alcance de um objeto em memória e dependem do banco e da estratégia de lock. Cada item abaixo diz onde a garantia está:

- no máximo uma wallet por `playerId` e `currency`: o objeto não enxerga as outras wallets. Quem garante é a `UNIQUE` `wallets_player_currency_key` (ver "Persistência");
- ausência de lost update: duas instâncias da aplicação podem ler o mesmo saldo e as duas debitar, e cada objeto, sozinho, está correto. A estratégia que a seção 8 manda escolher e justificar é a trava pessimista por carteira, com duas guardas a mais (ver "Concorrência");
- saldo e lançamento gravados na mesma transação SQL: o objeto entrega os dois, mas é a persistência que precisa gravá-los juntos. `applyMovement` atualiza a carteira e insere o lançamento no mesmo `run`, e uma trigger adiada recusa no commit um saldo que mudou sem lançamento. Outra recusa uma transação `PROCESSED` que move saldo sem o lançamento dela, e a trigger que confere cada lançamento exige que ele parta do saldo em que o anterior terminou, de modo que a soma dos lançamentos é sempre o saldo (ver "Persistência");
- lançamento que nunca é alterado ou apagado (restrição 5 da seção 5) e no máximo um lançamento por transação por wallet: em memória o lançamento é congelado, e no banco uma trigger recusa `UPDATE`, `DELETE` e `TRUNCATE` e uma `UNIQUE` impede o segundo lançamento da mesma transação.

A não-negatividade do saldo é garantida pelo objeto, e a restrição 9 da seção 5 exige que o schema a repita: é o `CHECK` `wallets_balance_non_negative`.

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

`evaluateReference(tx, reference, alreadyReversed)` é uma função pura. Quem chama busca a referência por `(providerId, referenceExternalTransactionId)` e, para toda transação que declara referência, calcula `alreadyReversed` (existe uma transação `PROCESSED` do tipo `REFUND` ou `ROLLBACK` apontando para a mesma referência). A função devolve uma de três decisões:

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
8. `alreadyReversed` verdadeiro, para qualquer transação com referência (`WIN`, `LOSS`, `REFUND` ou `ROLLBACK`): `REJECT` com `REFERENCE_ALREADY_REVERSED`.
9. Caso contrário: `ACCEPT`.

A ordem vai do que nunca muda para o que depende de estado. Os passos 3 a 6 comparam fatos fixos das duas transações; só depois olhamos em que estado a referência está. Com isso, um pedido que nunca poderá ser aplicado (um valor errado, uma rodada diferente) é rejeitado na hora, mesmo que a referência ainda esteja pendente, e `WAIT` só aparece quando nada fixo já condenou o pedido.

**Reversão única.** A regra 4 da seção 7 diz que uma referência "não pode ser revertida duas vezes pelo mesmo tipo de operação". Lida ao pé da letra, ela permitiria um `REFUND` e um `ROLLBACK` sobre a mesma `BET`, e a aposta seria creditada duas vezes, embora a tabela da seção 7 diga que cada um dos dois reverte "uma única vez". Adotamos a leitura mais restrita: uma transação aceita no máximo uma reversão `PROCESSED`, seja `REFUND` ou `ROLLBACK`. A leitura literal deixaria passar o crédito em dobro; a restrita só rejeita o que o enunciado deixa ambíguo. Garantir que duas reversões concorrentes da mesma referência não passem juntas é trabalho do banco e do lock, e não da função: o índice parcial `wager_transactions_single_reversal_key` e a trava da carteira (ver "Persistência" e "Concorrência").

**Liquidação de uma `BET` revertida.** O enunciado não diz se uma `BET` estornada ainda pode ser liquidada. A decisão é nossa: um `WIN` ou `LOSS` que referencia uma `BET` com `REFUND` ou `ROLLBACK` `PROCESSED` é rejeitado com `REFERENCE_ALREADY_REVERSED`. Uma `BET` revertida deixa de existir para a liquidação: aceitar um `WIN` depois de um `REFUND` creditaria o jogador por uma aposta que já foi devolvida. O passo 8 vale, por isso, para toda transação com referência, e não só para as reversões.

**Limitações da política, ditas com franqueza:**

- `gameId` não é comparado entre a transação e a referência, porque a regra 2 da seção 7 lista provider, player, wallet, moeda e rodada, e não o jogo.
- O valor de `WIN` e `LOSS` não é comparado com o da aposta: um prêmio não precisa ser igual à aposta.
- A regra da `BET` revertida só cobre uma ordem. Um `REFUND` que chega depois de uma `WIN` sobre a mesma `BET` continua aceito, e quantas liquidações uma `BET` admite não é limitado. O enunciado não define a liquidação de uma aposta, e não inventamos essa regra.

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
| `REFERENCE_ALREADY_REVERSED`  | A referência já tem um `REFUND` ou `ROLLBACK` processado, então não pode ser revertida de novo nem liquidada (um `WIN` ou `LOSS` sobre uma `BET` revertida). | Desistir: a referência (no caso de `WIN` ou `LOSS`, a aposta) já foi revertida.  |
| `CURRENCY_MISMATCH`           | A moeda difere da moeda da referência (e, na camada de processamento, da wallet).                                                                            | Corrigir a moeda e enviar uma transação nova.                                    |
| `PLAYER_MISMATCH`             | O `playerId` não é o dono da wallet.                                                                                                                         | Corrigir o jogador ou a wallet e enviar uma transação nova.                      |
| `INFRASTRUCTURE_FAILURE`      | Erro permanente de infraestrutura, não regra de negócio. Nada foi aplicado; o registro fica para auditoria.                                                  | Contatar o operador e enviar uma transação nova quando o problema for resolvido. |

**`INSUFFICIENT_FUNDS` e `REVERSAL_INSUFFICIENT_FUNDS` são códigos distintos porque a regra 9 exige.** São situações operacionalmente diferentes. Uma aposta sem saldo é o jogo funcionando: o jogador não tem dinheiro e o provedor encerra a jogada. Um estorno que não cabe no saldo significa que o provedor e a plataforma discordam sobre o que aconteceu, e isso pede investigação, não nova tentativa.

Hoje, `evaluateReference` produz `REFERENCE_MISMATCH`, `CURRENCY_MISMATCH`, `REFERENCE_KIND_NOT_ALLOWED`, `REFERENCE_AMOUNT_MISMATCH`, `REFERENCE_NOT_PROCESSED` e `REFERENCE_ALREADY_REVERSED`, e `insufficientFundsFailureCode()` escolhe entre os dois de saldo. `REFERENCE_NOT_FOUND`, `PLAYER_MISMATCH` e `INFRASTRUCTURE_FAILURE` existem no enum, mas nenhum código os emite ainda: dependem da camada de processamento, que não existe.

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

Os eventos estão modelados e testados, mas nada os cria nem publica ainda: não há processamento de transação nem worker de outbox. A tabela `outbox_messages` e o repositório que a lê e grava já existem (ver "Persistência").

### Inbox e outbox

`InboxMessage` guarda `messageId`, `consumerName`, `payloadHash`, `receivedAt` e `processedAt`. `receive` recusa texto em branco nos três primeiros e `markProcessed` lança `InvalidMessageStateError` se a mensagem já foi processada. Ele só modela o registro: a deduplicação de verdade é a chave primária composta `(consumer_name, message_id)` de `inbox_messages` (ver "Persistência" e "Concorrência").

`OutboxMessage` guarda o evento já serializado. `enqueue(event)` recebe um único argumento, como no enunciado, e copia `eventId`, `aggregateId`, `eventType` e `occurredAt`. O `payload` é um instantâneo JSON independente de `event.toJSON()` (serializado e lido de volta), então uma mudança posterior no evento ou nos seus dados não altera o que será publicado. O **`id` da outbox é o `eventId`**: uma linha por evento, e o mesmo id serve ao consumidor como chave de deduplicação. A seção 11 manda a duplicata ser segura: se o processo cai depois de publicar e antes de `markPublished`, o evento sai de novo, com o mesmo id, e o consumidor o reconhece.

- `isPending()` é verdadeiro até haver `publishedAt`. `isDue(now)` exige pendente e (`nextAttemptAt` ausente ou menor ou igual a `now`), então uma mensagem nova já está pronta.
- `markPublished(at)` grava `publishedAt` e limpa `nextAttemptAt`. `scheduleRetry(now)` soma 1 a `attempts` e agenda `nextAttemptAt = now + backoff(attempts)`. As duas lançam `InvalidMessageStateError` numa mensagem já publicada.

**Backoff.** A função única `exponentialBackoffMs(attempt)` devolve `min(1000 ms × 2^(attempt − 1), 300000 ms)`, para `attempt` inteiro maior ou igual a 1 (outro valor lança `RangeError`). A outbox e a espera por referência usam a mesma função. Os atrasos são:

| Tentativa | 1   | 2   | 3   | 4   | 5    | 6    | 7    | 8     | 9     | 10 em diante |
| --------- | --- | --- | --- | --- | ---- | ---- | ---- | ----- | ----- | ------------ |
| Atraso    | 1 s | 2 s | 4 s | 8 s | 16 s | 32 s | 64 s | 128 s | 256 s | 300 s (teto) |

O teto é de 5 minutos. **Não há jitter** (variação aleatória): a curva é determinística, de modo que os testes conferem os valores exatos e que o domínio continua sem fonte de aleatoriedade, assim como não tem relógio nem gerador de id. A alternativa, somar um sorteio ao atraso, evita que várias mensagens que falharam juntas tentem de novo ao mesmo tempo, mas exigiria uma nova porta para o sorteio dentro do domínio. O custo dessa escolha está em "Limitações conhecidas".

## Persistência

A restrição 9 da seção 5 exige que unicidade, imutabilidade e não-negatividade estejam no schema, e diz que o desenho do schema, das constraints e dos índices é parte do que se avalia. Esta seção descreve o que existe, o que cada peça garante e por quê. O SQL está em `migrations/`.

### Tabelas

| Tabela                  | Para que serve                                                                                                                             | Chave primária                |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------- |
| `wallets`               | O saldo atual e a `version` de uma carteira, uma por jogador e moeda.                                                                      | `id` (`uuid`)                 |
| `wager_transactions`    | Toda transação recebida e o seu resultado, inclusive as rejeitadas e as que falharam, que ficam para auditoria. Guarda também a `OPENING`. | `id` (`uuid`)                 |
| `wallet_ledger_entries` | O ledger: um lançamento por movimentação de saldo. Só recebe `INSERT`.                                                                     | `id` (`uuid`)                 |
| `inbox_messages`        | As mensagens já recebidas de cada consumidor, para deduplicar entregas repetidas.                                                          | `(consumer_name, message_id)` |
| `outbox_messages`       | Os eventos de integração que esperam publicação.                                                                                           | `id` (`uuid`, é o `eventId`)  |

Existe ainda a tabela `schema_migrations`, que o executor de migrations usa para saber o que já foi aplicado.

Colunas que merecem comentário:

- `wallets.version`: começa em 1 e sobe de 1 em 1 a cada mudança de saldo (seção 6.2). É a base da guarda de concorrência (ver "Concorrência").
- `wager_transactions.idempotency_key` e `payload_hash`: a chave é única e é o que se busca num pedido repetido; o hash (64 caracteres hexadecimais minúsculos, conferido por `CHECK`) é o que se compara depois de achá-la.
- `wager_transactions.observed_balance_amount` e `observed_balance_currency`: o saldo observado, com moeda própria (ver "Mapeamento do `Money`").
- `wager_transactions.failure_code`: não tem lista fechada de valores. Um `CHECK` de formato exige letras maiúsculas e `_`, e outro liga o código ao `status`: o código existe exatamente quando o status é `REJECTED` ou `FAILED`, e `INFRASTRUCTURE_FAILURE` é o código de `FAILED` e só dele. A taxonomia de códigos de rejeição é nossa (seção 7.2) e pode crescer sem uma migration. Já `kind` e `status` são fechados pelo enunciado, então têm lista.
- `wager_transactions.attempts` e `next_attempt_at`: o controle da espera por referência (seção 7.1). `next_attempt_at` existe exatamente quando o status é `PENDING_REFERENCE`.
- `wager_transactions.reference_transaction_id`: o id interno da referência, preenchido só quando a transação termina `PROCESSED` com referência. Não há chave estrangeira de `player_id`, nem `CHECK` de que a moeda da transação seja a da carteira: uma transação rejeitada por `PLAYER_MISMATCH` ou `CURRENCY_MISMATCH` é gravada para auditoria com os valores que chegaram.
- `wallet_ledger_entries.wallet_version`: a versão da carteira logo depois do lançamento (ver "Wallet e ledger"). É o que ordena o ledger e serve de cursor.
- `outbox_messages.payload`: `jsonb`, com `CHECK` de que é um objeto. Não há coluna de sequência: a ordem de leitura é `occurred_at, id`. A seção 11 não pede ordem global, os consumidores já precisam tolerar mensagens fora de ordem e o `WalletBalanceChanged` leva `walletVersion`.
- `outbox_messages.aggregate_id` é `uuid`, enquanto o `IntegrationEvent` do domínio aceita qualquer texto. Os eventos reais usam ids `uuid`; ver "Limitações conhecidas".

### Convenções de tipo

- **`uuid` para os ids que geramos, texto limitado para os que vêm de fora.** Carteira, transação, lançamento e evento da outbox são `uuid`. `provider_id`, `external_transaction_id`, `round_id`, `game_id` e `player_id` são `varchar(100)`; `idempotency_key` e `message_id` são `varchar(255)`. O enunciado tipa todos como texto e só os exemplos de `playerId` são UUID, então não podemos exigir `uuid` deles. O limite de 255 acomoda o padrão `"{providerId}:{externalTransactionId}"` (100 + 1 + 100). Uma consequência: um `walletId` que não seja um UUID válido é tratado como "não encontrado" pelos repositórios, que conferem o formato antes de consultar. Sem essa checagem o PostgreSQL responderia com um erro de sintaxe de `uuid` (código 22P02). Decisão nossa. A conferência (`isUuid`) aceita só a forma canônica em minúsculas, porque o PostgreSQL devolve `uuid` em minúsculas: um id em maiúsculas mudaria na ida e volta, e as comparações do domínio e o hash do payload deixariam de bater.
- **Texto que o PostgreSQL não guarda igual.** Um texto com o caractere NUL (`\u0000`) não cabe em coluna `text`: como o SQL é montado no cliente, o NUL viaja dentro do texto da consulta e o servidor recusa a mensagem inteira com o código 08P01, de uma classe que parece falha de conexão. Um surrogate isolado (metade de um par UTF-16) vira U+FFFD ao ser convertido para UTF-8, de modo que duas chaves diferentes passariam a colidir. A regra única é `isStorableText` (`src/database/storable-text.ts`). Nas buscas, um texto assim devolve "não encontrado" sem consultar, porque nenhuma linha pode ter aquela chave. Nos mappers de gravação (`*ToRow`), lança `Error`, porque gravar perderia informação. A mensagem do erro cita a coluna, nunca o valor. No payload da outbox (`jsonb`), o NUL é recusado pelo próprio banco, com o código 22P05.
- **Valor monetário nunca `NaN`.** No PostgreSQL, `numeric` aceita `NaN` e `NaN >= 0` é verdadeiro, então um `CHECK` de não-negatividade sozinho deixaria passar. Todo `CHECK` de valor monetário exclui `NaN` de forma explícita (`wallets.balance`, o valor e o saldo observado da transação, o valor e os dois saldos do lançamento).
- **Enums como texto com `CHECK`, não o tipo `ENUM` do PostgreSQL.** Um `CHECK` com lista (`kind`, `status`, `direction`) é trocado por uma migration reversível comum. Um valor de `ENUM` do PostgreSQL não pode ser removido depois de criado, o que tornaria `down()` incompleto.
- **`timestamptz(3)`.** Datas com fuso e três casas de fração. O `Date` do JavaScript tem precisão de milissegundos, então o que entra é exatamente o que sai.
- **Nenhuma coluna com `DEFAULT`.** Todo valor vem do domínio. Um `DEFAULT` esconderia um campo esquecido no mapper, que gravaria um valor plausível em vez de falhar. Um teste confere que nenhuma coluna tem `DEFAULT`.
- **Texto obrigatório nunca em branco.** `CHECK (coluna ~ '[^[:space:]]')`, isto é, exige ao menos um caractere que não seja espaço. Usamos a classe POSIX `[:space:]` e não `\S` porque uma barra invertida dentro de um template string do JavaScript some em silêncio e o `CHECK` passaria a aceitar tudo. Pelo mesmo motivo as migrations não contêm barra invertida nem `?` (um teste confere).
- **Sem `CHECK` de ordem entre datas.** Nada exige, por exemplo, `processed_at >= created_at`. Instâncias diferentes da aplicação têm relógios diferentes, e uma regra assim recusaria dados legítimos por uma diferença de relógio. A ordem de verdade dos fatos de uma carteira é `wallet_version`, não o relógio.
- **`version` e `wallet_version` são `integer`**, o que dá cerca de 2,1 bilhões de movimentações por carteira. Um estouro vira erro do banco, não corrupção silenciosa.

### Como cada garantia está no schema

A coluna "Seção" diz de onde vem o requisito. Quando não vem do enunciado, é decisão nossa e a linha diz isso. Nas linhas de imutabilidade e de coerência, o nome é o da constraint que a trigger informa ao recusar (ver "As seis funções e as nove triggers").

| Garantia                                                                            | Mecanismo                                                                                                                                                                           | Seção                                                                       |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| **Unicidade**                                                                       |                                                                                                                                                                                     |                                                                             |
| Uma carteira por jogador e moeda                                                    | `UNIQUE` `wallets_player_currency_key (player_id, currency)`                                                                                                                        | 6.2                                                                         |
| Uma idempotency key identifica uma transação                                        | `UNIQUE` `wager_transactions_idempotency_key_key`                                                                                                                                   | 9, restrição 2 da 5                                                         |
| O par `(provider_id, external_transaction_id)` identifica uma transação             | `UNIQUE` `wager_transactions_provider_external_key`                                                                                                                                 | 7 (regra 2 resolve a referência por esse par); decisão nossa que seja único |
| No máximo uma reversão `PROCESSED` por transação referenciada                       | índice único parcial `wager_transactions_single_reversal_key`                                                                                                                       | 7 (regra 4; leitura restrita descrita em "Política de referência")          |
| Uma abertura por carteira                                                           | índice único parcial `wager_transactions_opening_wallet_key`                                                                                                                        | 6.3 e 9                                                                     |
| Um lançamento por versão da carteira                                                | `UNIQUE` `wallet_ledger_entries_wallet_version_key (wallet_id, wallet_version)`                                                                                                     | decisão nossa (ver "Wallet e ledger")                                       |
| No máximo um lançamento por transação por carteira                                  | `UNIQUE` `wallet_ledger_entries_transaction_wallet_key (transaction_id, wallet_id)`                                                                                                 | 6.4                                                                         |
| Uma mensagem por consumidor                                                         | chave primária `inbox_messages_pkey (consumer_name, message_id)`                                                                                                                    | 10                                                                          |
| **Não-negatividade**                                                                |                                                                                                                                                                                     |                                                                             |
| Saldo da carteira nunca negativo                                                    | `CHECK` `wallets_balance_non_negative`                                                                                                                                              | 6.2                                                                         |
| Valor de transação e de lançamento maior que zero                                   | `CHECK` `wager_transactions_amount_positive` e `wallet_ledger_entries_amount_positive`                                                                                              | decisão nossa: o domínio já recusa valor zero ou negativo nos dois          |
| Saldos do lançamento nunca negativos                                                | `CHECK` `wallet_ledger_entries_balances_non_negative`                                                                                                                               | 6.2                                                                         |
| Saldo observado nunca negativo                                                      | `CHECK` `wager_transactions_observed_balance_non_negative`                                                                                                                          | 6.2                                                                         |
| A aritmética do lançamento fecha                                                    | `CHECK` `wallet_ledger_entries_arithmetic` (`balance_after` = `balance_before` mais ou menos o valor, conforme a direção)                                                           | 6.4                                                                         |
| **Imutabilidade**                                                                   |                                                                                                                                                                                     |                                                                             |
| Lançamento nunca é alterado, apagado nem truncado                                   | trigger `wallet_ledger_entries_append_only` (`UPDATE`, `DELETE` e `TRUNCATE`)                                                                                                       | 6.4, restrição 5 da 5                                                       |
| Transação terminal não muda                                                         | trigger `wager_transactions_guard`, constraint `wager_transactions_terminal_immutable`                                                                                              | 6.3                                                                         |
| Colunas de identidade nunca mudam (transação e carteira)                            | `wager_transactions_identity_immutable` e `wallets_identity_immutable`                                                                                                              | decisão nossa                                                               |
| Transação nunca volta a `PENDING`                                                   | `wager_transactions_valid_transition`                                                                                                                                               | 6.3                                                                         |
| Nada é apagado                                                                      | os ramos `wallets_no_delete` e `wager_transactions_no_delete` das triggers de guarda, e chaves estrangeiras com `ON DELETE RESTRICT`                                                | restrição 5 da 5 (para o ledger); decisão nossa (para as demais)            |
| A versão da carteira nasce em 1 e sobe 1 exatamente quando o saldo muda             | `wallets_version_starts_at_one` e `wallets_version_follows_balance`                                                                                                                 | 6.2                                                                         |
| **Coerência entre saldo e ledger**                                                  |                                                                                                                                                                                     |                                                                             |
| Todo lançamento bate com a carteira e com uma transação `PROCESSED`                 | trigger `wallet_ledger_entries_match_sources` (`wallet_ledger_entries_matches_wallet`, `wallet_ledger_entries_matches_transaction`, `wallet_ledger_entries_direction_matches_kind`) | 6.2, 6.4, 7                                                                 |
| Cada lançamento continua o anterior da mesma carteira, e só a abertura é a versão 1 | a mesma trigger `match_sources` (`wallet_ledger_entries_continues_previous_entry` e `wallet_ledger_entries_opening_is_first_entry`)                                                 | decisão nossa (ver "As seis funções e as nove triggers")                    |
| Todo saldo que muda tem lançamento                                                  | trigger adiada para o commit `wallets_balance_has_ledger_entry`                                                                                                                     | 6.2                                                                         |
| Transação `PROCESSED` que move saldo tem lançamento                                 | trigger adiada para o commit `wager_transactions_processed_has_ledger_entry`                                                                                                        | 11, decisão nossa                                                           |
| `LOSS` e transação `REJECTED` não geram lançamento                                  | a mesma trigger `match_sources` (recusa lançamento de transação que não é `PROCESSED` e de `LOSS`)                                                                                  | 6.4                                                                         |

Além dessas, cada tabela tem `CHECK`s de coerência entre campos, que impedem uma linha que o domínio nunca produziria: moeda com três letras maiúsculas, `status` coerente com `processed_at`, `failure_code`, `next_attempt_at`, `reference_transaction_id` e saldo observado, referência obrigatória para `REFUND` e `ROLLBACK` e proibida para `OPENING` e `BET`, `provider_id` igual a `internal` só para `OPENING`, e uma transação que não referencia a si mesma. Os nomes completos estão em `migrations/`.

### As seis funções e as nove triggers

São seis funções, ligadas a nove triggers no catálogo: a do ledger que recusa mudança liga-se duas vezes (linha e `TRUNCATE`), e cada uma das duas funções adiadas liga-se duas vezes (`INSERT` e `UPDATE`). Todas recusam com `RAISE EXCEPTION`, código `integrity_constraint_violation` e o nome da constraint no campo `CONSTRAINT`, o que permite aos repositórios e aos testes identificar a regra violada pelo nome, do mesmo jeito que numa `UNIQUE`.

Triggers são necessárias porque nenhuma constraint declarativa (`UNIQUE`, `CHECK`, chave estrangeira) impede um `UPDATE` ou um `DELETE`, nem compara uma linha com outra tabela. A alternativa seria só permissão de banco (ver "Limitações conhecidas"), que não existe quando a aplicação é a dona das tabelas, como no Compose.

1. **`wallets_guard`** (antes de `INSERT`, `UPDATE` e `DELETE` em `wallets`). Recusa apagar uma carteira; recusa criar uma carteira com `version` diferente de 1; recusa mudar `id`, `player_id`, `currency` ou `created_at`; e recusa um `UPDATE` em que o saldo mudou sem a versão subir exatamente 1, ou em que a versão mudou sem o saldo mudar. Isso é a regra da seção 6.2 ("`version` incrementa somente quando o saldo muda") e é também uma das guardas contra lost update.
2. **`wager_transactions_guard`** (antes de `UPDATE` e `DELETE` em `wager_transactions`). Recusa apagar; recusa qualquer `UPDATE` de uma linha que já está `PROCESSED`, `REJECTED` ou `FAILED`; recusa mudar as colunas de identidade (ids, hash, valor, moeda, tipo, referência declarada e `created_at`); e recusa voltar a `PENDING`. Somadas, essas regras reproduzem a tabela de transições de "Transação e estados": de `PENDING` e de `PENDING_REFERENCE` o banco aceita todos os destinos válidos e nenhum outro.
3. **`wallet_ledger_entries_append_only`** (antes de `UPDATE` e `DELETE` por linha, e antes de `TRUNCATE` por comando). Recusa sempre. `TRUNCATE` precisa de ligação própria porque não passa pelas triggers de linha e apagaria o ledger inteiro sem nenhum aviso. É a trigger que cumpre a restrição 5 da seção 5.
4. **`wallet_ledger_entries_match_sources`** (antes de `INSERT` em `wallet_ledger_entries`). Só aceita um lançamento que:
   - bata com o estado atual da carteira (mesma `version`, `balance` igual a `balance_after`, mesma moeda);
   - continue o anterior: o `balance_before` é o `balance_after` do lançamento da versão anterior da mesma carteira (`wallet_ledger_entries_continues_previous_entry`). Sem lançamento anterior, o `balance_before` precisa ser zero e a versão no máximo 2: a versão 1 é a abertura, e a versão 2 é a primeira movimentação de uma carteira aberta com saldo zero, que não tem lançamento de abertura;
   - seja o da abertura exatamente quando é o da versão 1: a transação `OPENING` tem o lançamento da versão 1 e nenhuma outra transação o tem (`wallet_ledger_entries_opening_is_first_entry`);
   - bata com uma transação `PROCESSED` da mesma carteira (mesmo valor e mesma moeda), cuja direção seja a esperada pelo tipo (`BET` debita; `OPENING`, `WIN` e `REFUND` creditam; `ROLLBACK` inverte a referência). `LOSS` nunca tem direção esperada, então nunca há lançamento para ela, como a seção 6.4 pede.

   Por isso a ordem dos statements importa: a carteira é atualizada antes do lançamento. Com a cadeia sem buraco, a soma dos lançamentos de uma carteira é sempre o saldo dela: o primeiro parte de zero, cada um parte de onde o anterior terminou, e o saldo da carteira é o `balance_after` do último.
5. **`wallets_require_ledger_entry`**, ligada como duas triggers adiadas em `wallets` (`wallets_balance_has_ledger_entry_on_insert` e `_on_update`). Uma trigger adiada (no PostgreSQL, uma `CONSTRAINT TRIGGER ... DEFERRABLE INITIALLY DEFERRED`) não roda no statement, e sim no `COMMIT`, quando a transação já fez todas as suas escritas. Ela recusa o commit de uma carteira cujo saldo mudou, ou que nasceu com saldo maior que zero, se não existir o lançamento da versão e do saldo finais. Tem de ser adiada porque, dentro da transação, a carteira é atualizada antes de o lançamento existir. Cada disparo olha a versão da linha que o provocou, então duas movimentações da mesma carteira na mesma transação geram duas conferências, cada uma procurando o lançamento da própria versão.
6. **`wager_transactions_require_ledger_entry`**, ligada como duas triggers adiadas em `wager_transactions` (`wager_transactions_processed_has_ledger_entry_on_insert` e `_on_update`). No `COMMIT`, recusa uma transação `PROCESSED` que move saldo (todo tipo menos `LOSS`) se não existir um lançamento dela (`wager_transactions_processed_has_ledger_entry`). A trigger de `UPDATE` só dispara quando a transação acaba de virar `PROCESSED`. Uma transação já `PROCESSED` não muda mais, pela trigger 2.

**As três amarras entre transação, saldo e ledger vão além da lista da restrição 9.** A restrição 9 pede unicidade, imutabilidade e não-negatividade. A frase da seção 6.2, "toda alteração de saldo tem um lançamento correspondente no ledger (e vice-versa)", e a atomicidade da seção 11 entre a transação, o saldo e o lançamento não estão nela. Incluímos as triggers 4, 5 e 6 por decisão nossa, e elas fecham o ciclo:

- um **lançamento exige** a carteira e a transação coerentes com ele e continua a cadeia do anterior (trigger 4);
- um **saldo que muda exige** o lançamento correspondente (trigger 5);
- uma **transação processada que move saldo exige** o lançamento dela (trigger 6).

Sem elas, um erro de código que movesse o saldo sem lançamento, gravasse uma transação `PROCESSED` sem o débito ou gravasse um lançamento que não continua o anterior passaria sem aviso, e a ausência de um ledger auditável é falha eliminatória na seção 14. Com as três, o banco garante sozinho que transação, saldo e lançamento são confirmados juntos ou não são confirmados. O custo é uma consulta a mais por lançamento e por movimentação, e uma consequência para os testes: nenhuma fixture pode gravar uma transação `PROCESSED` (que não seja `LOSS`) sem a movimentação completa, e, para fabricar uma divergência (por exemplo, para testar a reconciliação da seção 9), é preciso desligar as triggers com `ALTER TABLE ... DISABLE TRIGGER USER`.

**Triggers `BEFORE` rodam antes de `CHECK` e de chave estrangeira.** Por isso, com as triggers ligadas, algumas constraints nunca são a causa de um erro: `wallets_version_positive`, as duas chaves estrangeiras do ledger e os `CHECK`s `direction_valid`, `amount_positive`, `currency_format`, `balances_non_negative` e `wallet_version_positive` do ledger. A trigger recusa antes e com o próprio nome: ela compara a linha com a carteira, com a transação e com o lançamento anterior, o que já fixa o valor, o `balance_before` e o `balance_after`. Dos `CHECK`s do ledger, só `wallet_ledger_entries_arithmetic` continua alcançável com as triggers ligadas, porque a trigger não confere a soma. As constraints que a trigger antecipa continuam no schema como segunda camada: valem se a trigger estiver desligada. Os testes as exercitam dentro de uma transação que desliga as triggers e é desfeita no fim.

### Índices

Um índice parcial contém só as linhas que satisfazem um `WHERE`. Fica menor e, quando é `UNIQUE`, impõe a unicidade apenas a essas linhas.

| Índice                                                                                                                                   | Consulta que atende                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wallets_pkey`                                                                                                                           | `findById` e `lockById` por `id`                                                                                                                            |
| `wallets_player_currency_key` `(player_id, currency)`                                                                                    | Garante a unicidade; atende também uma busca futura por jogador e moeda                                                                                     |
| `wager_transactions_pkey`                                                                                                                | `findById`                                                                                                                                                  |
| `wager_transactions_idempotency_key_key`                                                                                                 | `findByIdempotencyKey`, o primeiro passo de um pedido repetido                                                                                              |
| `wager_transactions_provider_external_key` `(provider_id, external_transaction_id)`                                                      | `findByProviderAndExternalId`, a consulta da seção 9 por provedor e id externo, e a busca de referência da seção 7                                          |
| `wager_transactions_single_reversal_key` `(reference_transaction_id)`, parcial (`kind` em `REFUND`, `ROLLBACK` e `status = 'PROCESSED'`) | `hasProcessedReversal`, com o mesmo filtro do índice. Só uma reversão já processada ocupa a vaga: uma `REJECTED` ou em espera não ocupa                     |
| `wager_transactions_opening_wallet_key` `(wallet_id)`, parcial (`kind = 'OPENING'`)                                                      | Garante uma abertura por carteira                                                                                                                           |
| `wager_transactions_due_reference_idx` `(next_attempt_at)`, parcial (`status = 'PENDING_REFERENCE'`)                                     | `findDuePendingReferences`: o worker de referências lê só o que está esperando, e a linha sai do índice quando a transação termina                          |
| `wallet_ledger_entries_pkey`                                                                                                             | Busca por `id`                                                                                                                                              |
| `wallet_ledger_entries_wallet_version_key` `(wallet_id, wallet_version)`                                                                 | `listEntries` (a listagem do ledger por cursor, em ordem de `wallet_version`) e `summarize` (filtra por `wallet_id`, o início do índice)                    |
| `wallet_ledger_entries_transaction_wallet_key` `(transaction_id, wallet_id)`                                                             | Garante a unicidade; atende a busca do lançamento de uma transação                                                                                          |
| `inbox_messages_pkey`                                                                                                                    | `find` e o alvo do `ON CONFLICT` da inbox                                                                                                                   |
| `outbox_messages_pkey`                                                                                                                   | Busca por `id` e unicidade do evento                                                                                                                        |
| `outbox_messages_pending_idx` `(occurred_at, id)`, parcial (`published_at IS NULL`)                                                      | `claimDue`: os publishers varrem só o que ainda não foi publicado, na ordem de leitura. O filtro por `next_attempt_at` é aplicado sobre as linhas do índice |

**Índices que não criamos, e por quê.** Cada índice a mais é uma escrita a mais no caminho quente, então só existe o que alguma consulta usa.

- `wager_transactions (wallet_id)` e `(reference_transaction_id)` (fora o parcial acima): as linhas-pai nunca são apagadas (as chaves estrangeiras são `ON DELETE RESTRICT` e as triggers recusam o `DELETE`), então o PostgreSQL não precisa procurar filhas para conferir a integridade. E nenhuma consulta do enunciado lista transações por carteira: as consultas da seção 9 são por id e por provedor mais id externo.
- `wallet_ledger_entries (wallet_id)` e `(transaction_id)`: já são o início de `wallet_ledger_entries_wallet_version_key` e `wallet_ledger_entries_transaction_wallet_key`.
- `wallets (player_id)` sozinho: é o início de `wallets_player_currency_key`.
- `wallet_ledger_entries (created_at)`: o cursor do ledger usa `wallet_version`, não a data.
- `outbox_messages (aggregate_id)`: nenhuma consulta busca eventos por agregado.

### Migrations

São quatro, uma por unidade, escritas à mão em SQL e todas reversíveis:

1. `Migration20261126190000_create_wallets`: `wallets` e a trigger `wallets_guard`.
2. `Migration20261126190100_create_wager_transactions`: `wager_transactions`, seus três índices parciais e a trigger `wager_transactions_guard`.
3. `Migration20261126190200_create_wallet_ledger_entries`: o ledger e as funções e triggers 3 a 6. As adiadas (5 e 6) ficam aqui, e não nas migrations de `wallets` e de `wager_transactions`, as tabelas em que são ligadas, porque consultam a tabela do ledger, que só passa a existir nesta.
4. `Migration20261126190300_create_messaging_tables`: `inbox_messages`, `outbox_messages` e o índice de pendentes.

O `down()` de cada uma desfaz exatamente o que o `up()` criou, em ordem inversa de dependência, sem `IF EXISTS` e sem `CASCADE`. Isso é proposital: se o banco estiver num estado inesperado (um objeto que deveria existir e não existe, ou uma dependência que o `up()` não criou), o `down()` deve falhar alto. Com `IF EXISTS` ele fingiria que deu certo, e com `CASCADE` apagaria objetos que não são dele. As regras de escrita são: um statement por chamada de `addSql`, corpo de função entre `$$`, sem `?` e sem barra invertida. O executor roda tudo numa transação (`allOrNothing`) e não gera arquivo de snapshot.

O teste `test/integration/database/migrations.test.ts` prova, contra um PostgreSQL vazio e conferindo o catálogo do banco, que: o `up` aplica as quatro migrations em ordem e cria exatamente as tabelas, funções, triggers, índices e constraints esperados; o `down` volta ao estado anterior, uma migration por vez, até não restar nenhum objeto da aplicação; o `up` funciona de novo depois da reversão completa; o corpo de cada função gravada no banco é igual ao texto da migration; nenhuma coluna tem `DEFAULT`; e os registros do ORM mapeiam exatamente as colunas de cada tabela. A reversibilidade é provada por execução, não por leitura.

### Repositórios e seus erros

Cada porta fica na `domain` da área; a implementação com MikroORM fica em `infrastructure/persistence`.

| Porta                        | Métodos                                                                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `WalletRepository`           | `insert`, `appendOpeningEntry`, `findById`, `lockById` e `applyMovement`                                                                   |
| `LedgerReader`               | `listEntries` (paginado por `wallet_version`) e `summarize` (quantidade e soma de créditos e de débitos, apartadas)                        |
| `WagerTransactionRepository` | `insert`, `update`, `findById`, `findByIdempotencyKey`, `findByProviderAndExternalId`, `hasProcessedReversal` e `findDuePendingReferences` |
| `InboxRepository`            | `insertIfAbsent`, `find` e `markProcessed`                                                                                                 |
| `OutboxRepository`           | `insertAll`, `claimDue` e `update`                                                                                                         |

`summarize` devolve créditos e débitos separados, e não a diferença, porque a diferença pode ser negativa numa carteira divergente e o `Money` não aceita valor negativo. Quem subtrai é quem concilia. As somas saem do banco como texto, com 2 casas, e nunca passam por um `number`.

**O que cada repositório confere antes de falar com o banco.**

- `applyMovement` atualiza a carteira com o `UPDATE` guardado pela versão anterior e também pelo saldo anterior (o `balanceBefore` do lançamento). Se algum dos dois não casa, lança `ConcurrentModificationError` sem gravar nada. A guarda pelo saldo existe para que um objeto `Wallet` cujo saldo se afastou do que está gravado não escreva um lançamento que quebre a cadeia do ledger. `appendOpeningEntry` recusa, antes de qualquer SQL, um lançamento que não seja da versão 1 ou que não parta de zero.
- As buscas por texto (`findByIdempotencyKey`, `findByProviderAndExternalId` e `InboxRepository.find`) lançam `TypeError` se o argumento não for `string`. O MikroORM lê um objeto como operador de consulta: `{ $ne: null }` viraria "qualquer linha" e devolveria a transação de outra pessoa. Texto que o PostgreSQL não guarda igual (`isStorableText`, ver "Convenções de tipo") devolve "não encontrado" sem consultar, e os mappers o recusam na gravação. Na inbox, `markProcessed` passa as chaves pelo mesmo mapper da gravação, então um texto assim lança o erro do mapper em vez de não casar com nenhuma linha.
- Um id de carteira, de transação ou de referência que não esteja na forma canônica de `uuid` em minúsculas dá "não encontrado" (ver "Convenções de tipo").
- O `limit` de `listEntries`, `claimDue` e `findDuePendingReferences` precisa ser um inteiro seguro (`Number.isSafeInteger`) de pelo menos 1, e `afterWalletVersion`, quando informado, um inteiro seguro não negativo. Do contrário lançam `RangeError`.

Os erros que um repositório traduz, em `src/shared/errors.ts` e `src/database/persistence-errors.ts`:

| Erro                                                  | Quando                                                                                                                                                   |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WalletAlreadyExistsError`                            | Violação de `wallets_player_currency_key`                                                                                                                |
| `DuplicateTransactionError`                           | Violação de unicidade em `wager_transactions`. O campo `conflict` diz qual: `IDEMPOTENCY_KEY`, `EXTERNAL_TRANSACTION_ID`, `REVERSAL` ou `OPENING`        |
| `ConcurrentModificationError`                         | Um `UPDATE` com guarda no `WHERE` afetou 0 linhas: o estado gravado não é o de onde quem chamou partiu                                                   |
| `TransactionRequiredError` e `NestedTransactionError` | Erros de programação: escrita fora de `run`, e `run` dentro de `run`                                                                                     |
| `PersistenceError`                                    | Qualquer erro do driver que sai de `run` (inclusive o do `COMMIT`). Carrega só o código SQLSTATE, a constraint e a tabela; ver "Estratégia transacional" |

Qualquer outro erro do banco sobe sem tradução em erro tipado, mas já como `PersistenceError`: o código e a constraint ficam disponíveis, e a mensagem do driver, que repete valores da linha, não. Para identificar a constraint violada, `violatedConstraint(error)` lê o campo `constraint` que o PostgreSQL envia, tanto para `UNIQUE`, `CHECK` e chave estrangeira quanto para as nossas triggers, e só aceita erros da classe 23 do SQLSTATE (violação de integridade). Ele e `isUniqueViolation` funcionam com o erro do driver, com o erro cru do `pg` que uma trigger adiada levanta no `COMMIT` (sem o embrulho do MikroORM) e com o `PersistenceError`. Os erros tipados (`WalletAlreadyExistsError`, `DuplicateTransactionError`) levam um `PersistenceError` como `cause`.

## Concorrência

A seção 8 diz que a unidade de concorrência é a `walletId`, que a correção deve valer com três ou mais instâncias e que a estratégia é escolha nossa, mas deve ser justificada aqui. Esta seção descreve a estratégia e o que já está provado. O que depende dos casos de uso está dito ao final.

### Trava pessimista por carteira

Toda operação que escreve a transação, o saldo ou o lançamento de uma carteira começa com `lockById(walletId)`, que emite `SELECT ... FOR UPDATE` (`LockMode.PESSIMISTIC_WRITE`). A linha da carteira fica travada até o fim da transação SQL, e quem chega depois espera.

- **A unidade é a carteira, e cada transação SQL trava uma só.** Isso é regra para os casos de uso, e é o que evita ciclo de espera (deadlock) entre carteiras: ninguém segura uma carteira esperando por outra. A referência de uma transação pertence à mesma carteira (seção 7, regra 2), então uma reversão também trava só uma.
- **A carteira é travada antes de qualquer insert que a referencie, e a inbox vem antes da carteira.** Inserir uma transação faz a chave estrangeira pegar um lock compartilhado na linha da carteira, que conflita com o `FOR UPDATE`. Duas operações da mesma carteira que inserissem antes de travar entrariam em deadlock: cada uma seguraria o lock compartilhado e esperaria o exclusivo da outra. O PostgreSQL detecta o ciclo e aborta uma das duas, sem corromper nada, mas a ordem evita o erro. Quando a entrada vem da fila, a inbox é o primeiro statement: ela não referencia a carteira, e uma entrega repetida para ali, antes de pegar a trava. Fluxos com ordens diferentes entre inbox e carteira também dariam deadlock. A sequência completa está em "Ordem obrigatória dos statements".
- **`FOR UPDATE` e não `FOR NO KEY UPDATE`.** `FOR UPDATE` é o que o `LockMode.PESSIMISTIC_WRITE` emite, e é o mais forte dos dois: conflita também com o lock compartilhado da chave estrangeira. Assim, uma escrita que referencie a carteira por um caminho que esqueceu a trava espera, em vez de passar. O custo é o deadlock que a ordem acima evita.
- **Carteiras diferentes andam em paralelo.** A trava é por linha. Não há lock global compartilhado por todas as carteiras (restrição 6 da seção 5) nem nenhum outro ponto único de serialização.
- **`READ COMMITTED` faz a espera valer.** Depois de ser liberado, o `SELECT ... FOR UPDATE` relê a linha já confirmada por quem estava na frente, então o saldo que a operação enxerga é o atual.
- **Várias instâncias.** A trava está no banco, não na memória do processo, então vale com qualquer número de instâncias (restrição 8). Nada em memória é usado como garantia.

### Por que pessimista

A seção 8 lista três estratégias, ou uma combinação:

- **Trava pessimista.** Serializa as operações da mesma carteira; a que chega depois espera e então vê o saldo correto. Não há retry. O custo é a carteira muito disputada (hot wallet): as operações dela passam uma de cada vez, e o tempo da transação limita o ritmo. Também segura uma conexão do pool durante a espera.
- **Otimista com `version` e retry limitado.** Não espera, mas quem perde a disputa precisa refazer a leitura, a decisão e as gravações. Numa carteira muito disputada isso é trabalho jogado fora e, se o limite de retries esgota, vira uma falha transitória que o provedor teria de reenviar. Pior: a transação de negócio grava mais que o saldo (a transação, a inbox, a outbox), e tudo isso seria refeito.
- **Atualização atômica condicionada** (`UPDATE ... SET balance = balance - x WHERE balance >= x`). É a mais leve, e serviria para um saldo simples. Aqui a decisão envolve mais de uma linha: é preciso ler a transação referenciada e saber se já foi revertida, escolher o `failure_code`, registrar o saldo observado e gerar os eventos. Tudo isso precisa de uma leitura consistente com a escrita, o que a trava dá e o `UPDATE` isolado não.

Escolhemos a pessimista como estratégia principal porque o custo que ela tem (espera numa carteira disputada) é previsível e não perde trabalho, e porque tira a decisão de negócio da corrida: quem decide já tem a carteira só para si. Decisão nossa. Aceitamos o limite de vazão por carteira como trade-off.

### Duas guardas além da trava

Pegamos da estratégia otimista a ideia da `version` e a usamos como rede de proteção, para que esquecer a trava vire erro e nunca lost update (restrição 7 da seção 5):

1. **`UPDATE ... AND version = <versão anterior> AND balance = <saldo anterior>`.** `applyMovement` atualiza a carteira só se a versão e o saldo gravados ainda são os de onde a operação partiu (o saldo anterior é o `balanceBefore` do lançamento), e confere que exatamente uma linha foi afetada. Com zero linhas, lança `ConcurrentModificationError`. Se duas operações lerem a versão 5 sem travar, a primeira grava a versão 6 e a segunda não casa com nenhuma linha e falha.
2. **A trigger `wallets_guard`.** Recusa um `UPDATE` que mude o saldo sem subir a versão em 1. Vale para qualquer escrita, inclusive uma que não passe pelo repositório.

Há ainda uma terceira rede, já no ledger: dois escritores que partiram da mesma versão gerariam dois lançamentos com o mesmo `wallet_version`, e `wallet_ledger_entries_wallet_version_key` recusa o segundo. E um saldo negativo por corrida é barrado por `wallets_balance_non_negative`.

**O que as guardas não protegem.** Elas protegem a escrita do saldo: quem esquece a trava e tenta mover saldo falha, e nada é gravado. Uma decisão que não move saldo não escreve a carteira, e por isso passa pelas guardas sem erro. Se um caso de uso rejeitasse uma aposta por saldo insuficiente depois de ler a carteira com `findById` (que não trava) em vez de `lockById`, decidiria com um saldo possivelmente velho e nenhuma guarda perceberia. Por isso os casos de uso, que ainda não existem, devem decidir sempre com a carteira devolvida por `lockById`. É uma regra de uso, e o schema não tem como conferi-la (ver "Limitações conhecidas").

### Idempotência concorrente

A garantia final de idempotência é a `UNIQUE` do banco (restrição 2 da seção 5: nada de cache em memória). As duas únicas de `wager_transactions` (a chave de idempotência e o par provedor mais id externo) decidem, quando vários pedidos iguais chegam juntos, qual deles grava; os outros recebem `DuplicateTransactionError`.

- **A transação perdedora fica invalidada.** O PostgreSQL recusa qualquer comando depois de um erro dentro de uma transação. Por isso o repositório só levanta o erro tipado; quem chama deixa a transação desfazer e decide fora dela (reler pela chave, concluir se é replay ou conflito). Não se continua na mesma transação.
- **Qual `conflict` aparece num pedido repetido.** O PostgreSQL confere os índices únicos na ordem em que foram criados, e `wager_transactions_provider_external_key` foi criado antes de `wager_transactions_idempotency_key_key`. Então um pedido com a mesma chave e o mesmo par provedor mais id externo sai como `EXTERNAL_TRANSACTION_ID`, e `IDEMPOTENCY_KEY` só aparece quando a chave se repete com outro par. Isso foi observado, e não é algo de que dependamos: os testes aceitam qualquer um dos dois quando o pedido inteiro se repete.
- **As duas variantes pedem o mesmo tratamento.** Reler fora da transação. Achou a transação pela chave: comparar o `payload_hash` (igual é replay, diferente é conflito de idempotência, seção 9). Não achou pela chave mas achou pelo par: é a mesma transação do provedor com outra chave, e é conflito.
- **`OPENING` e `REVERSAL`.** O `conflict` `OPENING` (`wager_transactions_opening_wallet_key`) só é alcançável com uma abertura montada com chaves diferentes das derivadas, porque `createOpening` deriva as duas chaves do `walletId`. `REVERSAL` é a última rede para duas reversões da mesma referência, que a trava da carteira já serializa.

### Outbox e inbox

- **Outbox com `FOR UPDATE SKIP LOCKED`.** `claimDue` lê as mensagens pendentes e vencidas (`published_at IS NULL` e `next_attempt_at` ausente ou vencido), em ordem de `occurred_at` e `id`, com `FOR UPDATE SKIP LOCKED` (`LockMode.PESSIMISTIC_PARTIAL_WRITE`). As linhas lidas ficam travadas até o fim da transação, e `SKIP LOCKED` faz o outro publisher pular as travadas em vez de esperar por elas, então vários publishers concorrentes recebem conjuntos disjuntos. Se o publisher cai antes de confirmar, a transação desfaz e as linhas voltam a ficar disponíveis. O `update` só altera mensagem ainda não publicada; do contrário lança `ConcurrentModificationError`. A entrega continua sendo "pelo menos uma vez": se o processo morrer entre publicar e marcar como publicada, o evento sai de novo com o mesmo `eventId`, e o consumidor o reconhece (seção 11).
- **Inbox com `ON CONFLICT DO NOTHING`.** `insertIfAbsent` faz `INSERT ... ON CONFLICT (consumer_name, message_id) DO NOTHING` e devolve `true` se esta chamada gravou a linha. Com duas entregas simultâneas da mesma mensagem, a segunda espera a primeira transação terminar (`READ COMMITTED`): se a primeira confirma, a segunda não grava nada e devolve `false` (duplicata); se a primeira desfaz, a segunda grava e devolve `true`. Em qualquer caso, exatamente uma entrega processa a mensagem. É por isso que a inbox é o primeiro statement quando a entrada vem da fila.

### O que está provado e o que depende dos casos de uso

Provado por testes de integração, no nível da persistência, com várias conexões reais ao PostgreSQL. Onde a sobreposição das transações importa, ela não é suposta: os testes a provam pelo que o PostgreSQL informa (sessões esperando por um lock) ou por um portão que só solta quando todas as transações estão abertas, e nenhum deles usa um `sleep` para forçar uma ordem.

- a trava de `lockById` faz uma segunda transação esperar a primeira terminar e depois enxergar o que ela confirmou; carteiras diferentes seguram a trava ao mesmo tempo; a trava é solta quando a transação desfaz;
- de oito inserts liberados juntos por um portão e de 50 inserts em paralelo com a mesma idempotency key, exatamente um grava e os outros recebem `DuplicateTransactionError`; o mesmo vale para 50 cópias do mesmo pedido, e 50 pedidos com chaves distintas gravam todos;
- de duas e de cinco entregas simultâneas da mesma mensagem na inbox, exatamente uma devolve `true`;
- dois `claimDue` simultâneos recebem conjuntos disjuntos, e as linhas voltam a ficar disponíveis quando a transação que as reivindicou desfaz;
- **o cenário da seção 8.** Com saldo `100.00` e duas apostas de `80.00` ao mesmo tempo, exatamente uma fica `PROCESSED` e a outra `REJECTED` por `INSUFFICIENT_FUNDS`, o saldo final é `20.00`, o ledger tem um único débito, e reenviar as duas apostas devolve os resultados já gravados sem debitar de novo. O teste repete isso em 25 carteiras novas, e também com 20 carteiras disputadas na mesma rajada;
- **carteira muito disputada.** Com 50 débitos de `3.00` em paralelo contra `100.00`, passam exatamente 33, os 17 restantes são rejeitados vendo saldo `1.00`, e o ledger fica sem buraco (versões de 1 a n, cada lançamento partindo de onde o anterior terminou). O resultado de cada tentativa é o que uma execução em série, na ordem em que as tentativas pegaram a trava, daria. Há também um teste com créditos e débitos intercalados na mesma carteira, cujo saldo final é a soma algébrica do que foi processado;
- **a mesma aposta 50 vezes em paralelo.** Debita uma vez só: uma tentativa grava, e as outras 49 esperam a trava, encontram a chave e devolvem o mesmo resultado como replay (seção 13, concorrência 1, no nível do repositório);
- **carteiras diferentes em paralelo.** Cinco carteiras seguram a trava ao mesmo tempo (conferido com `NOWAIT`), uma sexta se movimenta enquanto as cinco estão travadas, e 45 débitos enfileirados atrás das cinco terminam todos, cada carteira com o saldo e o ledger esperados;
- **a invariante final da seção 13.** Em todas as carteiras criadas pelos testes de concorrência, o saldo é a soma dos lançamentos e nenhum saldo de lançamento é negativo;
- **atomicidade entre as cinco tabelas** (inbox, transação, carteira, ledger e outbox, seção 11). Quando o trabalho lança depois de gravar, as cinco tabelas voltam ao que eram. Quando confirma, as cinco concordam entre si. Uma rejeição por saldo grava a inbox e o evento, e nada no ledger. Uma falha do banco no meio do trabalho (um id já usado na outbox, a trigger do ledger recusando o lançamento, uma falha que só aparece no `COMMIT`) não deixa nada, nem o `UPDATE` da carteira que veio antes, e, no caso do id repetido na outbox, repetir a entrega aplica uma vez. Abrir uma carteira com saldo grava a carteira, a transação `OPENING` e o lançamento juntos, e não deixa carteira para trás se o lançamento falha ou nunca é escrito. Uma entrega repetida depois do commit para na inbox sem mudar nenhuma tabela, e uma entrega repetida que corre junto com a primeira espera na linha da inbox e não aplica nada.

Esses testes de concorrência e de atomicidade exercitam os repositórios com um fluxo mínimo escrito no próprio teste (travar a carteira, procurar a chave, gravar a transação, mover o saldo, gravar os eventos), que não é o caso de uso. Eles provam o que o banco e os repositórios garantem sozinhos.

Continua não provado, porque depende da API, da fila e de várias instâncias da aplicação, que ainda não existem: o cenário da seção 8 de ponta a ponta (duas apostas de `80.00` pela API e pela fila), a mesma aposta enviada 50 vezes pela API (o equivalente no nível do repositório está provado acima), três ou mais instâncias da aplicação (os testes usam várias conexões de um mesmo processo; a trava está no banco, mas não há prova com processos separados), o worker que morre depois do commit e antes do ack, o reprocessamento de referências fora de ordem e a recuperação após reinício. O banco já recusa, sozinho, o que esses cenários não podem produzir (saldo negativo, lançamento duplicado, transação duplicada, transação processada sem débito), mas a prova de que o fluxo completo se comporta como o enunciado pede depende de código que ainda não existe.

## Testes de persistência

Todos rodam contra o PostgreSQL real do Compose, sem mocks (seção 13). Antes de rodá-los é preciso aplicar as migrations e criar as filas (`bun run setup`), porque os testes de prontidão da aplicação também fazem parte da mesma suíte.

**Um banco por arquivo de teste.** Cada arquivo cria o próprio banco (`CREATE DATABASE` com nome único, `wagering_test_...`), aplica as migrations de verdade e o apaga ao terminar. O motivo é que o ledger, as transações e as carteiras não aceitam `DELETE` nem `TRUNCATE`, então não há como limpar o banco entre um teste e outro; e a fila da outbox é global, de modo que um teste enxergaria as linhas de outro. O usuário do banco precisa poder criar bancos, o que vale para o do Compose. O `drop()` não usa `FORCE`: qualquer outra conexão ao banco de teste precisa ser fechada antes.

**Fixtures que respeitam o schema.** Uma carteira com saldo só existe com o trio completo: a carteira, a transação `OPENING` e o lançamento de abertura. As fixtures (`test/integration/support/fixtures.ts`) criam os três numa transação, direto por registro e SQL, sem usar os repositórios, e por isso servem a todos os testes. Não há atalho para criar uma carteira com saldo e sem lançamento, nem uma transação `PROCESSED` que mova saldo sem o lançamento dela: isso é o schema funcionando. Uma fixture de transação monta uma linha válida para o `kind` e o `status` pedidos, e o teste altera só o campo que quer violar.

**O que cada grupo prova:**

- **Schema e constraints** (`test/integration/database/schema-constraints.test.ts`). Um teste por constraint, índice único e ramo de trigger, cada um com SQL cru que tenta violar a regra e confere o nome da constraint no erro, mais o caso válido correspondente. Cobre, entre outros: saldo negativo, carteira duplicada, `UPDATE`, `DELETE` e `TRUNCATE` no ledger, aritmética errada do lançamento, lançamento duplicado por versão e por transação, lançamento que não bate com a carteira, com uma transação de outra carteira, `REJECTED` ou `LOSS` ou com a direção errada, saldo alterado sem lançamento e transação `PROCESSED` sem lançamento (os dois recusados **no commit**), lançamento que não parte do saldo em que o anterior terminou, primeiro lançamento que não parte de zero, lançamento sem anterior acima da versão 2, abertura fora da versão 1 e versão 1 que não é a abertura (com os casos válidos correspondentes), divergências forjadas entre saldo e ledger, `NaN` em cada coluna de valor, `PENDING_REFERENCE` sem referência, mudança em transação terminal, mudança de coluna de identidade, volta para `PENDING`, `DELETE` de transação e de carteira, as duas unicidades de transação, a segunda reversão `PROCESSED` da mesma referência (e que uma `REJECTED` não ocupa a vaga), a segunda `OPENING`, os `CHECK`s de coerência entre `status` e os campos opcionais, a unicidade da inbox e os `CHECK`s da outbox.
- **Migrations** (`test/integration/database/migrations.test.ts`). O que foi descrito em "Persistência", mais a leitura dos registros contra o schema migrado: `numeric(19,2)` como texto, `timestamptz(3)` como `Date` com milissegundos, `NULL` como `null` e `jsonb` como o mesmo objeto.
- **Executor de transações** (`test/integration/database/transaction-runner.test.ts`). Confirma o que o trabalho gravou; desfaz tudo e devolve o mesmo erro quando o trabalho lança; roda em `READ COMMITTED`; recusa `run` dentro de `run` com `NestedTransactionError`; lança `TransactionRequiredError` fora de `run`; duas transações em paralelo usam conexões diferentes e não veem o que a outra ainda não confirmou; o erro do driver (violação de `UNIQUE`, de `CHECK`, de uma das nossas triggers e a trigger adiada que levanta no `COMMIT`) sai de `run` como `PersistenceError`, com o código e a constraint, e um erro de domínio sai como o mesmo objeto; trabalho disparado sem `await` que sobrevive ao `run`, inclusive a um `run` desfeito, enxerga "nenhuma transação": a escrita tardia falha, a leitura e um `run` novo funcionam; e o executor funciona resolvido pelo container do NestJS sob o token `TRANSACTION_RUNNER`.
- **Repositório de carteiras e leitor do ledger** (`test/integration/wallet/`). Ida e volta de todos os campos (inclusive as datas com milissegundos); carteira duplicada vira `WalletAlreadyExistsError`; abertura com saldo e com saldo zero; `applyMovement` de crédito e de débito; versão defasada, e saldo diferente do gravado na mesma versão, viram `ConcurrentModificationError` sem gravar nada; um lançamento de abertura que não é da versão 1 ou que não parte de zero é recusado antes de qualquer SQL; toda escrita e `lockById` fora de `run` lançam `TransactionRequiredError`; ler depois de escrever na mesma transação devolve o estado novo; ids malformados dão "não encontrado"; `listEntries` pagina em ordem estável e recusa limites inválidos; `summarize` com zero lançamentos e com créditos e débitos. Em `wallet-lock.test.ts`, a trava de `lockById` com transações paralelas de verdade: a espera é provada pelo que o PostgreSQL informa (`pg_blocking_pids` e `NOWAIT`), nunca por um `sleep`.
- **Repositório de transações** (`test/integration/wagering/`). Cada um dos cinco estados é gravado e relido campo a campo; `update` de `PENDING_REFERENCE` para cada destino e de uma linha já terminal (`ConcurrentModificationError`); o saldo observado em moeda própria; os quatro valores de `conflict` do `DuplicateTransactionError`; `hasProcessedReversal` só verdadeiro para reversão `PROCESSED`; `findDuePendingReferences` respeita `now`, a ordem e o limite. Em `idempotency-concurrency.test.ts`, inserts simultâneos com a mesma chave, cada um na sua transação e na sua conexão: um grava e os outros falham com o erro tipado. Há uma variante com oito transações seguradas num portão até todas estarem abertas (para garantir que disputam de verdade, abaixo do tamanho padrão do pool de 10 conexões), uma com 50 em paralelo, uma com 50 cópias do mesmo pedido e uma com 50 pedidos distintos, que devem gravar todos.
- **Inbox e outbox** (`test/integration/messaging/`). `insertIfAbsent` devolve `true` e depois `false`; duas e cinco entregas simultâneas da mesma mensagem produzem exatamente um `true`, e uma entrega que espera devolve `false` se a primeira confirma e `true` se a primeira desfaz; `markProcessed` duas vezes lança `ConcurrentModificationError`, e `markProcessed` de uma mensagem cujo `messageId` tem o caractere NUL lança o erro do mapper sem chegar ao banco; `claimDue` ignora as publicadas e as que ainda não venceram e respeita ordem e limite; dois publishers simultâneos recebem conjuntos disjuntos; as linhas reivindicadas voltam a ficar disponíveis se a transação desfaz; o `payload` JSON volta igual.
- **Entre repositórios** (`test/integration/persistence/`). Cinco arquivos, que exercitam os repositórios juntos com o fluxo mínimo descrito em "Concorrência":
  - `atomicity.test.ts`: a atomicidade da seção 11 entre as cinco tabelas, a entrega repetida da seção 10 e a abertura de carteira com saldo, como descrito em "O que está provado e o que depende dos casos de uso", e a invariante final da seção 13.
  - `wallet-concurrency.test.ts`: o cenário da seção 8, a carteira muito disputada, a mesma aposta 50 vezes em paralelo, as carteiras diferentes em paralelo, os créditos e débitos intercalados e a invariante final da seção 13. As tentativas são transações reais em conexões diferentes, e a sobreposição é provada pelo que o PostgreSQL informa.
  - `hostile-input.test.ts`: textos hostis (aspas, barra invertida, `?`, `$1`, `$$`, comentário SQL, uma tentativa de `DROP TABLE`, curingas de `LIKE`, emoji e texto da direita para a esquerda, e textos no tamanho máximo de cada coluna) são gravados por cada repositório e relidos idênticos, sem outro efeito no banco. Buscas por textos de injeção que nunca foram gravados não acham nada e não dão erro, mesmo havendo linhas que uma tautologia casaria. Um caractere além do tamanho da coluna é recusado com o código 22001. O NUL e o surrogate isolado são recusados pelos mappers antes de qualquer SQL, as buscas por eles dizem "não encontrado" sem consultar, e dois textos que diferem só por um surrogate isolado são ambos recusados, em vez de gravados como a mesma chave. O NUL no payload da outbox é recusado pelo banco (22P05), e as conexões do pool continuam utilizáveis.
  - `text-arguments.test.ts`: um objeto de operador (`{ $ne: null }`, `{ $gt: '' }`, `{ $like: '%' }`), um array, `null`, `undefined`, um número ou um booleano nas três buscas por texto lança `TypeError`, dentro e fora de `run`, e as linhas "vítimas" continuam gravadas e achadas pelas chaves reais.
  - `error-logging.test.ts`: logar com o logger do projeto o erro que sai de `run` (uma carteira duplicada, uma violação de `CHECK`) não escreve o id do jogador nem o saldo, nem na cadeia de `cause`.
- **Unidade, sem banco.** Os mappers (ida e volta de cada tabela, valores desconhecidos que lançam erro, moedas misturadas que lançam erro, texto que não cabe no banco que lança erro), `money-columns`, `uuid`, `storable-text`, `persistence-errors`, os nomes dos arquivos de migration e o `src/architecture.spec.ts`.

## Limitações conhecidas

- O limite de tentativas (ou TTL) da espera por referência, que a seção 7.1 manda definir e justificar, ainda não está definido. O domínio só expõe `hasExhaustedReferenceAttempts(max)` e recebe o limite de fora. Rejeitar com `REFERENCE_NOT_FOUND` ao esgotar o limite fica para a camada de processamento, que ainda não existe.
- O backoff não tem jitter. Muitas mensagens que falharam no mesmo instante (por exemplo, numa queda do broker) tentam de novo em sincronia. A escolha foi por previsibilidade e testabilidade.
- `gameId` não é comparado com o da referência, e um `REFUND` depois de uma `WIN` sobre a mesma `BET` continua aceito. Os motivos estão em "Política de referência".
- `PLAYER_MISMATCH`, `REFERENCE_NOT_FOUND` e `INFRASTRUCTURE_FAILURE` existem na taxonomia, mas nenhum código os emite ainda.
- A moeda é validada só pelo formato (três letras maiúsculas), não contra a lista ISO-4217. O modelo é multi-moeda, e o desafio permite assumir só `BRL`.
- `src/architecture.spec.ts` confere as oito pastas que cobre (`shared`, as três de domínio, as três de `infrastructure/persistence` e `src/database`) por leitura do texto dos imports; uma pasta futura, como a dos casos de uso, não é coberta até ser listada no teste. Só a regra dos `*.record.ts` vale para todo o `src`. Um import só de tipo com `$` no nome ou com comentário dentro da cláusula escapa tanto das expressões regulares quanto do scanner, que ignora imports só de tipo.
- O emulador de SQS não é a AWS. Os testes fixam o comportamento observado na versão 1.5.44 do MiniStack; latência, limites de throughput e janelas de deduplicação reais não são reproduzidos.
- As credenciais do `docker-compose.yml` são fixas e fictícias. Servem ao ambiente local e não devem ser reaproveitadas.
- As portas do Compose são publicadas em todas as interfaces da máquina, o que é adequado apenas para desenvolvimento local.
- Ainda não há casos de uso. Sem eles não existe o fluxo que junta lock, regra de referência, wallet, ledger, inbox e outbox numa transação, nem a API HTTP de transações, o consumidor da fila e o worker de outbox. As garantias que a seção 8 e a seção 13 pedem ponta a ponta (o cenário das duas apostas de `80.00`, a mesma aposta 50 vezes pela API, três instâncias, worker morto antes do ack, reinício) dependem deles e ainda não estão provadas. Os repositórios existem e estão testados, mas não estão registrados em módulos de feature do NestJS. Ver "Concorrência".
- O dono da tabela e um superusuário conseguem desligar triggers (`ALTER TABLE ... DISABLE TRIGGER`), e com isso a imutabilidade do ledger e as demais guardas deixam de valer. O Compose usa um usuário só, que é dono das tabelas, então a trigger é o mecanismo de imutabilidade que existe hoje. Em produção o desenho seria outro: a aplicação conectaria com um papel que não é dono das tabelas e que não tem `UPDATE`, `DELETE` nem `TRUNCATE` sobre `wallet_ledger_entries` (e nem `DELETE` nas demais), e as migrations rodariam com um papel separado, o do job de setup. Esse desenho é decisão nossa e não está implementado. Pela mesma razão, o dono da tabela também burla a imutabilidade criando uma tabela filha por herança: as triggers da tabela-pai não valem para as linhas gravadas na filha.
- O MikroORM 7.2.12 não envia os valores como parâmetros ao servidor: ele os escapa no cliente (com uma função de escape portada do `libpq`) e manda o SQL pronto. Nosso código nunca concatena valor em SQL: tudo passa pela API do `EntityManager` ou por `?` no único SQL cru, o de `summarize`. Mas a proteção contra injeção de SQL é o escape da biblioteca, e não o servidor. Os testes cobrem ids malformados (inclusive um com aspas e `OR 1=1`), textos hostis gravados e relidos idênticos (aspas, barras invertidas, `?`, `$1`, `$$`, comentários, uma tentativa de `DROP TABLE`), buscas por textos de injeção e por objetos de operador que não devolvem a linha de ninguém, e o NUL e o surrogate isolado, que os repositórios recusam. A validação de entrada (o tamanho dos textos, que hoje vira um erro 22001 do banco, e uma resposta de erro adequada para um NUL) é tarefa da camada de entrada, que ainda não existe.
- O `jsonb` não preserva a ordem das chaves: o `payload` da outbox volta com as chaves em outra ordem (o conteúdo e a ordem dos arrays se mantêm). Ninguém pode depender da ordem das chaves do payload, e os testes comparam por igualdade profunda.
- `version` e `wallet_version` são `integer`, cerca de 2,1 bilhões de movimentações por carteira. Um estouro vira erro do banco, não corrupção, mas não é tratado.
- A soma do ledger pode passar do intervalo do `Money`. `summarize` soma no banco em `numeric(38,2)` e converte para `Money`, então, se a soma de créditos ou de débitos de uma carteira passar de `99999999999999999.99`, lança `InvalidMoneyError`. Cada lançamento cabe no intervalo, a soma de muitos pode não caber.
- Não há `lock_timeout`, `statement_timeout`, configuração do pool de conexões nem retry de deadlock. O pool está no padrão do `pg` (10 conexões), e uma transação parada dentro de `run` segura a trava da carteira e uma conexão indefinidamente. Também falta `idle_in_transaction_session_timeout`, que derrubaria uma transação esquecida aberta. Esses ajustes e o mapeamento de falha transitória da seção 9 entram junto com os casos de uso; o executor de transações é o ponto único onde vão entrar. Enquanto isso, um deadlock (SQLSTATE `40P01`) ou um timeout chega como um `PersistenceError` com o código, sem classe própria, e um erro de conexão ao abrir a transação sai como erro comum do Node, sem conversão.
- O `down()` das migrations apaga dados: desfazer a primeira migration remove a tabela `wallets` com tudo o que ela guarda, e o mesmo vale para as outras. Reverter um banco que já tem dinheiro de verdade exige backup antes. O teste de migrations reverte um banco sem dados.
- `insert` e `update` de transação não conferem se o id é um `uuid` válido (só as buscas conferem): um id malformado sobe como `PersistenceError` com o código 22P02, sem tradução em erro tipado. E `outbox_messages.aggregate_id` é `uuid` enquanto o `IntegrationEvent` do domínio aceita qualquer texto: os eventos reais usam ids `uuid`, mas nada no tipo do domínio obriga.
- As regras de referência da seção 7 (mesmo provedor, mesmo jogador, mesma rodada, mesmo valor e tipo permitido) ficam no domínio, em `evaluateReference`, e o schema não as repete. Por isso o banco aceita, por exemplo, uma reversão com valor diferente do da referência se alguém a gravar por fora da aplicação. O que o schema amarra é a coerência entre transação, saldo e ledger, e a unicidade da reversão, não a regra de negócio que decide se a referência serve.
- `inbox_messages` e `outbox_messages` não têm trigger de imutabilidade: as linhas podem ser alteradas ou apagadas por SQL. Deixamos assim para permitir a retenção (apagar o que já foi publicado ou processado há tempo), que um dia será necessária. O ledger, as transações e as carteiras, que são o dinheiro, não aceitam isso.
- `claimDue` lê as pendentes em ordem de `occurred_at`, e o filtro por `next_attempt_at` é aplicado sobre elas. Com muito backlog de mensagens em backoff, ele percorre essas antes de achar as que já venceram. É um problema de escala, não de correção: o resultado é o certo, só fica mais lento.
- Datas fora do intervalo que o PostgreSQL aceita (anos de 1 a 9999) e `Invalid Date` viram erro do banco. Isso é validação de entrada, que ainda não existe.
- `outbox.update` e `transactions.update` supõem que a linha foi reivindicada (`claimDue`) ou que a carteira está travada na mesma transação. Sem isso, duas operações podem partir do mesmo estado e uma contagem de tentativas pode se perder, embora o `UPDATE` com guarda no `WHERE` impeça gravar sobre uma linha que já saiu do estado esperado.
- A guarda de versão da carteira protege a escrita do saldo, não as decisões que não movem saldo: uma rejeição por saldo insuficiente tomada com `findById` em vez de `lockById` passa sem erro. Os casos de uso têm de decidir sempre com a carteira devolvida por `lockById`. Ver "Duas guardas além da trava".
