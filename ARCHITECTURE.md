# Arquitetura

Este documento registra as decisões técnicas do projeto, as alternativas descartadas e as limitações conhecidas. Ele cresce junto com o código e só descreve o que já está implementado. O enunciado está em [`docs/CHALLENGE.md`](docs/CHALLENGE.md); as seções citadas abaixo são dele.

## Estado atual

Fundação, modelo de domínio, persistência, casos de uso, API HTTP e mensageria. A aplicação sobe com configuração validada, logs estruturados, health checks, executor de migrations e criação das três filas. O modelo de domínio existe e é coberto por testes de unidade: `Money`, `Wallet`, lançamento do ledger, `WagerTransaction`, política de referência, códigos de falha, hash do payload, eventos de integração, inbox e outbox.

A persistência também existe: o schema do PostgreSQL em quatro migrations reversíveis, os repositórios que o usam e a estratégia transacional (um executor de transações e a trava pessimista por carteira). A justificativa está em "MikroORM", "Persistência" e "Concorrência", e os testes contra um PostgreSQL real estão em "Testes de persistência".

Sobre isso estão os casos de uso (aplicar transação, abrir carteira, consultas e reconciliação), escritos sem framework e ligados em módulos do NestJS, e os endpoints da seção 9 do enunciado: `Idempotency-Key`, corpo de erro único e uma regra de status HTTP que diz ao provedor se pode reenviar. Aplicar uma transação grava, numa única transação SQL, a transação, o saldo, o lançamento do ledger e os eventos na outbox (e a inbox, quando a entrada vem da fila). As decisões estão em "Casos de uso", "API HTTP", "Executor de transações: timeouts, pool e falhas transitórias", "Autenticação" e "Logs e métricas", e os testes em "Testes dos casos de uso e da API".

Sobre os casos de uso está a mensageria. Toda instância roda, junto com a API, o consumidor da fila `wager-transactions.fifo` (que aplica cada mensagem com o mesmo caso de uso da API e deduplica pela inbox), o publisher da outbox (que envia os eventos para `wager-events.fifo`, com vários publishers concorrentes) e o worker que reprocessa as transações em `PENDING_REFERENCE`, com backoff e limite de tentativas. As decisões estão em "Mensageria", e os testes em "Testes da mensageria".

As métricas são contadas em memória e não são expostas (não há `/metrics`). A autenticação é só o ponto de extensão no código: todo pedido é tratado como anônimo. Ainda não há prova com três ou mais instâncias em processos separados, nem com um processo morto de verdade ou um `SIGTERM` real: os testes simulam a morte dentro do processo. O que falta está em "O que está provado e o que não está" e em "Limitações conhecidas".

## Stack

| Item                                          | Escolha                         | Versão |
| --------------------------------------------- | ------------------------------- | ------ |
| Runtime, gerenciador de pacotes e test runner | Bun                             | 1.4.4  |
| Linguagem                                     | TypeScript em modo estrito      | 7.0.2  |
| Framework                                     | NestJS, adaptador Express       | 12.6.3 |
| ORM                                           | MikroORM, driver PostgreSQL     | 7.2.12 |
| Banco                                         | PostgreSQL                      | 17.12  |
| Driver do PostgreSQL                          | pg                              | 8.23.1 |
| Mensageria                                    | AWS SQS, emulado pelo MiniStack | 1.5.44 |
| Aritmética decimal exata (`Money`)            | decimal.js                      | 10.6.0 |
| Validação de configuração e da entrada HTTP   | zod                             | 4.6.7  |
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

- **Uma porta e uma implementação.** Os casos de uso dependem da porta `TransactionRunner` (`src/shared/transaction-runner.ts`), que tem um único método, `run(work)`: confirma a transação quando `work` termina e a desfaz quando `work` lança, e o erro sai intacto, com a mesma classe. O `MikroOrmTransactionRunner` implementa a porta com `em.fork().transactional(...)`. O domínio e os casos de uso não importam MikroORM. Os timeouts de cada transação, o pool e a classificação de falhas transitórias também vivem no executor e estão em "Executor de transações: timeouts, pool e falhas transitórias".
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

  O motivo das duas regras de ordem (a carteira antes de qualquer insert que a referencie, a inbox antes da carteira) é evitar deadlock, e está em "Trava pessimista por carteira". A outbox não tem chave estrangeira nem trigger que a prendam a um ponto exato, e entra depois das gravações da carteira. O caso de uso de aplicar transação segue essa ordem (ver "Casos de uso"), e os testes entre repositórios (ver "Testes de persistência") também: o de atomicidade com a inbox primeiro, o de concorrência (que não passa pela fila) travando a carteira primeiro.
- **Erros do banco saem como `PersistenceError`.** Todo erro do driver que sai de `run`, inclusive o do `COMMIT` (onde chegam as triggers adiadas), é convertido por `toPersistenceError` em um `PersistenceError` (`src/shared/errors.ts`), que carrega só o código SQLSTATE, o nome da constraint e a tabela. O motivo é a seção 12, que proíbe dado sensível em log: o erro do PostgreSQL traz em `detail` a chave duplicada ou a linha inteira que violou um `CHECK`, com id do jogador e saldo, e o MikroORM repete isso na mensagem. A conversão descarta mensagem, detalhe e erro original. Os erros tipados dos repositórios (`WalletAlreadyExistsError`, `DuplicateTransactionError`) levam um `PersistenceError` como `cause`, nunca o erro cru. Qualquer erro que não seja do driver (de domínio, tipado, de programação) sai como está. Leituras feitas fora de `run` propagam o erro do driver como está: depois das guardas de texto (ver "Repositórios e seus erros") elas só falham por infraestrutura, e embrulhar cada leitura não compensava. Quem logar um erro de driver capturado fora de `run` deve passá-lo antes por `toPersistenceError`. Os casos de uso nunca leem fora de `run` (ver "Casos de uso"), então nenhum erro cru de driver chega à API.
- **Depois de uma violação de unicidade.** No PostgreSQL, um erro dentro de uma transação a invalida: todo comando seguinte é recusado até o `ROLLBACK`. Por isso o repositório só traduz o erro (`DuplicateTransactionError`, `WalletAlreadyExistsError`) e quem chama deixa a transação desfazer e decide fora dela o que fazer (reler, tratar como replay ou conflito). Nunca se continua na mesma transação depois de um erro do banco.

### MiniStack no lugar do LocalStack

A seção 4 aceita os dois. As imagens atuais do LocalStack exigem um token de autenticação, mudança que entrou em vigor em março de 2026. Com ele, quem avalia teria de criar uma conta antes de rodar `docker compose up`. O MiniStack é de código aberto e sobe sem conta.

A escolha não foi feita por confiança na documentação. O arquivo `test/integration/sqs-emulator.test.ts` prova, no próprio emulador, os seis comportamentos de que o consumidor depende:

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

Além das regras de cada variável, `loadConfig` confere que `SQS_WAGER_QUEUE_NAME`, `SQS_WAGER_DLQ_NAME` e `SQS_EVENTS_QUEUE_NAME` são três nomes diferentes, e recusa a subida com o mesmo erro se dois forem iguais (`SQS_WAGER_DLQ_NAME: must differ from SQS_WAGER_QUEUE_NAME`, por exemplo; a mensagem cita as variáveis, não os nomes). Uma DLQ igual à fila de entrada mandaria a mensagem recusada de volta para onde ela falhou, sem fim, e uma fila de eventos igual à de entrada faria o consumidor ler os eventos que o publisher envia.

A alternativa, valores padrão dentro do código, foi descartada: uma variável esquecida em produção cairia silenciosamente em um valor de desenvolvimento.

### Liveness e readiness separados

As seções 9 e 12 pedem os dois.

- `GET /health/live` responde 200 sem consultar nenhuma dependência. Diz apenas que o processo está de pé. Os dois endpoints de health são abertos: ficam fora da autenticação mesmo quando ela existir (ver "Autenticação").
- `GET /health/ready` consulta PostgreSQL e SQS em paralelo, com limite de 2 segundos para cada um. Responde 200 se os dois estão acessíveis e 503 caso contrário, indicando qual falhou. O corpo continua `{ status, checks: { postgres, sqs } }`.

A aplicação inicia mesmo com o PostgreSQL fora do ar e passa a responder 503 no readiness. Derrubar o processo nesse caso causaria um ciclo de reinícios que não ajuda em nada, porque o problema está fora dele.

O readiness confere a existência das três filas (um `GetQueueUrl` para cada uma, em paralelo, dentro dos mesmos 2 segundos), e não só se o endpoint do SQS responde. Um SQS acessível mas sem uma das filas ainda é um ambiente em que a aplicação não consegue trabalhar: sem a fila de transações o consumidor não recebe nada, sem a DLQ ele não consegue mandar nada para ela, e sem a fila de eventos o publisher não publica. Os workers de segundo plano não entram no readiness (ver "Quatro papéis em toda instância").

### Logs estruturados

A seção 12 pede logs em JSON com identificadores de correlação e sem dados sensíveis.

- Uma linha JSON por evento, com `level` em texto, `time` em ISO-8601 e `service`.
- O `correlationId` vem do header `x-correlation-id` ou é gerado, fica em um `AsyncLocalStorage` e é acrescentado automaticamente a toda linha de log da requisição. Nenhuma função precisa recebê-lo por parâmetro.
- O header só é aceito se for curto e formado por caracteres seguros. Ele é devolvido na resposta e escrito nos logs, então aceitar qualquer conteúdo abriria espaço para injeção de linhas de log.
- O log de requisição registra método, caminho, status e duração. Corpo, cabeçalhos e query string nunca são registrados.

Os demais campos pedidos pela seção 12 (`messageId`, `transactionId`, `walletId`, `providerId`) entram nas linhas dos casos de uso. Os campos de cada linha, o que nunca é registrado e as métricas estão em "Logs e métricas".

### Encerramento

Ao receber `SIGTERM`, o NestJS para os workers de segundo plano (o consumidor devolve ou conclui as mensagens em andamento, como a seção 10 pede), depois fecha o servidor HTTP e as conexões, e o container termina com código 0. A ordem e os prazos estão em "Encerramento: `SIGTERM`", dentro de "Mensageria".

### Testes de integração contra containers reais

A seção 13 exige PostgreSQL e emulador de SQS reais, e trocar os dois por mocks é falha eliminatória na seção 14. Os testes de integração rodam contra os containers do Compose. Os testes de unidade ficam ao lado do código e não precisam de infraestrutura. Os de persistência estão descritos em "Testes de persistência".

## Modelo de domínio

### Camadas e fronteiras

| Pasta                       | O que contém                                                                                                                                                                                                                 |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/shared`                | `Money`, erros de domínio, backoff, JSON canônico, envelope `IntegrationEvent`, `safeErrorFields` (o que se pode registrar de um erro), portas `Clock`, `IdGenerator`, `TransactionRunner`, `Metrics` e `ApplicationLogger`. |
| `src/wallet/domain`         | `Wallet`, `WalletLedgerEntry`, `LedgerDirection` e o evento `WalletBalanceChanged`.                                                                                                                                          |
| `src/wagering/domain`       | `WagerTransaction`, tipos e estados, política de referência, códigos de falha e os três eventos de transação.                                                                                                                |
| `src/wagering/application`  | Casos de uso de transações (aplicar e consultar) e o cálculo do hash do payload (`computePayloadHash`, que usa `node:crypto`).                                                                                               |
| `src/wallet/application`    | Casos de uso de carteira: abrir, consultar e reconciliar.                                                                                                                                                                    |
| `src/messaging/domain`      | `InboxMessage`, `OutboxMessage` e as portas `InboxRepository` e `OutboxRepository`.                                                                                                                                          |
| `src/messaging/application` | Os tipos da mensagem da fila (`QueueMessage`, `Disposition`), as portas `QueueMessageHandler` e `EventPublisher` e o `OutboxPublisher`, sem framework.                                                                       |
| `src/messaging/sqs`         | Os adaptadores do SQS: cliente, criação das filas, cache das URLs, consumidor, mensagem da DLQ, publicador de eventos e corpo da mensagem.                                                                                   |
| `src/wagering/messaging`    | A entrada da fila em `wagering`: esquema da mensagem, mapeamento do desfecho para a disposição e o tratador.                                                                                                                 |
| `src/platform`              | As implementações das portas `Clock`, `IdGenerator` e `Metrics`, o laço de polling dos workers (`PollingLoop`) e o `PlatformModule` que registra as portas.                                                                  |
| `src/workers`               | A composição dos papéis de segundo plano: as opções (`WORKERS_OPTIONS`) e o `WorkersModule`, que os inicia e os para.                                                                                                        |
| `src/tools`                 | Ferramentas de linha de comando que cruzam camadas: o envio da mensagem de exemplo.                                                                                                                                          |
| `src/http`                  | O que é comum aos endpoints: corpo de erro, filtro de exceções, validação, cursor do ledger e o ponto de extensão de autenticação.                                                                                           |
| `src/<área>/http`           | Controllers, esquemas de entrada e apresentadores (resultado do caso de uso para status e corpo) de `wallet` e de `wagering`.                                                                                                |

As portas de persistência ficam nas pastas `domain` de cada área: `WalletRepository` e `LedgerReader` em `wallet/domain`, `WagerTransactionRepository` em `wagering/domain`, os dois repositórios de mensagens em `messaging/domain` e `TransactionRunner` em `shared`. As implementações com MikroORM (registros, mappers e repositórios) ficam em `src/<área>/infrastructure/persistence`, e `src/database` guarda o que é comum a elas: a configuração do ORM, o executor de transações, os erros de persistência, a classificação de falhas transitórias e a conversão de `Money` para colunas, a verificação de `uuid` e a de texto que o PostgreSQL guarda sem alterar. Quem liga cada implementação à sua porta são os módulos do NestJS: os `*-persistence.module.ts` registram os repositórios sob os tokens das portas, e `wallet.module.ts` e `wagering.module.ts` montam os casos de uso com essas portas e declaram os controllers.

A direção das dependências é fixa:

- `shared` não importa nenhuma outra pasta do projeto;
- `wallet/domain` importa só `shared`;
- `wagering/domain` importa `shared` e um único arquivo de fora, `wallet/domain/ledger-direction.ts`, porque a direção do lançamento de um `ROLLBACK` depende do enum `LedgerDirection`. Importar só o enum evita acoplar a transação à `Wallet`;
- `messaging/domain` importa só `shared`;
- `messaging/application` importa só a si mesma, `shared` e `messaging/domain`, e nenhum pacote externo: a fila e o broker são alcançados por portas;
- `messaging/sqs` importa a si mesma, `shared`, `config`, `observability/logging`, `messaging/application` e `messaging/domain`; dos pacotes externos, `@aws-sdk/client-sqs`, `@nestjs/*` e `node:*`;
- `wagering/messaging` importa a si mesma, `shared`, `wagering/domain`, `wagering/application` e `messaging/application`, mais dois arquivos da HTTP (`src/http/validation.ts` e `wager-transaction.schemas.ts`, para validar a mensagem pelas regras do corpo HTTP); do exterior, só `zod`;
- a pasta `infrastructure/persistence` de cada área (`wallet`, `wagering`, `messaging`) importa só a si mesma, o `domain` da própria área, `shared` e `src/database`. Dos pacotes externos, só `@mikro-orm/*` e `@nestjs/common`;
- `src/database` importa só a si mesma, `shared`, `config` e `observability/logging`, e, dos arquivos de persistência, apenas os cinco registros que o `mikro-orm.config.ts` registra. Dos pacotes externos, `@mikro-orm/*`, `@nestjs/*`, `node:*` e `pg` (o driver sob o MikroORM: o pool recebe dele a classe do cliente);
- `wagering/application` importa `shared`, `wagering/domain`, `wallet/domain` e `messaging/domain`; do exterior, só `node:crypto`. `wallet/application` importa `shared`, `wallet/domain`, `wagering/domain`, `messaging/domain` e o arquivo `payload-hash.ts` (a abertura grava uma transação com hash, como qualquer outra); nenhum pacote externo. É o que faz os casos de uso não conhecerem NestJS nem MikroORM;
- `platform` importa `shared`, `observability/logging` (o `PlatformModule` aponta `APPLICATION_LOGGER` para o logger) e o `uuid.ts` de `database`; do exterior, só `@nestjs/common`;
- `http` importa `shared`, `observability/logging` e os arquivos `database/storable-text.ts` e `database/uuid.ts` (o que o PostgreSQL guarda e o formato do id decidem que entrada pode existir); do exterior, `@nestjs/*`, `zod` e `node:*`;
- `wallet/http` e `wagering/http` importam `shared`, o `domain` e o `application` das duas áreas, `http` e `observability/logging`; do exterior, `@nestjs/*` e `zod`. Nenhuma dessas pastas importa `infrastructure/persistence` nem `src/database` (fora os dois arquivos acima);
- nenhum arquivo de `src` fora de `infrastructure/persistence` e do `mikro-orm.config.ts` importa um `*.record.ts`. O domínio e o código de aplicação nunca veem as classes do ORM.

As quatro primeiras pastas (`shared` e as três de domínio) não importam framework. O único pacote externo permitido nelas é o `decimal.js`; `node:*`, NestJS, MikroORM, zod e pino são recusados. Quem faz essa conferência é o `src/architecture.spec.ts`: ele lê o código-fonte de cada pasta, extrai todo `import`, `export ... from`, `import()` e `require()` (expressões regulares somadas ao scanner de imports do próprio Bun, que cobre formas que elas não enxergam) e falha se algum aponta para fora do permitido. O teste também exige que cada pasta da lista (as quatro acima, as três de persistência, `src/database`, `platform`, as duas de aplicação, `messaging/application`, `messaging/sqs`, `wagering/messaging`, `http` e as duas de `http` de área) exista, tenha arquivos e contenha um arquivo âncora, para que uma pasta movida ou esvaziada não passe em silêncio. As camadas de aplicação, `platform` e `http` seguem as listas de imports acima, e cada uma só admite os pacotes que a lista cita. A regra dos `*.record.ts` é conferida em todos os arquivos de `src`. Assim a regra não depende de revisão manual. Os módulos de área (`wallet.module.ts`, `wagering.module.ts`), o `app.module.ts`, `src/workers` e `src/tools` ficam fora das regras de camada, porque ligam as pontas ou são pontos de entrada, mas continuam sob a regra dos `*.record.ts`.

O domínio também não lê o relógio nem gera identificadores. Datas e ids entram por parâmetro (`at`, `createdAt`, `id`, `entryId`). As portas `Clock` (`now()`) e `IdGenerator` (`next()`) existem em `shared` para quem orquestra, e `src/platform` as implementa: `SystemClock` devolve `new Date()` e `UuidV7IdGenerator` devolve `Bun.randomUUIDv7()`, um UUID versão 7 na forma canônica minúscula (a que `isUuid` exige). A versão 7 é ordenada pelo tempo: ids gerados em sequência saem crescentes, o que dá um desempate estável a linhas com o mesmo instante e mantém as inserções nas chaves primárias no fim do índice. A consequência prática é que os testes não dependem de hora real nem de sorteio, e tudo o que muda junto numa operação pode usar o mesmo instante.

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
- **Nenhum arredondamento.** Soma e subtração de valores com 2 casas são exatas, e uma entrada com 3 casas é recusada, nunca arredondada. Se um resultado sair do intervalo de `NUMERIC(19,2)` (módulo maior que `99999999999999999.99`), a operação lança `InvalidMoneyError`: não trunca nem satura. A `Wallet` não deixa um crédito chegar a esse ponto: confere o limite antes de somar e lança `BalanceLimitExceededError`, que o caso de uso de aplicar transação registra como rejeição `BALANCE_LIMIT_EXCEEDED` (ver "Códigos de falha").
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
3. no débito: saldo suficiente, senão `InsufficientFundsError`. No crédito: o saldo depois de somar não passa do maior valor que o `Money` guarda (`99999999999999999.99`), senão `BalanceLimitExceededError`. A conta é feita como "máximo menos saldo atual é pelo menos o valor", que não sai do intervalo;
4. cálculo do novo saldo e montagem do lançamento, que valida a própria aritmética;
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
- `attempts` e `nextAttemptAt`: controlam o reprocessamento de `PENDING_REFERENCE` (seção 7.1). `attempts` conta as retentativas já agendadas. Ao entrar em espera o primeiro prazo é de 1 s (`attempts` zero); cada `scheduleReferenceRetry` incrementa `attempts` e agenda o prazo seguinte da curva de backoff (2 s, 4 s, 8 s, ...). `isReferenceRetryDue(now)` diz se já venceu e `hasExhaustedReferenceAttempts(max)` compara `attempts` com um limite que vem de fora. O domínio não fixa esse limite: ele vem de fora, do worker de referências (ver "Worker de referências pendentes").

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

| Código                        | Significado                                                                                                                                                                                                                                                                                            | O que o provedor deve fazer                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| `INSUFFICIENT_FUNDS`          | Uma `BET` deixaria o saldo abaixo de zero. Nada foi debitado.                                                                                                                                                                                                                                          | Desistir desta aposta: foi recusada.                                             |
| `REVERSAL_INSUFFICIENT_FUNDS` | Um `ROLLBACK` que debita (reverte uma `WIN` ou um `REFUND`) deixaria o saldo abaixo de zero. Nada foi debitado e a tentativa fica registrada para auditoria.                                                                                                                                           | Não repetir automaticamente; tratar por reconciliação manual.                    |
| `BALANCE_LIMIT_EXCEEDED`      | Um crédito (`WIN`, `REFUND` ou `ROLLBACK` de uma `BET`) levaria o saldo acima do maior valor suportado, `99999999999999999.99`. Nada foi creditado.                                                                                                                                                    | Não repetir; contatar o operador.                                                |
| `REFERENCE_NOT_FOUND`         | A transação referenciada não chegou, ou não chegou a um estado final, dentro do limite de 10 tentativas (cerca de 18,5 minutos). Quem a emite é o worker de referências pendentes.                                                                                                                     | Enviar a transação referenciada que faltou e depois enviar uma transação nova.   |
| `REFERENCE_MISMATCH`          | A referência existe, mas é de outro provider, player, wallet ou rodada.                                                                                                                                                                                                                                | Corrigir a referência no payload e enviar uma transação nova.                    |
| `REFERENCE_KIND_NOT_ALLOWED`  | Este tipo não pode referenciar o tipo da transação referenciada.                                                                                                                                                                                                                                       | Corrigir a referência ou o tipo e enviar uma transação nova.                     |
| `REFERENCE_NOT_PROCESSED`     | A referência terminou `REJECTED` ou `FAILED`, então não há o que liquidar ou reverter.                                                                                                                                                                                                                 | Desistir.                                                                        |
| `REFERENCE_AMOUNT_MISMATCH`   | O valor de um `REFUND` ou `ROLLBACK` difere do da referência (reversão parcial não é suportada).                                                                                                                                                                                                       | Corrigir o valor e enviar uma transação nova.                                    |
| `REFERENCE_ALREADY_REVERSED`  | A referência já tem um `REFUND` ou `ROLLBACK` processado, então não pode ser revertida de novo nem liquidada (um `WIN` ou `LOSS` sobre uma `BET` revertida).                                                                                                                                           | Desistir: a referência (no caso de `WIN` ou `LOSS`, a aposta) já foi revertida.  |
| `CURRENCY_MISMATCH`           | A moeda difere da moeda da referência ou da moeda da carteira.                                                                                                                                                                                                                                         | Corrigir a moeda e enviar uma transação nova.                                    |
| `PLAYER_MISMATCH`             | O `playerId` não é o dono da wallet.                                                                                                                                                                                                                                                                   | Corrigir o jogador ou a wallet e enviar uma transação nova.                      |
| `INFRASTRUCTURE_FAILURE`      | Erro permanente de infraestrutura, não regra de negócio. Nada foi aplicado; o registro fica para auditoria. Quem a grava, com `FAILED`, é o worker de referências pendentes, quando a resolução de uma transação em espera falha, com erro que não é transitório, em todas as avaliações até o limite. | Contatar o operador e enviar uma transação nova quando o problema for resolvido. |

**`INSUFFICIENT_FUNDS` e `REVERSAL_INSUFFICIENT_FUNDS` são códigos distintos porque a regra 9 exige.** São situações operacionalmente diferentes. Uma aposta sem saldo é o jogo funcionando: o jogador não tem dinheiro e o provedor encerra a jogada. Um estorno que não cabe no saldo significa que o provedor e a plataforma discordam sobre o que aconteceu, e isso pede investigação, não nova tentativa.

**`BALANCE_LIMIT_EXCEEDED` é rejeição registrada, não erro.** O saldo máximo é o limite do modelo (`numeric(19,2)`), uma regra de negócio como o saldo insuficiente. A alternativa, deixar o `InvalidMoneyError` do `Money` subir, daria um 500 sem registro, e o provedor reenviaria em laço uma operação que nunca vai passar. Registrada, a tentativa fica para auditoria, sai como 422 e publica `WagerTransactionRejected`, sem lançamento. A coluna `failure_code` não tem lista fechada (ver "Tabelas"), então o código novo não exigiu migration.

Hoje, `evaluateReference` produz `REFERENCE_MISMATCH`, `CURRENCY_MISMATCH`, `REFERENCE_KIND_NOT_ALLOWED`, `REFERENCE_AMOUNT_MISMATCH`, `REFERENCE_NOT_PROCESSED` e `REFERENCE_ALREADY_REVERSED`. O caso de uso de aplicar transação produz `PLAYER_MISMATCH`, `CURRENCY_MISMATCH` (contra a carteira), `INSUFFICIENT_FUNDS` e `REVERSAL_INSUFFICIENT_FUNDS` (por `insufficientFundsFailureCode()`) e `BALANCE_LIMIT_EXCEEDED`. O worker de referências pendentes produz `REFERENCE_NOT_FOUND` (limite de tentativas esgotado, com evento de rejeição) e `INFRASTRUCTURE_FAILURE` (o único caminho que grava `FAILED`, sem evento); ver "Worker de referências pendentes". Na API, todo `REJECTED` e todo `FAILED` saem como 422 com o código em `failureCode` (ver "API HTTP").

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

Os casos de uso criam os eventos e os gravam em `outbox_messages` na mesma transação SQL que muda a carteira (ver "Casos de uso"). Uma linha fica pendente (`published_at` nulo) até o publisher da outbox enviá-la para a fila de eventos (ver "Publisher da outbox"); o repositório que lê e reivindica as pendentes está em "Persistência".

### Inbox e outbox

`InboxMessage` guarda `messageId`, `consumerName`, `payloadHash`, `receivedAt` e `processedAt`. `receive` recusa texto em branco nos três primeiros e `markProcessed` lança `InvalidMessageStateError` se a mensagem já foi processada. Ele só modela o registro: a deduplicação de verdade é a chave primária composta `(consumer_name, message_id)` de `inbox_messages` (ver "Persistência" e "Concorrência"). `processedAt` quer dizer que o efeito da mensagem está gravado, e não só que ela foi recebida (ver "A inbox e o `messageId` do corpo").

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
- `inbox_messages.processed_at`: vazio enquanto o efeito da mensagem não está gravado. Uma entrega que termina em conflito de idempotência, conflito de id externo ou carteira inexistente confirma a linha sem preenchê-lo, para que a entrega repetida avalie de novo e chegue à DLQ (ver "A inbox e o `messageId` do corpo").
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

A seção 8 diz que a unidade de concorrência é a `walletId`, que a correção deve valer com três ou mais instâncias e que a estratégia é escolha nossa, mas deve ser justificada aqui. Esta seção descreve a estratégia e o que já está provado. O que ainda não está provado está dito ao final.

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

**O que as guardas não protegem.** Elas protegem a escrita do saldo: quem esquece a trava e tenta mover saldo falha, e nada é gravado. Uma decisão que não move saldo não escreve a carteira, e por isso passa pelas guardas sem erro. Se um caso de uso rejeitasse uma aposta por saldo insuficiente depois de ler a carteira com `findById` (que não trava) em vez de `lockById`, decidiria com um saldo possivelmente velho e nenhuma guarda perceberia. Por isso os casos de uso decidem sempre com a carteira devolvida por `lockById`: o de aplicar transação trava antes de qualquer leitura de regra, e o de reconciliação também. É uma regra de uso, e o schema não tem como conferi-la (ver "Limitações conhecidas").

### Idempotência concorrente

A garantia final de idempotência é a `UNIQUE` do banco (restrição 2 da seção 5: nada de cache em memória). As duas únicas de `wager_transactions` (a chave de idempotência e o par provedor mais id externo) decidem, quando vários pedidos iguais chegam juntos, qual deles grava; os outros recebem `DuplicateTransactionError`.

- **A transação perdedora fica invalidada.** O PostgreSQL recusa qualquer comando depois de um erro dentro de uma transação. Por isso o repositório só levanta o erro tipado; quem chama deixa a transação desfazer e decide fora dela (reler pela chave, concluir se é replay ou conflito). Não se continua na mesma transação.
- **Qual `conflict` aparece num pedido repetido.** O PostgreSQL confere os índices únicos na ordem em que foram criados, e `wager_transactions_provider_external_key` foi criado antes de `wager_transactions_idempotency_key_key`. Então um pedido com a mesma chave e o mesmo par provedor mais id externo sai como `EXTERNAL_TRANSACTION_ID`, e `IDEMPOTENCY_KEY` só aparece quando a chave se repete com outro par. Isso foi observado, e não é algo de que dependamos: os testes aceitam qualquer um dos dois quando o pedido inteiro se repete.
- **As duas variantes pedem o mesmo tratamento.** Reler fora da transação. Achou a transação pela chave: comparar o `payload_hash` (igual é replay, diferente é conflito de idempotência, seção 9). Não achou pela chave mas achou pelo par: é a mesma transação do provedor com outra chave, e é conflito.
- **`OPENING` e `REVERSAL`.** O `conflict` `OPENING` (`wager_transactions_opening_wallet_key`) só é alcançável com uma abertura montada com chaves diferentes das derivadas, porque `createOpening` deriva as duas chaves do `walletId`. `REVERSAL` é a última rede para duas reversões da mesma referência, que a trava da carteira já serializa.

### Outbox e inbox

- **Outbox com `FOR UPDATE SKIP LOCKED`.** `claimDue` lê as mensagens pendentes e vencidas (`published_at IS NULL` e `next_attempt_at` ausente ou vencido), em ordem de `occurred_at` e `id`, com `FOR UPDATE SKIP LOCKED` (`LockMode.PESSIMISTIC_PARTIAL_WRITE`). As linhas lidas ficam travadas até o fim da transação, e `SKIP LOCKED` faz o outro publisher pular as travadas em vez de esperar por elas, então vários publishers concorrentes recebem conjuntos disjuntos. Se o publisher cai antes de confirmar, a transação desfaz e as linhas voltam a ficar disponíveis. O `update` só altera mensagem ainda não publicada; do contrário lança `ConcurrentModificationError`. A entrega continua sendo "pelo menos uma vez": se o processo morrer entre publicar e marcar como publicada, o evento sai de novo com o mesmo `eventId`, e o consumidor o reconhece (seção 11).
- **Inbox com `ON CONFLICT DO NOTHING`.** `insertIfAbsent` faz `INSERT ... ON CONFLICT (consumer_name, message_id) DO NOTHING` e devolve `true` se esta chamada gravou a linha. Com duas entregas simultâneas da mesma mensagem, a segunda espera a primeira transação terminar (`READ COMMITTED`): se a primeira confirma, a segunda não grava nada e devolve `false` (duplicata); se a primeira desfaz, a segunda grava e devolve `true`. Em qualquer caso, exatamente uma entrega processa a mensagem. É por isso que a inbox é o primeiro statement quando a entrada vem da fila.

### O que está provado e o que não está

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

Esses testes de concorrência e de atomicidade exercitam os repositórios com um fluxo mínimo escrito no próprio teste (travar a carteira, procurar a chave, gravar a transação, mover o saldo, gravar os eventos), que não é o caso de uso. Eles provam o que o banco e os repositórios garantem sozinhos. Os mesmos cenários com o caso de uso real e com a API estão em "Testes dos casos de uso e da API": o cenário da seção 8 (duas apostas de `80.00` sobre `100.00`), a mesma aposta 50 vezes em paralelo (um débito e 49 replays) e carteiras distintas em paralelo, cada um terminando na invariante de que o saldo é a soma do ledger.

**A mensageria.** Os testes de "Testes da mensageria" provam, contra o PostgreSQL e o MiniStack reais, a entrega pela fila com o consumidor de verdade (a inbox deduplica uma mensagem que o broker entregou duas vezes), o retry e a DLQ, o tratador que confirma e não dá o ack (a entrega repetida sai como `DUPLICATE_DELIVERY`, sem segundo débito), o cenário de 5 passos da outbox, dois publishers sobre a mesma outbox, o reprocessamento de uma reversão que chegou antes da referência, dois workers sobre a mesma transação vencida e um reinício dentro do processo, com a consistência final (toda mensagem aplicada uma vez, filas vazias, outbox publicada, saldo igual à soma do ledger). Em todos eles a morte do processo e o `SIGTERM` são **simulados dentro do processo**: um tratador que confirma e não dá ack, um publisher que lança antes do commit, o `stop()` do consumidor e o `app.close()`.

Continua não provado: três ou mais instâncias da aplicação em **processos separados** (a trava está no banco, mas não há prova com processos separados, nem com o Compose rodando mais de uma cópia); um processo morto de verdade (`SIGKILL`) depois do commit e antes do ack ou do envio dos eventos; o `SIGTERM` real chegando a um processo separado, com o tempo de encerramento medido por teste; e o comportamento da AWS (o MiniStack não é a AWS; ver "Limitações conhecidas"). O banco já recusa, sozinho, o que esses cenários não podem produzir (saldo negativo, lançamento duplicado, transação duplicada, transação processada sem débito).

## Casos de uso

Os casos de uso ficam em `src/wagering/application` (aplicar transação e consultar transações) e em `src/wallet/application` (abrir carteira, consultar e reconciliar). Cada um tem um arquivo de contrato (`*.contract.ts`) com a entrada, o desfecho e o token pelo qual o módulo o liga.

### Por que sem framework

As classes de `application` não importam NestJS nem MikroORM: recebem as portas no construtor (`TransactionRunner`, repositórios, `Clock`, `IdGenerator`, `Metrics`, `ApplicationLogger`) e os módulos as montam com `useFactory`. Há três motivos. O primeiro é a seção 10: o consumidor da fila deve reutilizar **o mesmo caso de uso** da entrada HTTP, e uma classe que não conhece o controller serve às duas entradas sem mudança (por isso `execute` aceita o passo opcional de inbox, que o consumidor da fila usa). O segundo é que os testes constroem a classe com os repositórios reais, sem container de injeção. O terceiro é que o `src/architecture.spec.ts` impede, por import, que essa camada passe a depender do framework (ver "Camadas e fronteiras"). A alternativa, `@Injectable` nos casos de uso, amarraria a regra de negócio ao NestJS e faria a fila depender do container da API.

O desfecho esperado de negócio é um **valor** (`RESULT`, `IDEMPOTENCY_CONFLICT`, `WALLET_NOT_FOUND`...), não uma exceção. Exceção é só o que o caso de uso não sabe tratar: `InvalidCommandError` (entrada que o domínio recusa), `TransientFailureError`, `PersistenceError` e erro de programação. Quem converte valores e exceções em status HTTP está em "API HTTP".

### Aplicar transação

Desfechos de `ApplyWagerTransaction.execute`:

| Desfecho                                | Quando                                                                          | Na API                                |
| --------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------- |
| `RESULT`, `idempotentReplay` falso      | A transação foi decidida agora (processada, rejeitada ou em espera).            | 200, 422 ou 202                       |
| `RESULT`, `idempotentReplay` verdadeiro | A key já existia com o mesmo hash: devolve o que está gravado.                  | O status do estado atual da transação |
| `IDEMPOTENCY_CONFLICT`                  | A key já existia com outro hash.                                                | 409                                   |
| `EXTERNAL_TRANSACTION_CONFLICT`         | O par provedor mais id externo já existia, sob outra key.                       | 409                                   |
| `WALLET_NOT_FOUND`                      | A carteira não existe e a key é nova.                                           | 404                                   |
| `DUPLICATE_DELIVERY`                    | Entrega repetida da fila (só com inbox). Nada é gravado.                        | Não ocorre por HTTP                   |
| `MESSAGE_ID_CONFLICT`                   | O `messageId` já foi recebido com outro payload (só com inbox). Nada é gravado. | Não ocorre por HTTP                   |

**Antes de qualquer I/O** (sem abrir transação):

1. Lê o instante do recebimento (`receivedAt`).
2. Confere os campos do comando: texto em branco, texto que o PostgreSQL não guardaria igual (NUL ou surrogate isolado), texto acima de 100 caracteres (255 na idempotency key) e `kind` desconhecido viram `InvalidCommandError`. A fila monta comandos sem passar pelo esquema HTTP, então o caso de uso não depende dele.
3. Calcula o hash do payload (ver "Hash do payload") e cria a `WagerTransaction` em `PENDING`. Uma recusa do domínio (`OPENING`, `providerId` igual a `internal`, `BET` com referência, `REFUND` ou `ROLLBACK` sem referência, valor zero) vira `InvalidCommandError`.
4. Recusa uma transação que referencia a si mesma (`referenceExternalTransactionId` igual a `externalTransactionId`): nunca seria resolvida e esperaria para sempre por si mesma.

A validação vem antes do `run` para que um pedido que o domínio recusa nunca abra transação nem pegue conexão do pool.

**Dentro de um `run`**, na ordem de statements que a persistência exige (ver "Ordem obrigatória dos statements"):

1. **Inbox** (só se vier da fila): `insertIfAbsent`. Se a linha já existia, ela já está confirmada, e o caso de uso a relê: outro hash de payload devolve `MESSAGE_ID_CONFLICT`; mesmo hash e já processada devolve `DUPLICATE_DELIVERY`; mesmo hash e não processada (uma entrega anterior terminou sem efeito) segue a avaliação. Nos dois primeiros casos a transação SQL confirma sem gravar nada (ver "A inbox e o `messageId` do corpo").
2. **Trava** da carteira com `lockById`. Se a entrega seguiu pela avaliação de novo (o último caso do passo 1), a linha da inbox é **relida logo depois da trava**: já processada por uma cópia que passou na frente, a entrega devolve `DUPLICATE_DELIVERY` sem gravar nada. Em seguida, o instante da decisão (`appliedAt`).
3. **Idempotência**, lida depois da trava: se a key existe, é replay (mesmo hash) ou `IDEMPOTENCY_CONFLICT` (hash diferente). Em seguida o par provedor mais id externo: se existe sob outra key, `EXTERNAL_TRANSACTION_CONFLICT`. Só então, carteira inexistente é `WALLET_NOT_FOUND`, sem gravar nada (a chave estrangeira não deixaria gravar uma transação de carteira que não existe).
4. **Regras**, sobre a carteira já travada, na ordem:
   - o `playerId` não é o dono da carteira: `REJECTED` com `PLAYER_MISMATCH`, **sem saldo observado**, porque o saldo é de outra pessoa e não pode voltar na resposta nem ficar gravado na transação (decisão nossa);
   - a moeda difere da carteira: `REJECTED` com `CURRENCY_MISMATCH`, observando o saldo da carteira;
   - se declara referência: busca a referência, calcula `alreadyReversed` para **toda** transação com referência (`WIN` e `LOSS` incluídos, para uma `BET` já revertida não ser liquidada) e aplica `evaluateReference`: `REJECT` grava a rejeição com o saldo atual, `WAIT` coloca em `PENDING_REFERENCE`;
   - `LOSS` é processada sem movimentar saldo;
   - os demais tipos movimentam: `debit` ou `credit` conforme `ledgerDirectionFor`. `InsufficientFundsError` vira `REJECTED` com `INSUFFICIENT_FUNDS` (`REVERSAL_INSUFFICIENT_FUNDS` num `ROLLBACK`) e `BalanceLimitExceededError` vira `BALANCE_LIMIT_EXCEEDED`. O saldo observado de uma transação processada é o **depois** da movimentação (a seção 9 responde `975.00` a uma aposta de `25.00` sobre `1000.00`).
5. **Gravação**, nesta ordem: `transactions.insert` (já no estado decidido), `wallets.applyMovement` (se houve movimento), `outbox.insertAll` e, com inbox, `inbox.markProcessed`, só quando o desfecho é `RESULT`: um conflito ou uma carteira inexistente deixam a linha da inbox sem `processed_at`.
6. **Eventos** (seção 11), todos com o mesmo `occurredAt`: `PROCESSED` gera `WagerTransactionProcessed` e, se houve movimento, `WalletBalanceChanged`, nessa ordem; `REJECTED` gera `WagerTransactionRejected`; `PENDING_REFERENCE` gera `WagerTransactionPendingReference`. Uma `LOSS` gera só o primeiro.

**Por que a idempotência é lida depois da trava.** Dois pedidos iguais para a mesma carteira se serializam na trava, e o segundo, ao ser liberado, enxerga o primeiro já confirmado e responde como replay. Lida antes, os dois leriam "não existe" e um deles cairia no índice único. Ela também é lida mesmo quando a carteira não existe: uma key já usada continua respondendo replay ou conflito, não "carteira não encontrada".

**Dois instantes.** `createdAt` da transação e `receivedAt` da inbox são o momento do recebimento, lido antes de qualquer I/O. Todo o resto (`processedAt`, o lançamento, a atualização da carteira, `occurredAt` dos eventos, `processedAt` da inbox) é lido **uma vez, logo depois da trava**. Numa carteira disputada as transações confirmam na ordem da trava, então esse instante a acompanha; se fosse lido antes, uma transação que espera a trava ficaria com instante anterior ao de quem passou na frente. Nada compara os dois instantes, então um relógio que volte não faz nenhum pedido falhar. Mesmo assim, a ordem confiável dentro de uma carteira é `walletVersion`, não a data: cada instância tem o próprio relógio (ver "Limitações conhecidas").

**O caminho de `DuplicateTransactionError`.** Duas requisições com a mesma key ou o mesmo par provedor mais id externo, mas em **carteiras diferentes**, não se serializam na trava e podem chegar juntas ao índice único. Quem perde recebe `DuplicateTransactionError` e sua transação SQL é desfeita (o PostgreSQL invalida a transação depois do erro). O caso de uso relê **fora** dela, num `run` novo: achou pela key, compara o hash (igual é replay, diferente é `IDEMPOTENCY_CONFLICT`); não achou pela key mas achou pelo par, é `EXTERNAL_TRANSACTION_CONFLICT`; não achou nada, relança o erro original, porque uma violação de unicidade só acontece quando a outra linha já foi confirmada e então isso seria um defeito. O hash inclui o `walletId`, então hash igual implica a mesma carteira e a trava já serializou: na prática o que sai dali é `IDEMPOTENCY_CONFLICT`, e o ramo de replay existe por completude. Os outros dois valores de `conflict` (`REVERSAL` e `OPENING`) e o `ConcurrentModificationError` da guarda de versão são inalcançáveis sob a trava; se acontecerem, viram `TransientFailureError('SERIALIZATION_FAILURE')` (códigos `REVERSAL`, `OPENING` e `CONCURRENT_MODIFICATION`), porque uma nova tentativa reavalia sob a trava e chega ao resultado certo. Com inbox, a linha da inbox foi desfeita junto, e a reentrega refaz o caminho.

### Abrir carteira

`OpenWalletUseCase` gera os ids (carteira, transação `OPENING`, lançamento) e cria a `Wallet`. Com saldo inicial maior que zero, grava num único `run`: a carteira, a transação `OPENING` (já `PROCESSED`, com o hash dos campos derivados que `createOpening` guarda), o lançamento `CREDIT` da versão 1 e dois eventos, `WagerTransactionProcessed` e `WalletBalanceChanged`. Com saldo zero grava só a carteira, sem `OPENING`, sem lançamento e sem evento. `WalletAlreadyExistsError` vira o desfecho `ALREADY_EXISTS` (409), sem gravar nada.

**Por que emitir eventos na abertura.** A `OPENING` é uma transação aplicada, e a seção 11 manda `WagerTransactionProcessed` para toda transação aplicada. Além disso o saldo passa de nada para o inicial, e um consumidor que reconstrói saldos a partir de `WalletBalanceChanged` precisa do primeiro lançamento (`walletVersion` 1) para não começar no meio da história. Decisão nossa.

### Consultas

Toda consulta roda dentro de `runner.run`, inclusive um `GET` simples. Assim todo erro de banco sai classificado (transitório ou `PersistenceError`) e nenhum erro cru de driver chega ao filtro de exceções, que é onde a seção 12 proíbe vazar dado. O custo é um `BEGIN` e um `COMMIT` por consulta, aceito. A página do ledger lê `limit + 1` lançamentos, em ordem de `walletVersion`: o excedente só diz se há próxima página (`hasMore`) e não é devolvido. O caso de uso recusa `limit` menor que 1 com `RangeError` antes de qualquer I/O (a API já o recusa antes, com 400).

### Reconciliação

`ReconcileWalletUseCase` trava a carteira (`lockById`), soma o ledger com `summarize` e calcula `calculatedBalance` (créditos menos débitos) e `difference` (saldo gravado menos o calculado). `consistent` é `difference` igual a zero. **Nada é corrigido** (seção 9): uma divergência é devolvida na resposta, logada em `warn` e contada na métrica. `calculatedBalance` e `difference` podem ser negativos numa carteira divergente e saem como `"-5.00"`: a proibição de valor negativo da seção 6.1 vale para os contratos de entrada.

**Por que travar.** Em `READ COMMITTED`, um lançamento confirmado entre a leitura do saldo e a soma do ledger apareceria como divergência falsa. Com a trava, nenhuma movimentação entra no meio e o relatório enxerga um único estado. O custo é a carteira ficar parada durante a soma; a reconciliação é uma operação administrativa e rara. Decisão nossa. O log e a métrica são feitos depois do `run`, então uma reconciliação que não terminou não é contada.

## API HTTP

### Endpoints

| Endpoint                                                                  | Sucesso       | Observação                                                                          |
| ------------------------------------------------------------------------- | ------------- | ----------------------------------------------------------------------------------- |
| `POST /wallets`                                                           | 201           | `{ id, playerId, balance, version }`. 409 se o jogador já tem carteira nessa moeda. |
| `GET /wallets/:walletId`                                                  | 200           | O mesmo corpo.                                                                      |
| `GET /wallets/:walletId/ledger?cursor=...&limit=50`                       | 200           | `{ walletId, items, nextCursor }`; `nextCursor` é `null` na última página.          |
| `POST /wallets/:walletId/reconciliation`                                  | 200           | 200 também quando há divergência (`consistent: false`).                             |
| `POST /wagering/transactions`                                             | 200, 202, 422 | Exige o header `Idempotency-Key`.                                                   |
| `GET /wagering/transactions/:transactionId`                               | 200           | Visão da transação.                                                                 |
| `GET /providers/:providerId/wagering/transactions/:externalTransactionId` | 200           | A mesma visão.                                                                      |
| `GET /health/live`, `GET /health/ready`                                   | 200 (503)     | Abertos; ver "Liveness e readiness separados".                                      |

O resultado de `POST /wagering/transactions` tem `transactionId`, `status`, `failureCode` (só em `REJECTED` e `FAILED`), `balance` e `idempotentReplay`. `balance` é o saldo **observado** quando o resultado foi decidido e é omitido quando não há (`PENDING_REFERENCE`, `PLAYER_MISMATCH`, `FAILED`). Um replay devolve o mesmo corpo e o mesmo status, com `idempotentReplay: true`; o replay de uma transação que estava em espera devolve o estado em que ela está agora. Os `GET` de transação devolvem a visão completa (ids, tipo, valor, referências, `status`, `failureCode`, `balance`, `attempts`, `nextAttemptAt`, `createdAt`, `processedAt`); campo ausente é omitido, nunca `null`, e `idempotencyKey` e `payloadHash` ficam de fora.

### Validação estrita

Todo corpo passa por um esquema `zod` estrito, e o que não cabe nele é 400 `INVALID_REQUEST` com `details` (campo e regra, nunca o valor recebido).

| Entrada                                                                                                  | Regra                                                                                                                           |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Campo desconhecido no corpo                                                                              | Recusado. Um `null` no lugar de um campo opcional também: ausente é a única forma.                                              |
| `providerId`, `externalTransactionId`, `playerId`, `roundId`, `gameId`, `referenceExternalTransactionId` | Texto de 1 a 100 caracteres, não em branco e que o PostgreSQL guarde igual (sem NUL nem surrogate isolado).                     |
| `walletId` no corpo                                                                                      | O mesmo texto. O formato de UUID não é conferido aqui: um id que não é UUID responde `WALLET_NOT_FOUND`, como nos repositórios. |
| `kind`                                                                                                   | `BET`, `WIN`, `LOSS`, `REFUND` ou `ROLLBACK`. `OPENING` é recusado (é interno).                                                 |
| `money`, `initialBalance`                                                                                | `{ amount, currency }` estrito, convertido por `Money.from` (exatamente 2 casas, sem sinal, moeda de 3 letras maiúsculas).      |
| `limit` do ledger                                                                                        | Inteiro de 1 a 200, padrão 50. Zero à esquerda e parâmetro de query desconhecido são recusados.                                 |
| `:walletId` e `:transactionId` no caminho                                                                | Qualquer texto; o que não é UUID canônico em minúsculas é 404, não 400.                                                         |
| `:providerId` e `:externalTransactionId` no caminho                                                      | De 1 a 100 caracteres armazenáveis; fora disso é 404.                                                                           |

**Por que recusar campo desconhecido.** Um campo com o nome errado (`referenceExternalTransactionID`) seria ignorado em silêncio e uma `WIN` passaria sem a referência que o provedor queria. Numa API de dinheiro, ignorar o que o cliente mandou é pior que recusar. Decisão nossa. As mensagens de validação são escritas por nós a partir do tipo do problema, e um nome de campo desconhecido só é ecoado quando tem a forma de um nome de campo, porque a chave vem do cliente. O corpo tem o limite padrão de 100 KB; acima disso, 413.

### `Idempotency-Key`

- É obrigatório e é a fonte da verdade (seção 9). Ausente ou vazio: 400 `IDEMPOTENCY_KEY_REQUIRED`.
- De 1 a 255 caracteres, não em branco, armazenável. O padrão recomendado pelo enunciado (`{providerId}:{externalTransactionId}`) cabe, mas não é imposto: qualquer key válida serve, e a mesma transação do provedor sob outra key é conflito (`EXTERNAL_TRANSACTION_ID_CONFLICT`).
- **Repetido é recusado** (400 `INVALID_REQUEST`, campo `Idempotency-Key`, "must be sent once"). O Node junta um header repetido numa única string separada por vírgula, o que transformaria duas keys em uma terceira sem aviso. O controller lê `headersDistinct`, que traz cada valor.
- **O prefixo `internal:` é reservado.** As keys das aberturas de carteira são `internal:opening:{walletId}`, e o `providerId` `internal` também é recusado. Um provedor não pode, nem por acidente, colidir com a identidade de uma abertura.
- O hash do payload que decide "replay ou conflito" está em "Hash do payload".

### A regra dos status

**4xx quer dizer que o desfecho está decidido: reenviar o mesmo pedido não muda nada. 5xx quer dizer que o servidor não chegou a um desfecho: reenviar com a mesma key é seguro.** É o que o provedor precisa para decidir, sem ler mensagem, se reenvia, corrige ou desiste (seção 9). Por ser regra de status, vale igual em todos os endpoints. A seção 9 deixa o mapeamento em aberto e só exige que as cinco situações (payload inválido, conflito de idempotência, rejeição por regra de negócio, aceite pendente e falha transitória) sejam distinguíveis; a tabela abaixo é decisão nossa. Uma exceção honesta: `404 WALLET_NOT_FOUND` num `POST /wagering/transactions` descreve o estado do mundo e não grava nada; reenviar o mesmo pedido depois de a carteira existir o aplica.

| Situação                                                        | Status                | `code` ou corpo                                                    | O que o provedor deve fazer                                                                   |
| --------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| Transação aplicada (nova ou replay), inclusive `LOSS`           | 200                   | resultado, `status: PROCESSED`                                     | Seguir.                                                                                       |
| Aceite com processamento pendente                               | 202                   | resultado, `status: PENDING_REFERENCE`, sem `balance`              | Aguardar e consultar pelo `GET`. Reenviar devolve o estado atual (replay).                    |
| Rejeição por regra de negócio                                   | 422                   | resultado, `status: REJECTED`, `failureCode`                       | Seguir a orientação do `failureCode` ("Códigos de falha"). Reenviar devolve a mesma rejeição. |
| Falha permanente registrada                                     | 422                   | resultado, `status: FAILED`, `failureCode: INFRASTRUCTURE_FAILURE` | Contatar o operador e enviar uma transação nova depois.                                       |
| Corpo inválido, campo desconhecido, regra do domínio            | 400                   | `INVALID_REQUEST` (com `details` quando há campo)                  | Corrigir. Reenviar igual dá o mesmo 400.                                                      |
| JSON malformado                                                 | 400                   | `MALFORMED_JSON`                                                   | Corrigir.                                                                                     |
| `Idempotency-Key` ausente ou vazio                              | 400                   | `IDEMPOTENCY_KEY_REQUIRED`                                         | Enviar a key.                                                                                 |
| `Idempotency-Key` repetido, longo, em branco ou com `internal:` | 400                   | `INVALID_REQUEST`                                                  | Corrigir.                                                                                     |
| Cursor inválido ou de outra carteira                            | 400                   | `INVALID_CURSOR`                                                   | Reiniciar a listagem sem cursor.                                                              |
| Mesma key com payload diferente                                 | 409                   | `IDEMPOTENCY_KEY_CONFLICT`                                         | Não reenviar com essa key. Uma operação nova precisa de key e `externalTransactionId` novos.  |
| Mesma transação do provedor sob outra key                       | 409                   | `EXTERNAL_TRANSACTION_ID_CONFLICT`                                 | Usar a key e o payload originais.                                                             |
| Carteira duplicada (jogador e moeda)                            | 409                   | `WALLET_ALREADY_EXISTS`                                            | Não abrir outra.                                                                              |
| Carteira inexistente ou id que não é UUID                       | 404                   | `WALLET_NOT_FOUND`                                                 | Corrigir o `walletId`. Nada foi gravado.                                                      |
| Transação inexistente, id malformado ou de outro provedor       | 404                   | `TRANSACTION_NOT_FOUND`                                            | Corrigir o id.                                                                                |
| Rota ou método inexistente                                      | 404                   | `ROUTE_NOT_FOUND`                                                  | Corrigir a chamada.                                                                           |
| Corpo acima de 100 KB                                           | 413                   | `PAYLOAD_TOO_LARGE`                                                | Reduzir o corpo.                                                                              |
| Sem identidade válida                                           | 401                   | `UNAUTHENTICATED`                                                  | Só ocorre com autenticação real (ver "Autenticação").                                         |
| Provedor do chamador diferente do pedido                        | 403                   | `PROVIDER_ACCESS_DENIED`                                           | Só ocorre com autenticação real.                                                              |
| Falha transitória de infraestrutura                             | 503, `Retry-After: 1` | `TEMPORARILY_UNAVAILABLE`                                          | Reenviar o mesmo pedido com a mesma key.                                                      |
| Erro inesperado                                                 | 500                   | `INTERNAL_ERROR`                                                   | Reenviar com a mesma key é seguro; se persistir, contatar o operador.                         |

**Por que cada escolha:**

- **200 e não 201 na aplicada.** O replay devolve o mesmo status do original, e um 201 num replay diria "criado agora". `POST /wallets` é 201 porque ali nunca há replay: o segundo pedido é 409.
- **202 na espera por referência.** O pedido foi aceito e gravado, mas ainda não tem resultado final. O provedor consulta depois.
- **422 na rejeição.** O corpo é bem formado e o pedido foi decidido contra ele. O provedor decide pelo status, sem abrir o corpo, que a operação não passou. A rejeição fica gravada, então reenviar não muda nada, o que é a definição de 4xx acima.
- **422 também em `FAILED`.** `FAILED` é terminal e gravado, como `REJECTED`; o campo `status` distingue os dois. Descartadas duas alternativas: manter 500, que daria orientações opostas ao mesmo status (o provedor que reenvia em 500 ficaria num laço diante de um resultado que nunca muda), e 424, que distingue o caso mas é obscuro e semanticamente impreciso. Quem grava `FAILED` é o worker de referências pendentes (ver "Worker de referências pendentes"); pela API ele aparece num replay ou numa consulta, e um teste cobre a resposta.
- **503 com `Retry-After` na transitória, e não 500.** É o sinal padrão de "tente de novo", e a regra dos status o promove a categoria própria. O 500 fica para o que não sabemos classificar. O corpo só diz `TEMPORARILY_UNAVAILABLE`; o motivo (trava, pool, conexão) vai para o log e a métrica, não para o cliente.
- **404 e não 403 para a transação de outro provedor.** Um 403 revelaria que o id existe. Em `GET /providers/:providerId/...`, o `providerId` está no próprio caminho e nada se revela, então um chamador de outro provedor recebe 403 (ver "Autenticação").
- **`WALLET_NOT_FOUND` é 404 e não rejeição.** Não há carteira para gravar a transação (chave estrangeira), então nada é registrado.

### Corpo de erro único

Todo erro, de todo endpoint, tem a mesma forma: `{ "code", "message", "details"?, "correlationId" }`. Um filtro global converte as exceções (validação, `InvalidCommandError`, falha transitória, erros de autenticação, `HttpException` do NestJS e qualquer outro erro) e os apresentadores (`present*`, funções puras testadas por unidade) convertem os desfechos de caso de uso em status e corpo. A separação é deliberada: um desfecho de negócio é um valor tipado, não uma exceção, e o caso de uso nunca precisa conhecer HTTP.

- **A mensagem nunca repete o que o cliente enviou.** O erro de JSON do leitor de corpo cita um trecho do corpo, então o filtro não usa a mensagem de nenhum erro do framework: um JSON malformado é sempre 400 `MALFORMED_JSON` com texto fixo, um corpo grande é 413 e uma `HttpException` desconhecida é 500 `INTERNAL_ERROR`. A única exceção cujo corpo sai como está é a do readiness, que carrega o relatório de `/health/ready` montado por nós.
- **Erros anteriores ao middleware de log.** Um JSON malformado, um corpo grande demais ou um caminho com percent-encoding quebrado falham antes do middleware de log. O filtro resolve o `correlationId`, devolve o header e escreve a linha `request completed` que o middleware não escreveria, sem `durationMs`.
- **Erros de servidor (5xx) são logados, os 4xx não** (a linha de requisição já registra o status). O que entra no log está em "Logs e métricas".

### Cursor do ledger

- **Formato.** `base64url({"w": "<walletId>", "v": <walletVersion>})`, onde `v` é a `walletVersion` do último item da página. É opaco para o cliente (que só o devolve) e `nextCursor` é `null` na última página.
- **Estável.** `walletVersion` só cresce e lançamentos nunca mudam, então a página já entregue continua igual quando chegam lançamentos novos, e o cursor aponta "depois da versão v" mesmo que a carteira receba movimentos entre uma página e outra. Um cursor por data não teria essa garantia (dois lançamentos podem ter o mesmo instante).
- **Amarrado à carteira.** O cursor leva o `walletId` (`w`). As versões são por carteira, então um cursor de uma carteira usado em outra pularia lançamentos em silêncio; por isso é 400 `INVALID_CURSOR`.
- **Limite e formas aceitas.** No máximo 128 caracteres (o maior que a API emite tem 87: um UUID de 36 caracteres e um inteiro seguro). Só é aceito o texto exato que a API emite: o decodificador recodifica o que leu e compara, porque o Buffer ignora bits sobrando e o JSON admite outras grafias do mesmo valor (`1.0`, `-0`, espaços, outra ordem de chaves). Qualquer outra forma é `INVALID_CURSOR`.
- **O caminho vale antes da query.** Um `:walletId` que nenhuma carteira pode ter é 404, qualquer que seja o cursor.

## Executor de transações: timeouts, pool e falhas transitórias

O `MikroOrmTransactionRunner` (ver "Estratégia transacional") é o ponto único por onde passa toda transação SQL, então é onde estão os limites de tempo, o pool e a tradução de falhas.

### Timeouts por transação

No primeiro statement de cada `run`, numa ida ao banco só: `SELECT set_config('lock_timeout', ?, true), set_config('statement_timeout', ?, true), set_config('idle_in_transaction_session_timeout', ?, true)`.

| Configuração                          | Valor | O que limita                                         |
| ------------------------------------- | ----- | ---------------------------------------------------- |
| `lock_timeout`                        | 5 s   | A espera por uma trava de linha (a da carteira).     |
| `statement_timeout`                   | 15 s  | A duração de um statement.                           |
| `idle_in_transaction_session_timeout` | 30 s  | Uma transação aberta e parada entre dois statements. |

- **Por que `set_config(..., true)`.** O terceiro argumento, `is_local`, limita a configuração à transação: ela some no `COMMIT` ou no `ROLLBACK` e nunca fica na conexão devolvida ao pool. Com `SET` simples, o valor de uma transação vazaria para a próxima que pegasse a mesma conexão (um teste confere que, depois do `run`, a mesma conexão volta aos valores da sessão). As migrations usam a mesma configuração do ORM, mas não o executor, e por isso não são afetadas.
- **Por que `statement_timeout` maior que `lock_timeout`.** Esperar uma trava é um statement em andamento. Se o limite do statement fosse o menor, uma espera longa por trava estouraria como `STATEMENT_TIMEOUT` e esconderia a causa. Com 5 s contra 15 s, a espera por trava falha como `LOCK_TIMEOUT`.
- **Por que esses números.** A trava de uma carteira é a fila das operações dela, e cada uma é curta (um punhado de statements); 5 s de espera só estoura se algo travou a carteira por engano. Os 30 s do `idle_in_transaction` derrubam uma transação esquecida aberta, que seguraria a trava e uma conexão. Os valores são nossos (o enunciado não os define) e são constantes do código, com um token de opções (`TRANSACTION_RUNNER_OPTIONS`) para os testes usarem valores menores. Não são variáveis de ambiente: todas as variáveis são obrigatórias, e acrescentar três mexeria em Compose, CI e exemplo de configuração sem ganho para quem avalia.
- **Zero seria "sem limite".** No PostgreSQL, 0 desliga o timeout, então o executor recusa (com `RangeError`) qualquer valor que não seja inteiro de pelo menos 1 ms.

### Pool de conexões

| Configuração                     | Valor | Onde                                                         |
| -------------------------------- | ----- | ------------------------------------------------------------ |
| Máximo de conexões por instância | 20    | `pool: { max: 20 }` na configuração do ORM                   |
| Espera por uma conexão do pool   | 5 s   | `connectionTimeoutMillis: 5000`, repassado ao `Pool` do `pg` |

Três instâncias somam 60 conexões, abaixo dos 100 de `max_connections` que o PostgreSQL traz por padrão (o Compose não o altera): o desafio exige correção com três ou mais instâncias (seção 8), e o pool não pode esgotar o banco. O mesmo `connectionTimeoutMillis` limita a 5 s o handshake de uma conexão nova. Dentro de `run`, o primeiro estouro sai como `POOL_EXHAUSTED` e o segundo como `CONNECTION`. A espera é curta de propósito: uma carteira muito disputada segura uma conexão por operação enquanto espera a trava, e falhar rápido com 503 é melhor que empilhar requisições esperando (ver "Limitações conhecidas"). A configuração também fixa `ensureDatabase: false`: o MikroORM 7 cria sozinho um banco que não existe, e um `DATABASE_NAME` errado em produção deve falhar, não criar um banco vazio.

### Consulta sem resposta

Os três timeouts do PostgreSQL são aplicados pelo servidor. Se o servidor ou a rede ficam em silêncio sem fechar a conexão (um congelamento, um cabo solto), nenhum deles dispara, e quem espera a resposta esperaria sem fim. Por isso a configuração do ORM passa três opções ao `Pool` do `pg`, em `driverOptions` (`src/database/mikro-orm.config.ts`), além da classe do cliente que o pool usa (ver adiante):

| Opção                         | Valor  | O que faz                                                                                                                 |
| ----------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------- |
| `query_timeout`               | 20 s   | O cliente desiste de uma consulta sem resposta e a falha com `Query read timeout`.                                        |
| `keepAlive`                   | ligado | Liga o TCP keepalive nas conexões do pool.                                                                                |
| `keepAliveInitialDelayMillis` | 10 s   | O tempo de ociosidade antes da primeira sondagem do keepalive, para uma conexão parada que a rede derrubou ser percebida. |

O prazo de 20 s fica acima dos 15 s do `statement_timeout`, de modo que um statement lento ainda falha no servidor, como `STATEMENT_TIMEOUT`, antes de o cliente desistir. Os valores valem para toda consulta, inclusive as das migrations, que usam a mesma configuração. O erro do prazo é classificado como transitório (`CONNECTION`, código `QUERY_TIMEOUT`; ver a tabela abaixo), então a API responde 503 e o consumidor faz `retry` em vez de ficar pendurado.

O `pg` falha a consulta que estourou o prazo, mas mantém a conexão aberta, e o pool a entregaria, muda, ao chamador seguinte, de novo e de novo, até o sistema fechar o socket. Por isso `driverOptions.Client` aponta para `TimeoutClosingClient` (`src/database/timeout-closing-client.ts`), uma subclasse do `Client` do `pg`: quando `query()` falha com a mensagem exata `Query read timeout`, ela chama `end()` na conexão, que a marca como encerrada, e o pool a descarta e abre outra para o próximo chamador. Só a forma de promessa de `query()` é coberta, a que o kysely (a camada de consultas do MikroORM) usa; uma consulta com callback ou submetível passa sem mudança. Por isso o `pg` é uma dependência direta (`package.json`, versão fixada), com uma declaração de tipos mínima em `src/database/pg.d.ts`, que traz só a parte do `Client` que o código usa.

O que isso custa, medido com um proxy TCP que congela o tráfego: uma transação presa falha em cerca de **um** prazo (20 s). O `ROLLBACK` que `run` envia em seguida na mesma conexão falha na hora, porque a conexão já foi fechada, e não espera outro prazo. Os 20 s ficam abaixo da visibilidade da fila (30 s) e do `stop_grace_period` do Compose (30 s), então a mensagem não volta à fila antes de a transação falhar. Depois de um failover que não envia reset, as conexões paradas do pool ficam todas mortas, e cada uma custa a um chamador no máximo um prazo: ao falhar, é fechada e substituída, e o pool se cura sozinho. Como a conexão é fechada, um `BEGIN` que estourou o prazo não deixa uma transação aberta na sessão do servidor. O que sobra de custo está em "Limitações conhecidas".

### Classificação de falhas transitórias

`classifyTransientFailure(error)` (função pura em `src/database/transient-failures.ts`) diz se uma retentativa com o mesmo pedido pode dar certo. Lê o campo `code`, que o erro do driver traz, embrulhado ou não pelo MikroORM, e que um `PersistenceError` e um erro de socket do Node também têm:

| Origem                                                                                                                                                                      | Motivo (`reason`)                    |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| SQLSTATE `40P01`                                                                                                                                                            | `DEADLOCK`                           |
| SQLSTATE `40001`                                                                                                                                                            | `SERIALIZATION_FAILURE`              |
| SQLSTATE `55P03`                                                                                                                                                            | `LOCK_TIMEOUT`                       |
| SQLSTATE `57014`                                                                                                                                                            | `STATEMENT_TIMEOUT`                  |
| SQLSTATE `25P03`                                                                                                                                                            | `IDLE_IN_TRANSACTION_TIMEOUT`        |
| SQLSTATE `57P01`, `57P02`, `57P03`                                                                                                                                          | `DATABASE_UNAVAILABLE`               |
| SQLSTATE `53300`                                                                                                                                                            | `TOO_MANY_CONNECTIONS`               |
| SQLSTATE da classe `08` e códigos do Node (`ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EPIPE`, `ENOTFOUND`, `EAI_AGAIN`, `EHOSTUNREACH`, `ENETUNREACH`)                     | `CONNECTION`                         |
| Mensagem exata `timeout exceeded when trying to connect` (o `pg` não envia código)                                                                                          | `POOL_EXHAUSTED`                     |
| Mensagens exatas `Connection terminated due to connection timeout`, `Connection terminated unexpectedly` e `Client has encountered a connection error and is not queryable` | `CONNECTION`                         |
| Mensagem exata `Query read timeout` (o `pg` a produz quando a consulta passa de `query_timeout`; sem código)                                                                | `CONNECTION`, código `QUERY_TIMEOUT` |

Os erros sem código só são reconhecidos pela mensagem **exata** da biblioteca (versões do `pg` e do `pg-pool` fixadas), nunca por expressão ampla: um erro que por acaso contivesse a palavra "timeout" não pode ser tomado por falha transitória. Erros de domínio nunca são transitórios, e um erro de integridade (como `23505`) também não.

No `catch` de `run`, uma falha transitória sai como `TransientFailureError(reason, code)`, que carrega o motivo e o código mas nunca a mensagem do driver (que repete valores da linha); qualquer outro erro de driver vira `PersistenceError`; erros de domínio e tipados saem intactos. A API converte `TransientFailureError` em 503 e conta `transient_failures_total` por `reason`, o que dá a visibilidade de conflitos de trava pedida pela seção 12 (`LOCK_TIMEOUT`). Se a falha acontecer durante o `COMMIT`, o resultado pode ser incerto; reenviar o mesmo pedido com a mesma key continua seguro, porque um pedido que chegou a confirmar volta como replay.

### Sem retry automático no servidor

O servidor **não** repete sozinho uma operação que falhou por deadlock, timeout ou conexão. Decisão nossa, por três motivos:

1. A ordem de statements e a trava por carteira existem para que não haja deadlock. Um deadlock é sinal de bug, e repeti-lo em silêncio o esconderia.
2. A operação foi desfeita inteira (ou voltará como replay, se confirmou). Quem reenvia é o cliente, com a mesma `Idempotency-Key`, e isso é seguro por construção: é o que a idempotência garante.
3. Um retry no servidor segura a conexão do pool e a requisição por mais tempo justamente quando o banco está sob pressão, e várias instâncias repetindo ao mesmo tempo agravam a sobrecarga.

A alternativa, retry limitado com backoff dentro do executor, esconderia a causa e esticaria a latência de quem já está esperando. O custo da escolha é que o provedor precisa reenviar em 503, o que a regra dos status e o `Retry-After` pedem de forma explícita.

## Mensageria

Esta seção descreve o que cerca a fila: quem consome `wager-transactions.fifo`, quem publica a outbox, quem reprocessa as transações que esperam uma referência e o que cada um faz quando algo falha. Ela atende as seções 3, 10 e 11 do enunciado e, da 7.1, o worker e o limite de tentativas. O caso de uso que aplica a transação é o mesmo da API (ver "Casos de uso"): a fila só troca a porta de entrada.

### Quatro papéis em toda instância

Toda instância roda os quatro papéis: a API HTTP, o consumidor da fila de transações, o publisher da outbox e o worker de referências pendentes. É a mesma imagem e o mesmo comando, sem variável que escolha o papel. O `WorkersModule` (`src/workers/workers.module.ts`) inicia os três de segundo plano quando a aplicação sobe e os para quando ela encerra (ver "Encerramento: `SIGTERM`").

A restrição 8 da seção 5 pede correção com várias instâncias, então cada papel precisa ser seguro com várias cópias ao mesmo tempo, e a garantia está no banco, não na memória do processo:

| Papel                 | O que impede trabalho duplicado entre instâncias                                                                                                |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Consumidor            | A chave primária da inbox, `(consumer_name, message_id)`, e a trava da carteira.                                                                |
| Publisher da outbox   | `claimDue` com `FOR UPDATE SKIP LOCKED`: cada instância reivindica linhas diferentes.                                                           |
| Worker de referências | A trava da carteira e a releitura da transação sob a trava: quem chega depois encontra a transação já decidida, ou ainda não vencida, e a pula. |

"Três instâncias" passa a ser "três cópias idênticas", o que se explica numa frase. **Alternativa descartada:** um papel por variável de ambiente (instâncias só de API, outras só de consumidor). Daria mais configuração e mais combinações para testar, sem ganho de correção; só serviria para escalar os papéis separadamente, uma preocupação de produção. Continua barato fazer isso depois: cada papel é um provider próprio e tem uma chave `enabled` (hoje usada pelos testes). O Compose continua com um único serviço `app`.

### Configuração dos workers

Só uma variável é nova: `SQS_EVENTS_QUEUE_NAME` (`wager-events.fifo`), o nome da fila para onde o publisher envia os eventos. É variável, e não constante, porque os outros dois nomes de fila já são variáveis e porque os testes de integração criam filas próprias por arquivo. `SQS_MAX_RECEIVE_COUNT` passou de 5 para 10 (ver "Limite de tentativas e backoff").

Nada mais virou variável. Intervalos, lotes e prazos são constantes de `src/workers/workers.options.ts` (`DEFAULT_WORKERS_OPTIONS`), com um token de opções (`WORKERS_OPTIONS`) para os testes usarem outros valores, o mesmo padrão dos timeouts do executor. Todas as variáveis são obrigatórias, e acrescentar meia dúzia mexeria em Compose, CI e exemplo de configuração sem ganho para quem avalia.

| Constante                            | Valor  | Por quê                                                                                                                                      |
| ------------------------------------ | ------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Consumidor: `waitTimeSeconds`        | 5 s    | A espera de um recebimento (long poll). Fica abaixo do prazo de 10 s das chamadas ao SQS e limita a espera do encerramento.                  |
| Consumidor: `maxMessages`            | 10     | O máximo que o SQS entrega por recebimento. Com os grupos em paralelo, são no máximo 10 tratamentos simultâneos, 10 das 20 conexões do pool. |
| Consumidor: `drainTimeoutMs`         | 10 s   | Quanto as mensagens em andamento podem levar depois do `SIGTERM`, antes de serem devolvidas à fila.                                          |
| Publisher: `batchSize`               | 10     | O tamanho de um `SendMessageBatch`, o máximo do SQS.                                                                                         |
| Publisher: `idleDelayMs`             | 500 ms | A pausa depois de uma passada que não trouxe um lote cheio. Com um lote cheio, a passada seguinte começa na hora.                            |
| Worker de referências: `batchSize`   | 20     | Quantas transações vencidas uma passada examina.                                                                                             |
| Worker de referências: `idleDelayMs` | 1 s    | A granularidade da primeira tentativa do domínio, que é 1 s depois de a transação entrar em espera.                                          |
| Worker de referências: `maxAttempts` | 10     | O limite de tentativas (ver "Worker de referências pendentes").                                                                              |
| `stopTimeoutMs`                      | 10 s   | Quanto o publisher e o worker de referências podem levar para terminar a passada em andamento quando a aplicação encerra.                    |
| `maxFailureDelayMs`                  | 30 s   | O teto da pausa depois de passadas seguidas que falharam.                                                                                    |

**Uma passada que falha não derruba o worker.** O laço (`PollingLoop`, em `src/platform/polling-loop.ts`, e o laço próprio do consumidor) registra `worker pass failed` e espera `min(backoff(n), 30 s)`, com `n` o número de falhas seguidas (a curva é a de "Inbox e outbox"); uma passada que dá certo zera a contagem. A passada do worker de referências que tinha candidatas e não registrou nenhuma também conta como falha (ver "Worker de referências pendentes"). O teto de 30 s faz o worker voltar no máximo meio minuto depois de a dependência voltar. Com o PostgreSQL ou o SQS fora na subida, a aplicação sobe do mesmo jeito (o readiness fica em 503) e os workers tentam de novo sozinhos.

**Os workers não entram no readiness.** Eles nunca morrem (logam e tentam de novo), e uma dependência fora já aparece no readiness. Tirar uma instância de circulação por um problema do laço não ajudaria, porque o laço se recupera sozinho. O custo é que um laço preso numa chamada que não retorna não aparece no readiness; os prazos por chamada (ver "Cliente SQS e prazo das chamadas") existem para que isso não aconteça. Decisão nossa.

### As três filas

| Fila                          | Variável                | Atributos                                                                                                                                     |
| ----------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `wager-transactions.fifo`     | `SQS_WAGER_QUEUE_NAME`  | FIFO, sem deduplicação por conteúdo, visibilidade de 30 s e `RedrivePolicy` para a DLQ com `maxReceiveCount` igual a `SQS_MAX_RECEIVE_COUNT`. |
| `wager-transactions-dlq.fifo` | `SQS_WAGER_DLQ_NAME`    | FIFO, sem deduplicação por conteúdo, visibilidade de 30 s.                                                                                    |
| `wager-events.fifo`           | `SQS_EVENTS_QUEUE_NAME` | FIFO, sem deduplicação por conteúdo, visibilidade de 30 s, sem redrive: o consumidor dos eventos é externo a este serviço.                    |

Os três nomes precisam ser diferentes: a configuração que repete um deles não sobe (ver "Configuração validada na subida"). `bun run sqs:bootstrap` (que o `setup` roda) cria as três filas, ou converge os atributos das que já existem, e recusa um nome que não termina em `.fifo`. A deduplicação por conteúdo fica desligada porque todo envio leva um `MessageDeduplicationId` explícito (o do produtor, o `eventId`, o id da mensagem de origem). O readiness confere as três (ver "Liveness e readiness separados").

### Cliente SQS e prazo das chamadas

O `requestTimeout` de 10 s que o cliente tinha desde a fundação **não limitava nada**. No `@smithy/node-http-handler` instalado (4.14.2), sem a opção `throwOnRequestTimeout` um pedido que passa do prazo só gera um aviso (`console.warn`, fora do log JSON) e continua. O cliente agora liga `throwOnRequestTimeout: true`, e o estouro vira um `TimeoutError` (código `ETIMEDOUT`).

Isso ainda não é um prazo por chamada: o SDK repete a chamada por padrão (até 3 tentativas), e o prazo vale para cada tentativa. Por isso toda chamada dos workers e da ferramenta de demonstração passa `AbortSignal.timeout(...)` no `abortSignal`, que limita o total, repetições incluídas: `SQS_CALL_TIMEOUT_MS` (10 s) para `GetQueueUrl`, envio, exclusão e troca de visibilidade, e `waitTimeSeconds + 5` (10 s) para o recebimento. As repetições do SDK continuam ligadas: um envio repetido leva o mesmo `MessageDeduplicationId`, e a fila o descarta. `QueueUrls` descobre cada URL uma vez, com `GetQueueUrl`, compartilha a consulta entre chamadas simultâneas e não guarda uma consulta que falhou.

### Consumidor

#### Mensagem e validação

O corpo é o da seção 10: `messageId`, `type`, `occurredAt` e `data`. O consumidor o valida com as mesmas regras do corpo HTTP (o esquema da mensagem estende o de `POST /wagering/transactions`): a seção 2 trata a fila como canal interno confiável, mas a identidade e o payload continuam sujeitos às mesmas validações de domínio, e um campo em branco que passasse viraria um erro de programação no hash, não um erro de entrada. O esquema é estrito nos dois níveis: campo desconhecido, ou `null` no lugar de um campo, é recusado.

| Campo        | Regra                                                                                                                                                                                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `messageId`  | Texto de 1 a 255 caracteres, não em branco e armazenável (a coluna `message_id` é `varchar(255)`).                                                                                                                                                     |
| `type`       | Exatamente `WagerTransactionRequested`.                                                                                                                                                                                                                |
| `occurredAt` | ISO-8601, com `Z` ou com deslocamento. É validado e não é usado: não entra no hash nem em nenhuma decisão.                                                                                                                                             |
| `data`       | As regras do corpo de `POST /wagering/transactions` (ver "Validação estrita") e mais `idempotencyKey`, obrigatória, com as regras do header (1 a 255 caracteres, sem o prefixo `internal:`). Na fila ela é a fonte da verdade, como o header é na API. |

O que é metadado de transporte (o `correlationId`) vai nos atributos da mensagem, e não no corpo. Um corpo que não é JSON, ou um envelope inválido, vai para a DLQ como `INVALID_MESSAGE`, com um detalhe do tipo `campo: regra` (nunca o valor), limitado aos 20 primeiros problemas e seguido de `; and N more` com a quantidade dos que ficaram de fora (um envelope com milhares de campos desconhecidos não faz o log nem a DLQ crescerem), e sem `messageId`, porque não se pode confiar no id de uma mensagem inválida. O caso de uso repete a conferência dos campos de texto (ver "Casos de uso"), então não depende do esquema.

Para reaproveitar o esquema, a camada `wagering/messaging` pode importar dois arquivos da HTTP e nenhum outro: `src/http/validation.ts` e `src/wagering/http/wager-transaction.schemas.ts`. **Alternativa descartada:** mover os esquemas para uma pasta neutra importada pela HTTP e pela fila. O nome ficaria mais limpo, mas mexeria em arquivos e testes da HTTP sem mudar o comportamento.

#### A inbox e o `messageId` do corpo

A chave da inbox é `(consumerName, messageId)`, com `consumerName` fixo, `wager-transactions-consumer` (a constante `WAGER_TRANSACTIONS_CONSUMER`), o mesmo em todas as instâncias: a deduplicação entre instâncias depende disso. O `messageId` é o **do corpo**, e não o `MessageId` do SQS.

Por quê: a seção 10 manda deduplicar por `(consumerName, messageId)`, e o `messageId` do corpo é a identidade da mensagem para o produtor, que sobrevive a um reenvio dele. Um `SendMessage` novo depois de uma queda do produtor ganha outro `MessageId` do SQS, e a deduplicação do próprio SQS vale só numa janela curta. O `MessageId` do SQS é estável apenas entre as entregas repetidas do mesmo envio; ele aparece nos logs como `brokerMessageId` e é o id de deduplicação da cópia na DLQ. **Alternativa descartada:** usar o `MessageId` do SQS, que deixaria passar o reenvio do produtor até a idempotency key. A key seguraria o efeito, mas não é isso que a seção 10 pede da inbox.

A inbox é o primeiro statement da transação SQL do caso de uso (ver "Ordem obrigatória dos statements"). Quando a linha já existe, a transação que a gravou já confirmou (o `ON CONFLICT DO NOTHING` espera por ela), e o caso de uso decide pelo estado dela:

| Linha existente                                                          | Resultado                             | Disposição            |
| ------------------------------------------------------------------------ | ------------------------------------- | --------------------- |
| Mesmo hash do payload e `processed_at` preenchido                        | `DUPLICATE_DELIVERY`, nada é gravado  | ack                   |
| Hash do payload diferente                                                | `MESSAGE_ID_CONFLICT`, nada é gravado | DLQ                   |
| Mesmo hash e `processed_at` vazio (uma entrega anterior não teve efeito) | A entrega é avaliada de novo (\*)     | a que a avaliação der |

(\*) Cópias da mesma mensagem que chegam juntas e encontram a linha sem `processed_at` passam todas pela conferência e se enfileiram na trava da carteira. Por isso o caso de uso relê a linha da inbox **logo depois da trava**: se a cópia da frente já gravou o efeito e confirmou, a leitura sob a trava a vê processada e a entrega responde `DUPLICATE_DELIVERY`, sem gravar nada. Sem a releitura, a cópia de trás chegaria ao `markProcessed` (que só atualiza uma linha ainda sem `processed_at`), não afetaria nenhuma linha e sairia como `ConcurrentModificationError`, ou seja, um `retry` espúrio.

**`processed_at` quer dizer "o efeito desta mensagem está gravado".** Só é preenchido quando o desfecho é `RESULT` (transação nova ou replay). `IDEMPOTENCY_CONFLICT`, `EXTERNAL_TRANSACTION_CONFLICT` e `WALLET_NOT_FOUND` confirmam a linha da inbox sem `processed_at`. Esses três desfechos vão para a DLQ; se a inbox os marcasse como processados, uma queda entre o commit e o envio à DLQ faria a entrega repetida sair como `DUPLICATE_DELIVERY` e receber ack, sem a mensagem nunca chegar à DLQ. Com a linha sem `processed_at`, a entrega repetida avalia de novo, chega ao mesmo desfecho (é determinístico) e vai para a DLQ.

**`MESSAGE_ID_CONFLICT`.** O mesmo `messageId` com outro payload é erro do produtor (ele reutilizou um id) e é permanente. Tratar como duplicata e dar ack apagaria em silêncio uma mensagem diferente; foi a alternativa descartada. O hash comparado é o `payloadHash` dos campos de negócio, o mesmo da API (ver "Hash do payload"): `idempotencyKey`, `occurredAt` e `type` não entram, então o mesmo `messageId` com os mesmos campos de negócio e outra key conta como a mesma mensagem. O custo é um `SELECT` a mais, só no caminho de uma entrega repetida.

#### `correlationId` e `causationId`

O `correlationId` é o atributo de mensagem `correlationId`, se passar pela mesma regra do header HTTP (`^[A-Za-z0-9._:-]{1,128}$`, contra injeção de linha de log); do contrário, é um UUID novo. O consumidor trata e dispõe cada mensagem dentro desse contexto, então toda linha de log dela, inclusive a do caso de uso, sai com o `correlationId`. O `causationId` é o `messageId` do corpo: o que causou esta execução. Os dois vão para os eventos da outbox pelo contexto do caso de uso.

#### Recebimento

- **Long poll e lote.** `ReceiveMessage` com `MaxNumberOfMessages` 10 e `WaitTimeSeconds` 5, pedindo `ApproximateReceiveCount`, `MessageGroupId` e o atributo `correlationId`. A chamada tem prazo de 10 s.
- **Grupos em paralelo, mensagens do grupo em ordem.** O consumidor agrupa o lote por `MessageGroupId`: os grupos andam em paralelo, e as mensagens de um grupo, uma depois da outra, na ordem recebida. O recebimento seguinte só começa quando o lote inteiro terminou, mesmo que um grupo tenha falhado. O teste do emulador confere que, enquanto uma mensagem de um grupo está em processamento, o SQS não entrega a seguinte do mesmo grupo, mas entrega a de outro.
- **Um `RETRY` segura o grupo.** Depois de um `RETRY`, ou de uma cópia à DLQ que não pôde ser enviada (que recebe o backoff de um retry, ver "DLQ explícita e redrive do SQS"), o resto do grupo que já estava no lote é devolvido na hora (visibilidade 0). O grupo volta inteiro, na ordem original, quando a mensagem que falhou volta. Sem isso, as seguintes seriam aplicadas antes da que falhou. Depois de um `ACK` ou de um `DEAD_LETTER`, o grupo segue para a próxima mensagem.
- **O grupo é escolha do produtor.** O recomendado é `walletId`, a unidade de concorrência da seção 8; é o que a ferramenta de demonstração e o publisher usam. O consumidor não depende do grupo para a correção: a seção 8 trata a ordem do broker como otimização, e a garantia é a trava da carteira mais a inbox.
- **Visibilidade: a da fila, 30 s, sem renovar.** O tratamento leva milissegundos, e os limites do executor (5 s de espera por trava, 15 s por statement) cortam as esperas longas. Se a visibilidade vencer no meio do tratamento, outro consumidor pode receber a mesma mensagem, e o insert dele na inbox espera a primeira transação terminar: sai como `DUPLICATE_DELIVERY` (ou avalia de novo, se a primeira terminou sem efeito). **Alternativa descartada:** estender a visibilidade enquanto trata, uma complexidade a mais para um caso que a inbox já cobre.

#### Classificação de cada desfecho

A regra, numa frase: **ack quando o desfecho está gravado no banco (transação e evento) ou a mensagem já foi tratada; DLQ quando a mensagem nunca poderá ser aplicada como está e nada a registrou como transação (precisa de uma pessoa); retry quando tentar de novo pode dar certo.** A seção 10 pede essa distinção entre negócio (terminal, ack), transitório (retry com backoff) e permanente (DLQ).

| Resultado do tratamento                                                                       | Disposição | `reason`                                                      | Por quê                                                                                                                 |
| --------------------------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `RESULT` com `PROCESSED` (transação nova ou replay)                                           | ack        | `PROCESSED`                                                   | Aplicada, com evento na outbox.                                                                                         |
| `RESULT` com `REJECTED`, qualquer `failureCode`                                               | ack        | `REJECTED`                                                    | Erro de negócio é terminal e recebe ack (seção 10). Fica gravada com o `failureCode` e o evento de rejeição.            |
| `RESULT` com `PENDING_REFERENCE`                                                              | ack        | `PENDING_REFERENCE`                                           | Gravada; o worker de referências assume.                                                                                |
| `RESULT` com `FAILED` (só num replay)                                                         | ack        | `FAILED`                                                      | Terminal e gravada.                                                                                                     |
| `DUPLICATE_DELIVERY`                                                                          | ack        | `DUPLICATE_DELIVERY`                                          | Entrega repetida, sem efeito.                                                                                           |
| `IDEMPOTENCY_CONFLICT`                                                                        | DLQ        | `IDEMPOTENCY_CONFLICT`                                        | Permanente: a key pertence a outro payload. Nada gravado como transação.                                                |
| `EXTERNAL_TRANSACTION_CONFLICT`                                                               | DLQ        | `EXTERNAL_TRANSACTION_CONFLICT`                               | Permanente: a transação do provedor chegou com outra key.                                                               |
| `WALLET_NOT_FOUND`                                                                            | DLQ        | `WALLET_NOT_FOUND`                                            | Permanente: o id da carteira é gerado por nós e não passa a existir depois.                                             |
| `MESSAGE_ID_CONFLICT`                                                                         | DLQ        | `MESSAGE_ID_CONFLICT`                                         | Permanente: o produtor reutilizou o `messageId`.                                                                        |
| Corpo que não é JSON, ou envelope inválido                                                    | DLQ        | `INVALID_MESSAGE`                                             | Permanente. O detalhe traz campos e regras, nunca valores.                                                              |
| `InvalidCommandError` (o domínio recusou o comando)                                           | DLQ        | `INVALID_COMMAND`                                             | Permanente. O detalhe é a mensagem do erro de domínio, que nunca repete valores da entrada.                             |
| `TransientFailureError`                                                                       | retry      | o `reason` dela (`LOCK_TIMEOUT`, `CONNECTION`, `DEADLOCK`...) | Transitório (ver "Classificação de falhas transitórias").                                                               |
| `PersistenceError` com SQLSTATE da classe 22 ou 23                                            | DLQ        | `PERSISTENCE_ERROR`                                           | Erro de dado ou de integridade se repete igual. O detalhe é `code X, constraint Y`.                                     |
| `PersistenceError` de outra classe                                                            | retry      | `PERSISTENCE_ERROR`                                           | Pode passar. O detalhe é só o código e a constraint.                                                                    |
| Qualquer outro erro (inclusive `DomainError` e erro de programação), ou um tratador que lança | retry      | `UNEXPECTED_ERROR`                                            | Desconhecido: tenta até o limite e então vai para a DLQ. O detalhe é o nome do erro.                                    |
| `retry` no recebimento de número igual ao limite                                              | DLQ        | `RETRIES_EXHAUSTED`                                           | O limite de tentativas antes da DLQ (seção 10). O detalhe é o `reason` da última tentativa, e o detalhe dela se houver. |

**Por que conflito e carteira inexistente vão para a DLQ e não recebem ack.** Na API eles respondem 409 e 404 a quem chamou. Na fila não há a quem responder, nada fica gravado como transação e nenhum evento sai. A DLQ é o único canal de volta. **Alternativa descartada:** ack com log e métrica, que é mais simples, mas o provedor nunca saberia.

Quando o erro é do banco ou de programação (`PERSISTENCE_ERROR` e `UNEXPECTED_ERROR`), a disposição guarda só um código. Por isso o tratador escreve a linha `queue message handler failed` (nível `error`) com o nome do erro, o código e as linhas `at` da pilha, nunca a mensagem. Sem ela, um erro de programação na fila não deixaria rastro de onde aconteceu. O consumidor escreve a mesma linha, sem o `messageId`, quando o próprio tratador lança (o que o tratador não deveria fazer, já que devolve uma disposição): a disposição `UNEXPECTED_ERROR` guarda só o nome do erro, e sem essa linha a pilha se perderia. Os dois caminhos não se duplicam, porque o tratador devolve a disposição em vez de lançar. **O `detail` é limitado.** O tratador corta o `detail` de qualquer disposição que não seja `ACK` em 1024 caracteres (`DEAD_LETTER_DETAIL_MAX_LENGTH`, o mesmo limite do atributo da DLQ, sem partir um par substituto), e o consumidor faz o mesmo com o de `RETRIES_EXHAUSTED`, que junta o motivo e o detalhe da última tentativa. Assim o `detail` do log da mensagem e o atributo da DLQ ficam dentro do mesmo limite (o `detail` de um tratador que lança é só o nome do erro, e o atributo é cortado de qualquer forma). Uma falha transitória incrementa `transient_failures_total`, como na API, e o consumidor conta o `retry` em `queue_message_retries_total`.

#### Limite de tentativas e backoff

O limite é `SQS_MAX_RECEIVE_COUNT`, o mesmo número para o envio explícito à DLQ e para a `RedrivePolicy` da fila. O valor é 10 no Compose, no `.env.example` e no CI (o schema aceita de 1 a 1000).

O backoff de um `retry` é uma troca de visibilidade (`ChangeMessageVisibility`) para `ceil(backoff(receiveCount) / 1000)` segundos, com a mesma função `exponentialBackoffMs` do domínio e teto de 300 s. No recebimento de número igual ao limite, um `retry` vira envio explícito à DLQ com `RETRIES_EXHAUSTED`:

| Recebimento (`ApproximateReceiveCount`) | 1   | 2   | 3   | 4   | 5    | 6    | 7    | 8     | 9     | 10                         |
| --------------------------------------- | --- | --- | --- | --- | ---- | ---- | ---- | ----- | ----- | -------------------------- |
| Se der `retry`, volta depois de         | 1 s | 2 s | 4 s | 8 s | 16 s | 32 s | 64 s | 128 s | 256 s | vai para a DLQ, sem voltar |

A mesma curva vale para a mensagem cujo envio à DLQ falhou (ver "DLQ explícita e redrive do SQS"). Do primeiro recebimento até a DLQ são 1 + 2 + ... + 256 = 511 s, cerca de 8,5 minutos, mais o tempo de tratamento.

**Por que 10 e não 5.** A seção 3 diz que o PostgreSQL e o SQS podem ficar temporariamente indisponíveis. Com 5, a mensagem iria para a DLQ em 15 s (1 + 2 + 4 + 8), menos do que um reinício do PostgreSQL leva. Com 10, o serviço aguenta cerca de 8,5 minutos de queda. Acima disso, o grupo da carteira ficaria parado tempo demais, e a DLQ é o lugar certo para a mensagem esperar uma pessoa. O limite de tentativas do worker de referências (cerca de 18,5 minutos) é maior que essa janela de propósito: uma `BET` ainda em retry na fila ainda tem tempo de ser aplicada antes de o `REFUND` que espera por ela ser rejeitado.

#### DLQ explícita e redrive do SQS

São dois mecanismos, para casos diferentes:

- **Envio explícito à DLQ**, para tudo o que o consumidor consegue classificar: o permanente, na hora, e o transitório, no limite. A cópia leva o motivo, e o grupo FIFO é liberado na hora. Só com o redrive do SQS, uma mensagem envenenada seguraria o grupo da carteira por (limite × visibilidade).
- **Redrive do SQS** (`maxReceiveCount` da fila) como rede de proteção, só para o que o consumidor não consegue classificar: o processo morre durante o tratamento toda vez, ou a exclusão e a troca de visibilidade falham sempre. A cópia que o SQS move mantém corpo, grupo e atributos, e não tem motivo. O redrive acontece numa tentativa de recebimento, então o consumidor continua lendo a fila de origem.

A ordem do envio explícito é: `SendMessage` na DLQ e só depois `DeleteMessage` na origem. Se o envio falhar, a mensagem não é excluída: o consumidor loga `queue call failed` (`operation: SendMessage`), conta `queue_message_retries_total{reason="DEAD_LETTER_SEND_FAILED"}` e troca a visibilidade da mensagem (`ChangeMessageVisibility`) pelo mesmo backoff de um retry, `retryVisibilitySeconds(receiveCount)`. O resto do grupo que estava no lote é devolvido na hora (visibilidade 0), então o grupo volta inteiro e na ordem quando o backoff termina. Sem o backoff, a mensagem voltaria na hora e o grupo giraria sobre ela, recebimento após recebimento. A inbox impede efeito duplo, e conflito e carteira inexistente avaliam de novo porque a linha deles ficou sem `processed_at`. Um teste de integração, com um proxy em que o `SendMessage` da DLQ falha, confere o backoff (1 s, depois 2 s), a mensagem de trás sem ser avaliada, e a ordem mantida quando o envio volta a passar.

**A limitação que sobra.** No SQS FIFO, as mensagens atrás de uma que falha repetidamente são recebidas e liberadas junto com ela a cada tentativa, e acumulam `ApproximateReceiveCount` sem terem sido avaliadas; como o grupo é a carteira, elas compartilham o destino da mensagem da frente. Isso só chega a importar se o envio explícito à DLQ falhar durante toda a janela de tentativas (cerca de 8,5 minutos com 10 recebimentos): então o redrive do SQS leva à DLQ a mensagem da frente e as de trás, sem motivo e, no caso das de trás, sem avaliação. Nada se perde: elas ficam na DLQ com corpo, grupo e atributos, prontas para o redrive. Esse acúmulo de recebimentos é a contagem do SQS, e não foi observado na AWS (ver "Limitações conhecidas").

O que vai para a DLQ: o corpo original, sem alteração (para poder ser reenviado depois de corrigido); `MessageGroupId` igual ao da mensagem de origem; `MessageDeduplicationId` igual ao `MessageId` do SQS de origem, então dois envios da mesma entrega viram uma cópia só. O corpo vai porque é a própria mensagem, numa fila do mesmo nível de confiança; a regra da seção 12 é para logs, e nenhum log leva o corpo. Os atributos (`src/messaging/sqs/dead-letter.ts`):

| Atributo           | Tipo             | Conteúdo                                                                                                                                                                                                                                                                                                                                             |
| ------------------ | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deadLetterReason` | String           | O `reason` da tabela de classificação.                                                                                                                                                                                                                                                                                                               |
| `deadLetterDetail` | String, opcional | Campos e regras inválidos, SQLSTATE e constraint, `reason` da última falha transitória ou nome do erro. Nunca mensagem de erro nem valor recebido. Cortado em 1024 caracteres, sem partir um par substituto (surrogate pair), e o log da mensagem leva o mesmo `detail`, já cortado; um detalhe vazio é omitido, porque o SQS recusa atributo vazio. |
| `sourceMessageId`  | String           | O `MessageId` na fila de origem.                                                                                                                                                                                                                                                                                                                     |
| `sourceQueue`      | String           | O nome da fila de origem.                                                                                                                                                                                                                                                                                                                            |
| `receiveCount`     | Number           | O `ApproximateReceiveCount` da mensagem.                                                                                                                                                                                                                                                                                                             |
| `correlationId`    | String           | O da mensagem.                                                                                                                                                                                                                                                                                                                                       |
| `deadLetteredAt`   | String           | Instante do envio, em ISO-8601.                                                                                                                                                                                                                                                                                                                      |

Cada envio que deu certo incrementa `queue_messages_dead_lettered_total` por `reason` e a linha `queue message handled` sai em nível `error`.

#### Ack só depois do commit, e cada ponto de queda

`execute` só resolve depois do `COMMIT`, e o consumidor só exclui a mensagem depois de o tratador devolver a disposição. A tabela diz o que acontece se algo cai em cada ponto:

| Ponto da queda                                                       | O que acontece                                                                                                                                                                                                                                                    | Efeito                                                                                                           |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| O processo morre antes do `COMMIT`                                   | O PostgreSQL desfaz. A mensagem volta quando a visibilidade (30 s) vence.                                                                                                                                                                                         | Tratada normalmente na entrega seguinte.                                                                         |
| Depois do `COMMIT`, antes do `DeleteMessage`                         | A mensagem volta depois de 30 s. A inbox está processada: `DUPLICATE_DELIVERY` e ack.                                                                                                                                                                             | Nenhum efeito duplicado (seção 13, item 5).                                                                      |
| Durante o `COMMIT` (resultado incerto)                               | A falha de conexão vira `TransientFailureError` e o `retry`.                                                                                                                                                                                                      | Se o commit chegou, a entrega seguinte é `DUPLICATE_DELIVERY`; se não, aplica.                                   |
| O `DeleteMessage` falha (rede, prazo de 10 s)                        | O consumidor loga `queue call failed` (`warn`) e segue. A mensagem volta depois da visibilidade: `DUPLICATE_DELIVERY` e ack.                                                                                                                                      | O SQS não entrega mais nada do grupo até lá.                                                                     |
| O `DeleteMessage` com o receipt handle vencido                       | O SQS responde `ReceiptHandleIsInvalid` (visto no emulador; o mesmo vale para a troca de visibilidade). A mensagem continua na fila.                                                                                                                              | O mesmo da linha acima.                                                                                          |
| A troca de visibilidade de um `retry` falha                          | O consumidor loga `queue call failed`. A mensagem volta quando a visibilidade que ela já tem vence (30 s), e não depois do backoff.                                                                                                                               | O retry acontece, só que com outro intervalo.                                                                    |
| Depois do `COMMIT` de um desfecho que vai para a DLQ, antes do envio | A linha da inbox ficou sem `processed_at`: a entrega seguinte avalia de novo, chega ao mesmo desfecho e vai para a DLQ.                                                                                                                                           | A cópia chega à DLQ.                                                                                             |
| O envio à DLQ falha                                                  | A mensagem não é excluída: recebe o backoff de um retry (`DEAD_LETTER_SEND_FAILED`) e o resto do grupo é devolvido na hora. Ela volta depois do backoff e é avaliada de novo.                                                                                     | Nada se perde; a DLQ recebe a cópia quando o envio passar (ver a limitação em "DLQ explícita e redrive do SQS"). |
| O tratador lança (erro de programação)                               | Vira `retry` com `UNEXPECTED_ERROR`, até o limite; no limite, DLQ.                                                                                                                                                                                                | A mensagem não some.                                                                                             |
| O processo morre durante o tratamento, toda vez                      | Nenhuma disposição chega a ser aplicada. Depois de `maxReceiveCount` recebimentos, o redrive do SQS a move para a DLQ, sem o motivo.                                                                                                                              | A rede de proteção.                                                                                              |
| O prazo de drenagem do `SIGTERM` vence com a mensagem em tratamento  | Ela é devolvida (visibilidade 0) e a disposição tardia dela não é aplicada. Se a transação ainda confirmar, a entrega seguinte é `DUPLICATE_DELIVERY`. A devolução tem 1 s além do prazo; passado ele, a chamada é abortada e a mensagem volta pela visibilidade. | Devolver é seguro a qualquer momento por causa da inbox.                                                         |

O consumidor não repete a exclusão que falhou: a entrega repetida resolve, e repetir em laço seria mais código para o mesmo resultado. Os casos "morre depois do commit e antes do ack" e "a mensagem enviada duas vezes com ids de deduplicação diferentes" estão provados por testes de integração (ver "Testes da mensageria"); a morte do processo é simulada dentro do processo.

#### Encerramento: `SIGTERM`

A seção 10 manda concluir as mensagens em andamento ou devolver a visibilidade. `main.ts` liga `enableShutdownHooks()`, então o `SIGTERM` chama `app.close()`, e o NestJS 12.6.3 executa, nesta ordem: `onModuleDestroy`, `beforeApplicationShutdown` (módulo por módulo, em sequência), o fechamento do servidor HTTP e `onApplicationShutdown` (onde o `@mikro-orm/nestjs` fecha o ORM e o `SqsModule` destrói o cliente SQS). Por isso os workers param em `beforeApplicationShutdown`, com o banco e o SQS ainda abertos, e é o `WorkersModule`, um dono só, que para os três ao mesmo tempo: como o NestJS chama o gancho de um módulo depois do outro, um dono por worker faria cada espera começar depois da anterior.

`SqsQueueConsumer.stop()`:

1. Para de receber.
2. O recebimento em andamento (até 5 s) **não é abortado**: as mensagens que ele trouxer são devolvidas na hora (visibilidade 0), sem tratamento. Abortar a chamada de um long poll arriscaria deixar invisível, até o fim da visibilidade, uma mensagem que o servidor já tinha entregue a ela; esperar no máximo 5 s evita isso. No emulador o aborto funciona sem esse efeito, mas ele não é a AWS (ver "Limitações conhecidas").
3. Cada grupo em tratamento termina a mensagem que tem em mãos e devolve o resto do grupo (visibilidade 0).
4. Se, `drainTimeoutMs` (10 s) depois do `stop()`, ainda há mensagens em tratamento, elas são devolvidas (visibilidade 0) e a disposição tardia delas não é aplicada.
5. As chamadas ao SQS que o encerramento faz (a exclusão, a troca de visibilidade e o envio à DLQ, inclusive as devoluções dos passos 2, 3 e 4) têm o prazo de sempre, 10 s, mas cortado em `drainTimeoutMs` mais 1 s (`RELEASE_GRACE_MS`) depois do `stop()`: nesse instante toda chamada ainda em andamento é abortada e o `stop()` resolve. Com o SQS pendurado, o `stop()` não espera os 10 s de cada chamada; o que não chegou a ser devolvido volta quando a visibilidade vence, e a inbox cobre a entrega repetida.
6. A linha `worker stopped` (`info`) traz `finishedInTime`, `released` (devolvidas sem tratamento) e `unfinished` (ainda em tratamento no prazo). `finishedInTime` só é verdadeiro se o laço inteiro, devoluções incluídas, terminou antes de `drainTimeoutMs`.

O publisher e o worker de referências param com `PollingLoop.stop(10 s)`: não começam passada nova, cortam a pausa e esperam até `stopTimeoutMs` pela passada em andamento (a linha `worker stopped` traz `finishedInTime`). A HTTP continua atendendo durante a drenagem: o adaptador Express só responde 503 ao encerrar com uma opção (`return503OnClosing`) que não usamos.

**O prazo, contra o `stop_grace_period` de 30 s do Compose.** A fase dos workers leva no máximo o maior entre a drenagem do consumidor (10 s, mais 1 s para as devoluções que ela inicia), o recebimento em andamento (5 s) e a passada dos outros dois (10 s), ou seja, cerca de 11 s. Depois vêm o fechamento do servidor HTTP e o `orm.close()`, que espera as conexões em uso voltarem ao pool, o que os timeouts do executor limitam (trava de 5 s, statement de 15 s). Esses números saem dos prazos do código. O pior caso soma conexões do banco que não voltam: com o PostgreSQL em silêncio, uma transação presa leva cerca de 20 s para falhar (um prazo de consulta; o `ROLLBACK` falha na hora, porque a conexão é fechada; ver "Consulta sem resposta"), abaixo dos 30 s do `stop_grace_period`. A parada soma fases (workers, servidor, ORM) e o total nesse pior caso não foi medido; se passar dos 30 s, o Compose envia `SIGKILL`, e o que estava em voo volta pela visibilidade ou é desfeito pelo PostgreSQL, como numa queda de processo (ver a tabela acima). Na prática, uma conferência à mão no Compose (`docker compose stop app`, com os workers ligados e sem mensagens em voo) terminou em cerca de 4 s, com código 0. **Não há teste automatizado** que envie `SIGTERM` a um processo separado: os testes chamam `stop()` do consumidor e `app.close()` dentro do processo (ver "O que está provado e o que não está"). O que há é um teste do `stop()` do consumidor com o SQS pendurado (`test/integration/consumer/stop-deadline.test.ts`): a exclusão e a troca de visibilidade nunca respondem, e o `stop()` resolve cerca de um segundo depois do prazo de drenagem, com `finishedInTime` falso.

### Publisher da outbox

#### Uma passada

Uma passada, `OutboxPublisher.publishDue()`, é **uma transação SQL só**:

1. `claimDue(now, batchSize)`: as linhas pendentes e vencidas, em ordem de `occurred_at` e `id`, com `FOR UPDATE SKIP LOCKED`. As linhas ficam travadas até o fim da transação.
2. Um `SendMessageBatch` com o lote.
3. Para cada linha, na ordem: publicada vira `markPublished`; recusada vira `scheduleRetry`; e `outbox.update`.
4. `COMMIT`. As métricas e os logs da passada só saem depois dele.

**A publicação acontece com a transação aberta e as linhas travadas.** Por quê: a trava é a reivindicação, sem coluna nova. Outro publisher pula essas linhas (`SKIP LOCKED`) e pega as seguintes, e um publisher que morre as solta, porque o PostgreSQL desfaz a transação quando a sessão acaba, e outro assume. O custo é uma conexão e uma transação abertas durante um `SendMessageBatch`. O envio tem prazo de 10 s e, na primeira passada, a consulta da URL da fila mais 10 s: o pior caso é cerca de 20 s, abaixo dos 30 s do `idle_in_transaction_session_timeout`, que é a última barreira. Nenhuma trava de carteira entra nisso: o caminho do dinheiro nunca espera pelo publisher. **Alternativa descartada:** reivindicar com uma coluna de concessão (`claimed_until`) e publicar fora da transação. Exigiria uma migration e a lógica de expiração da concessão, para a mesma garantia de "pelo menos uma vez".

**Nunca antes do commit** (restrição 4 da seção 5): a linha da outbox só fica visível para `claimDue` depois que a transação de negócio confirma (`READ COMMITTED`).

#### O que vai na mensagem

Cada entrada do lote leva:

| Campo                    | Valor                                                                                                                                                                                                                                    |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Id`                     | O `eventId`, que é o id da linha da outbox.                                                                                                                                                                                              |
| `MessageDeduplicationId` | O `eventId`: um envio repetido depois de uma falha é descartado pela fila.                                                                                                                                                               |
| `MessageGroupId`         | O `walletId` do payload, a unidade de concorrência: os eventos de uma carteira ficam num grupo só, em ordem dentro de uma passada. Sem um `walletId` válido para o SQS (1 a 128 caracteres ASCII imprimíveis), cai para o `aggregateId`. |
| Corpo                    | O `payload` da linha, em JSON.                                                                                                                                                                                                           |
| Atributos                | `eventType` e, quando segue a regra do header, `correlationId`.                                                                                                                                                                          |

**O escape de U+FFFE e U+FFFF.** O `JSON.stringify` já escapa os caracteres de controle e os surrogates isolados, mas deixa U+FFFE e U+FFFF como estão, e o SQS recusa os dois no corpo. A validação de texto do projeto (`isStorableText`) deixa os dois entrarem nos textos do provedor (`playerId`, `roundId`...), então um evento com um deles seria recusado para sempre. `toSqsMessageBody` troca os dois pelo escape de JSON de seis caracteres (a barra invertida, o `u` e os quatro dígitos hexadecimais), que o `JSON.parse` lê de volta como o mesmo valor. Um teste de integração publica um evento com os dois caracteres e confere que o corpo volta igual.

#### Falhas e backoff

- **A chamada inteira falhou** (rede, prazo, fila inexistente): toda linha reivindicada recebe `scheduleRetry`, com o `code` do erro como motivo, ou o `name` (`QueueDoesNotExist` para a fila apagada), ou `UNKNOWN_ERROR`; nunca a mensagem.
- **Falha parcial:** só as entradas de `Failed` recebem `scheduleRetry`, com o `Code` do SQS. Uma entrada que não volta nem em `Successful` nem em `Failed` conta como falha (`MISSING_RESULT`), e uma recusa vale mais que um sucesso para o mesmo id, porque publicar de novo é inofensivo e perder um evento não é.
- **Backoff:** o de `scheduleRetry` do domínio, a mesma curva de "Inbox e outbox": 1 s, 2 s, 4 s, ... até 300 s.
- **Sem limite de tentativas.** A seção 3 proíbe perder evento confirmado, e desistir é perder. Passado o teto, o publisher tenta a cada 5 minutos para sempre, e isso fica visível em `outbox_publish_retries_total` (por `reason`), na linha `outbox event publish failed` (`warn`, com `attempts`, e com `correlationId`, `walletId` e `providerId` quando o payload os traz, para achar o evento sem registrar o payload) e no lag. **Alternativa descartada:** um estado de descarte na outbox, que exigiria migration, tiraria o evento do fluxo e pediria um processo manual.
- **O envio deu certo e o commit falhou** (banco fora): as linhas continuam não publicadas e saem de novo depois, com o mesmo `MessageDeduplicationId`. O SQS descarta a cópia dentro da janela de deduplicação dele; passada a janela, quem deduplica é o consumidor dos eventos, pelo `eventId` (seção 11, "uma publicação duplicada continua segura").
- Uma passada que lança (o banco fora, por exemplo) cai no backoff do laço (ver "Configuração dos workers").

#### Vários publishers

- **Sem perder.** Uma linha continua pendente até a transação que a marcou confirmar; morrer em qualquer ponto a deixa reivindicável de novo.
- **Sem duplicar indefinidamente.** Todo envio bem-sucedido termina em `markPublished` na mesma transação. Uma duplicata só aparece depois de uma falha entre o envio e o commit, e é descartada pelo SQS, na janela dele, e pelo consumidor, depois dela.
- **Conjuntos disjuntos.** `SKIP LOCKED`. Um teste de integração roda dois publishers sobre a mesma outbox, com o envio embrulhado num portão que só solta quando os dois estão dentro dele, e confere que os conjuntos reivindicados são disjuntos, que a fila de eventos tem cada `eventId` uma vez e que toda linha foi publicada.
- **A ordem entre publishers não é garantida, e aceitamos isso.** A passada de um publisher reivindica de e1 a e10 e a de outro, ao mesmo tempo, de e11 a e20. Se e3 e e15 são da mesma carteira, o segundo pode enviar primeiro. Uma entrada que falhou e sai depois também chega depois de eventos mais novos da mesma carteira. Por que aceitar: a seção 8 trata a ordenação do broker como otimização, e os consumidores dos eventos já precisam tolerar mensagens fora de ordem. Todo evento tem `eventId`, e o `WalletBalanceChanged` leva `walletVersion`, que dá a ordem verdadeira. **Alternativa descartada:** reivindicar por agregado (uma trava por carteira, ou "a mais antiga pendente de cada grupo"), que é mais complexo e cria disputa entre publishers.

#### O cenário de 5 passos da seção 11

| Passo                                       | Mecanismo                                                                                         | Prova (teste de integração)                                                                                                                            |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1. O PostgreSQL confirma o commit           | A transação de negócio grava a linha da outbox junto (ver "Casos de uso").                        | Transações aplicadas pelo caso de uso, com o publisher desligado.                                                                                      |
| 2. O processo morre antes de publicar       | A linha fica pendente. Se morrer com a reivindicação aberta, o PostgreSQL desfaz e solta a trava. | Variante a: nenhum publisher rodou. Variante b: um publisher envia o lote de verdade e lança antes do commit, como se morresse.                        |
| 3. Outra instância assume                   | O `claimDue` de outro publisher pega as linhas soltas.                                            | Um segundo `OutboxPublisher`, com outro objeto e outras conexões; na variante b, ele não recebe nada enquanto a reivindicação do primeiro está aberta. |
| 4. O evento é publicado                     | `SendMessageBatch` e `markPublished` na mesma transação.                                          | Todas as linhas com `published_at`.                                                                                                                    |
| 5. Uma publicação duplicada continua segura | O mesmo `MessageDeduplicationId`, o `eventId`.                                                    | Na variante b, a fila de eventos tem exatamente uma mensagem por `eventId`, e o corpo é o payload da outbox.                                           |

A morte do processo é simulada dentro do processo. A morte de verdade (`SIGKILL`) fica para as provas com processos separados, que ainda não existem (ver "O que está provado e o que não está").

### Worker de referências pendentes

A seção 7.1 manda reprocessar `PENDING_REFERENCE` com um worker agendado, com backoff exponencial, um limite de tentativas definido e justificado e, no limite, um `REJECTED` com evento. O worker é `RetryPendingReferencesUseCase`, que o laço do worker de referências chama a cada passada.

#### Como uma passada trabalha

`findDuePendingReferences(now, 20)` lê, num `run` próprio e sem trava, as transações em espera cujo `next_attempt_at` já passou, da mais antiga para a mais nova. Depois, **para cada uma, em sequência, num `run` próprio**:

1. `lockById` da carteira, a mesma ordem do caso de uso de aplicar.
2. Um único instante `now`, lido logo depois da trava e compartilhado pela transação, pelo lançamento e pelos eventos.
3. **Releitura** da transação (`findById`), sob a trava. Se não está mais em espera, ou não venceu, a resolução é `SKIPPED`: outra instância chegou primeiro.
4. A decisão, feita pela mesma classe que o caso de uso de aplicar usa (`WagerTransactionSettlement`: jogador, moeda, política de referência, movimento de saldo), para que a regra de negócio não exista em dois lugares.
5. O resultado: decidida (`PROCESSED` ou `REJECTED`), a transação é gravada **antes** do `applyMovement`, porque a trigger do ledger exige a transação já `PROCESSED`, e depois vêm os eventos na outbox. Ainda sem referência: reagenda, ou rejeita no limite.

**Por que a trava da carteira e a releitura.** Toda escrita numa transação e na carteira dela acontece sob a trava da carteira (ver "Concorrência"). Duas instâncias que pegam a mesma transação vencida se enfileiram nessa trava, e a segunda, ao ser liberada, relê o estado já confirmado (`READ COMMITTED`) e pula. Há um teste com dois workers na mesma transação, em que o segundo aparece em `pg_blocking_pids` e termina com um lançamento só. O custo: as instâncias leem a mesma lista e fazem fila na mesma carteira. Aceitamos, porque referência pendente é rara. **Alternativa descartada:** `FOR UPDATE SKIP LOCKED` nas linhas de `wager_transactions`, que travaria a transação antes da carteira, uma ordem que o caso de uso não usa (risco de deadlock), e pediria um método novo no repositório.

#### O backoff e o limite

O domínio já fixa a curva: ao entrar em espera, `attempts` é 0 e a primeira avaliação vem 1 s depois. Cada `scheduleReferenceRetry` soma 1 a `attempts` e agenda a próxima para `backoff(attempts + 1)` depois. Com o limite `REFERENCE_RETRY_MAX_ATTEMPTS = 10` (constante em `retry-pending-references.contract.ts`, entregue ao worker pelas opções):

| Avaliação                  | 1        | 2        | 3        | 4        | 5        | 6        | 7        | 8        | 9        | 10       | 11                                |
| -------------------------- | -------- | -------- | -------- | -------- | -------- | -------- | -------- | -------- | -------- | -------- | --------------------------------- |
| `attempts` ao avaliar      | 0        | 1        | 2        | 3        | 4        | 5        | 6        | 7        | 8        | 9        | 10                                |
| Instante desde a espera    | 1 s      | 3 s      | 7 s      | 15 s     | 31 s     | 63 s     | 127 s    | 255 s    | 511 s    | 811 s    | 1111 s                            |
| Se a referência não chegou | reagenda | reagenda | reagenda | reagenda | reagenda | reagenda | reagenda | reagenda | reagenda | reagenda | `REJECTED`, `REFERENCE_NOT_FOUND` |

Os instantes são nominais: cada avaliação acontece até 1 s depois do vencimento (o intervalo do laço) e a próxima conta a partir dela. Na 11ª avaliação, com `attempts` 10 e a referência ainda ausente, a transação é rejeitada, **cerca de 18,5 minutos** depois de entrar em espera.

**Por que 10.** O limite precisa ser maior que a janela em que o nosso próprio caminho ainda pode entregar a referência (uma `BET` em retry na fila vai para a DLQ em cerca de 8,5 minutos), com folga para o provedor reenviar depois de uma falha dele. Precisa ser curto o bastante para o provedor ter uma resposta definitiva na mesma sessão de jogo. E as tentativas ficam concentradas no começo (8 nos primeiros 4 minutos), que é quando uma chegada fora de ordem é mais provável, na casa dos segundos. **Alternativa descartada:** um TTL a partir de `createdAt`. É equivalente, mas o domínio já conta tentativas (`hasExhaustedReferenceAttempts`).

#### `REFERENCE_NOT_FOUND`, e quando uma transação vira `FAILED`

- **Limite esgotado:** `tx.reject(REFERENCE_NOT_FOUND, saldo da carteira, now)`, e o evento `WagerTransactionRejected` entra na outbox na mesma transação SQL (a seção 7.1 manda publicar o evento). O código vale para a referência que não chegou e também para a que existe mas não chegou a um estado final dentro do limite (um `ROLLBACK` esperando um `REFUND` que espera uma `BET` que nunca veio). A resolução tem um `correlationId` novo e não tem `causationId`; o `aggregateId` do evento (o id da transação) já o liga ao `WagerTransactionPendingReference` original.
- **Reagendar não publica evento.** O `WagerTransactionPendingReference` saiu quando a transação entrou em espera, e um evento por tentativa seria ruído. Decisão nossa.
- **Falha transitória** (`TransientFailureError`): nada é gravado, `transient_failures_total` é incrementado, a passada para (lança) e o laço entra em backoff. A transação continua vencida e volta na passada seguinte. Não conta tentativa, porque a referência nem foi avaliada.
- **Erro que não é transitório** (`PersistenceError`, erro de domínio ou de programação): o worker loga `pending reference resolution failed` (`error`, `step: SETTLE`) e, num `run` novo, trava a carteira e relê. Se a transação ainda está vencida, com o limite esgotado ela vira `FAILED` com `INFRASTRUCTURE_FAILURE`; senão, é reagendada (`attempts` sobe). Se esse segundo `run` também falhar, o worker loga (`step: RECOVER`) e segue para a próxima, e a transação continua vencida. **Uma passada que não registra nenhuma candidata** (havia vencidas e, em todas, a resolução e a recuperação falharam) lança `PendingReferencesStalledError`, de mensagem fixa e sem valores, e o laço registra `worker pass failed` e entra no backoff de falha (1 s, 2 s, ... até 30 s), em vez de ler as mesmas linhas outra vez na hora e inundar o log. `SKIPPED` conta como registrada: a transação foi relida e já não estava vencida. Por isso uma passada que devolve `BUSY` (lote cheio) é sempre uma passada com progresso. Com pelo menos uma candidata registrada a passada é normal, e a que falhou volta na passada seguinte (ver "Limitações conhecidas"). `FAILED` não tem evento: não existe tipo de evento para ele, e a seção 11 não o lista. O `GET` da transação mostra `status: FAILED` com o `failureCode`, e reenviar o pedido com a mesma key responde 422.
- **Quando uma transação vira `FAILED`: só aqui.** Numa transação em espera cuja resolução falhou, com erro não transitório, em todas as avaliações até o limite. Nunca pela API nem pela fila: lá a falha é transitória (o cliente ou a fila tenta de novo) ou a mensagem vai para a DLQ, e não há transação gravada para marcar. Por quê: `FAILED` é erro permanente de infraestrutura, terminal e auditável (seção 6.3), e um erro que se repete igual em 11 avaliações ao longo de 18 minutos é o mais perto de permanente que existe aqui. Marcar encerra as tentativas sem fim e fica visível ao provedor. **Alternativa descartada:** nunca usar `FAILED` e tentar para sempre, que é mais simples, mas deixa uma transação pendente indefinidamente.

#### A chegada da referência não antecipa a tentativa

A transação em espera aguarda a tentativa já agendada. O atraso extra, no pior caso, é o passo de backoff em que ela está (de 1 s a 300 s); com a chegada fora de ordem típica, em segundos, o passo é de 1 a 8 s. **Alternativa descartada:** no mesmo commit que grava uma transação nova, um `UPDATE wager_transactions SET next_attempt_at = now WHERE status = 'PENDING_REFERENCE'` e a referência é essa. Escreveria linhas possivelmente de outra carteira sem a trava dela (quebra a regra de uma carteira por transação SQL), poria um statement a mais em todo insert do caminho quente e pediria um índice novo (uma migration).

### Ferramenta de demonstração

`bun run sqs:send-example` (`src/tools/send-example-message.ts`) envia uma mensagem `WagerTransactionRequested` para a fila de transações, como um provedor faria. Aceita `--wallet` e `--player` (obrigatórios) e, opcionais, `--kind`, `--amount`, `--currency`, `--provider`, `--external`, `--reference`, `--round`, `--game` e `--repeat`; uma opção desconhecida é recusada. Cada execução gera um `messageId` UUID v7 novo, e o `externalTransactionId` padrão é `demo-<uuid>`. A `idempotencyKey` segue o padrão da seção 9, `{providerId}:{externalTransactionId}`, o grupo é o `walletId` e o atributo `correlationId` é novo. Antes de enviar, a ferramenta confere as regras de referência do domínio e recusa, com um erro que nomeia a opção e a regra, um `--reference` junto de `--kind BET` (uma `BET` não tem referência) e a falta de `--reference` com `REFUND` ou `ROLLBACK` (as duas reversões sempre nomeiam a transação que revertem); os outros tipos ficam a cargo da validação seguinte. Ela valida a mensagem com o esquema do consumidor antes de enviar e imprime uma linha JSON por cópia (`messageId`, `brokerMessageId`, `externalTransactionId`, `correlationId`).

`--repeat n` (de 1 a 10) envia o mesmo corpo `n` vezes, cada cópia com outro `MessageDeduplicationId` (`<messageId>`, depois `<messageId>-copy-2` e assim por diante). O broker entrega todas, e a inbox é quem deduplica. Isso mostra, ao vivo, o que a seção 8 diz: a deduplicação do broker é otimização, e a garantia é a inbox. O passo a passo, com a saída real, está no `README.md`.

## Autenticação

A seção 2 do enunciado não prescreve mecanismo, não dá pontos à autenticação e aceita não implementá-la desde que o `ARCHITECTURE.md` documente a decisão, descreva o desenho e deixe o ponto de extensão explícito no código. **Não há autenticação real**: todo pedido é tratado como anônimo. O que existe é o ponto de extensão, testado com autenticadores falsos.

### O ponto de extensão

| Peça                                         | O que faz                                                                                                                                                                           |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Authenticator` (token `AUTHENTICATOR`)      | Porta: recebe os headers do pedido e devolve um `Principal` (`subject` e, se a identidade for de um provedor, `providerId`) ou lança `UnauthenticatedError`.                        |
| `AnonymousAuthenticator`                     | A única implementação: todo pedido é `{ subject: 'anonymous' }`, sem `providerId`.                                                                                                  |
| `AuthGuard` (global, `APP_GUARD`)            | Roda antes de todo controller, chama o `Authenticator` e guarda o `Principal` no pedido. Recusa contextos que não sejam HTTP.                                                       |
| `@Public()`                                  | Marca uma rota ou controller que o guard deixa passar sem autenticar. Aplicado ao `HealthController`: o health fica aberto, como a seção 2 manda, qualquer que seja o autenticador. |
| `assertProviderAccess` e `canAccessProvider` | Ligam a identidade ao `providerId` do pedido: um `Principal` com `providerId` só age para esse provedor. Sem `providerId` (o anônimo), nunca nega.                                  |

Onde a checagem de provedor acontece: em `POST /wagering/transactions`, depois da key e da validação do corpo e antes do caso de uso, comparando com o `providerId` do corpo (403 `PROVIDER_ACCESS_DENIED`); em `GET /providers/:providerId/...`, antes de olhar o caminho (403); e em `GET /wagering/transactions/:transactionId`, onde uma transação de outro provedor é tratada como inexistente (404, para não revelar que o id existe). Um `Principal` sem identidade é 401 `UNAUTHENTICATED`. Nenhum dos três ocorre com o autenticador anônimo; os testes os provam com autenticadores falsos (um que recusa tudo, outro preso a um provedor).

**A fila é um canal interno confiável** (seção 2): não passa pelo guard. Mesmo assim, o caso de uso confere o comando como confere o da API (texto em branco, tamanho, `kind`) e aplica as mesmas regras de domínio, porque a identidade do provedor na mensagem continua sujeita às mesmas validações.

### O desenho com um IdP externo (não implementado)

O desenho que adotaríamos é integrar o Keycloak (OIDC), sem tabela própria de usuários nem hash de senha, escrevendo **uma nova implementação de `Authenticator`** e trocando o provider de `AUTHENTICATOR`. Nada mais muda: nem controllers, nem casos de uso.

1. O provedor obtém um token no IdP (fluxo de credenciais de cliente: cada provedor é um cliente) e o envia em `Authorization: Bearer`.
2. O `Authenticator` valida o token (assinatura pelas chaves públicas do IdP, emissor, audiência e expiração) e lança `UnauthenticatedError` se falhar. As chaves públicas ficam em cache, para não consultar o IdP a cada pedido.
3. Uma claim do token (por exemplo, a que identifica o cliente) vira `Principal.providerId`. A partir daí `assertProviderAccess` impede que o provedor A envie ou consulte transações do provedor B.
4. Os endpoints que não são de um provedor (abrir carteira, reconciliar) pediriam um papel próprio de operador. Esse recorte de papéis ainda não está decidido.

Esse desenho tem uma consequência para a idempotency key: ela é única globalmente, não por provedor (ver "Limitações conhecidas").

## Logs e métricas

### Linhas de log

Toda linha é JSON com `level`, `time`, `service` e, dentro de uma requisição ou do tratamento de uma mensagem da fila, `correlationId` (acrescentado pelo logger a partir do contexto, sem ser passado por parâmetro).

| Mensagem (`msg`)                           | Nível                                              | Campos além dos comuns                                                                                                                                                                                                                                                 |
| ------------------------------------------ | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `request completed`                        | `info` (`debug` em `/health`)                      | `method`, `path` (sem query string), `statusCode`, `durationMs`. Quando o erro ocorre antes do middleware, o filtro escreve a mesma linha sem `durationMs`.                                                                                                            |
| `wager transaction handled`                | `info`                                             | `transactionId` (só em `RESULT`), `walletId`, `providerId`, `externalTransactionId`, `kind`, `outcome` (inclusive `DUPLICATE_DELIVERY` e `MESSAGE_ID_CONFLICT`), `status` e `failureCode` (em `RESULT`), `idempotentReplay`, `messageId` (só com inbox), `durationMs`. |
| `wallet opened`                            | `info`                                             | `outcome` e `walletId` (omitido em `ALREADY_EXISTS`, porque o id gerado nunca foi gravado).                                                                                                                                                                            |
| `wallet reconciliation found a divergence` | `warn`                                             | `walletId`, `checkedEntries`, `consistent` (sem valores).                                                                                                                                                                                                              |
| `request failed with a server error`       | `error`                                            | `errorName`, `code` (do nosso erro ou o SQLSTATE), `reason` (falha transitória), `constraint` e `stack` (só as linhas `at` da pilha). Só em 5xx.                                                                                                                       |
| `readiness check failed`                   | `warn`                                             | `dependency`, `errorName` e, se tiver, `code`.                                                                                                                                                                                                                         |
| `queue message handled`                    | `info` (ack), `warn` (retry), `error` (DLQ)        | `brokerMessageId`, `messageId` (quando o corpo pôde ser lido), `receiveCount`, `disposition`, `reason`, `detail` (só em retry e DLQ, de até 1024 caracteres), `durationMs`.                                                                                            |
| `queue message handler failed`             | `error`                                            | `brokerMessageId`, `messageId` (só na do tratador), `receiveCount` e os campos do erro. Do tratador, para erro de banco ou de programação; do consumidor, quando o tratador lança.                                                                                     |
| `queue call failed`                        | `warn`                                             | `operation` (`DeleteMessage`, `ChangeMessageVisibility` ou `SendMessage`), `brokerMessageId` e os campos do erro.                                                                                                                                                      |
| `outbox event publish failed`              | `warn`                                             | `eventId`, `eventType`, `aggregateId`, `correlationId`, `walletId` e `providerId` (os três só quando o payload os traz; nunca `playerId`, valores nem o payload), `attempts`, `nextAttemptAt`, `reason`.                                                               |
| `outbox batch published`                   | `debug`                                            | `claimed`, `published`, `failed`, `durationMs`. Só quando a passada reivindicou alguma linha.                                                                                                                                                                          |
| `pending reference handled`                | `info` (`debug` em `SKIPPED`, `error` em `FAILED`) | `correlationId`, `transactionId`, `walletId`, `providerId`, `externalTransactionId`, `kind`, `outcome` (`PROCESSED`, `REJECTED`, `RESCHEDULED`, `FAILED`, `SKIPPED`), `status`, `failureCode` (se houver), `attempts`, `durationMs`.                                   |
| `pending reference resolution failed`      | `error`                                            | Os campos de identidade da linha acima, `step` (`SETTLE` ou `RECOVER`) e os campos do erro.                                                                                                                                                                            |
| `worker pass failed`                       | `warn`                                             | `worker` (`outbox-publisher`, `pending-references` ou `queue-consumer`), `queue` (só no consumidor), `consecutiveFailures`, `retryInMs` e os campos do erro.                                                                                                           |
| `workers started`                          | `info`                                             | `consumer`, `outboxPublisher` e `pendingReferences` (ligado ou não).                                                                                                                                                                                                   |
| `worker stopped`                           | `info`                                             | `worker`, `finishedInTime`. No consumidor, também `queue`, `released` e `unfinished`.                                                                                                                                                                                  |
| `workers stopping` e `workers stopped`     | `info`                                             | `signal`. Os dois marcam o começo e o fim da parada dos três workers.                                                                                                                                                                                                  |

Os "campos do erro" são sempre os de `safeErrorFields` (`src/shared/error-fields.ts`), o único jeito de registrar um erro: `errorName`, `code` (só se for um token curto), `reason` e `constraint` (nossos erros) e `stack` (só as linhas `at`).

**O que nunca entra:** `playerId`, valores, saldos, `Idempotency-Key`, corpo do pedido ou da mensagem, headers, query string, e mensagem, detalhe ou causa de erro. Como isso é garantido:

- **Campos montados à mão.** Cada linha lista os campos que leva; nada recebe o comando, o corpo ou a transação inteira.
- **Erros de driver passam por `PersistenceError`**, que guarda só o SQLSTATE, o nome da constraint e a tabela (ver "Estratégia transacional"). O filtro e os workers nunca registram `message`, `cause` ou `detail` de um erro.
- **A pilha só leva as linhas `at`.** `safeErrorFields`, que o filtro, os workers, o readiness e o consumidor usam, primeiro tira do começo da pilha o cabeçalho que o runtime escreve (`nome: mensagem`, ou o que `String(error)` dá), com a mensagem inteira, de quantas linhas for; só então mantém as linhas com a forma de um frame de pilha: quatro espaços e `at `, depois a função e a localização entre parênteses, ou só a localização. A localização é um caminho ou URL com `linha:coluna` (`arquivo:12:5`), ou o que o Bun e o V8 escrevem para código sem arquivo (`native`, `unknown`, `<anonymous>` e `index N`, de um elemento de `Promise.all`). Uma mensagem de várias linhas, mesmo com linhas que pareçam um frame (`at balance 13.37 (...)`), não vaza, porque falta a localização com a forma de um arquivo. O limite que sobra: se a pilha não começa com o cabeçalho nem com a mensagem na primeira linha (uma pilha trocada à mão, ou uma biblioteca que anexou a pilha de outro erro), o cabeçalho não é achado e vale só o filtro da forma do frame, que ainda deixaria passar uma linha de mensagem escrita com a indentação, o `at ` e uma localização de aparência real.
- **Testes.** Todo arquivo de teste de API termina conferindo que nenhuma linha de log capturada contém os textos e valores usados no teste (jogador, valores, key), nem os campos proibidos, e os testes de observabilidade dos casos de uso e da abertura de carteira conferem o mesmo para as suas linhas.

O `correlationId` vem do header `x-correlation-id` (quando tem forma segura) ou é gerado, volta na resposta e é gravado no `correlationId` dos eventos da outbox. Na fila, vem do atributo `correlationId` da mensagem, com a mesma regra, e as linhas de uma mensagem trazem juntas os campos da seção 12: `messageId` e `correlationId` nas do consumidor e do caso de uso, e `transactionId`, `walletId` e `providerId` na do caso de uso. O worker de referências usa um `correlationId` novo por resolução, passado como campo da linha, porque o laço roda fora de qualquer requisição.

### Métricas

O que é incrementado, na porta `Metrics`:

| Métrica                                   | Tipo       | Labels                                                        | Onde                                                                                       |
| ----------------------------------------- | ---------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `wager_transactions_total`                | contador   | `status` (o status resultante) e `replay` (`true` ou `false`) | caso de uso de aplicar transação                                                           |
| `idempotency_conflicts_total`             | contador   | `conflict` (`IDEMPOTENCY_KEY` ou `EXTERNAL_TRANSACTION_ID`)   | caso de uso de aplicar transação                                                           |
| `wager_transaction_processing_ms`         | histograma | nenhum                                                        | caso de uso (todo desfecho)                                                                |
| `transient_failures_total`                | contador   | `reason`                                                      | filtro de exceções, tratador do consumidor e worker de referências                         |
| `wallet_reconciliations_total`            | contador   | `consistent` (`true` ou `false`)                              | reconciliação                                                                              |
| `wallet_reconciliation_divergences_total` | contador   | nenhum                                                        | reconciliação                                                                              |
| `duplicate_deliveries_total`              | contador   | nenhum                                                        | caso de uso, no desfecho `DUPLICATE_DELIVERY` (o tratador do consumidor não conta de novo) |
| `queue_message_retries_total`             | contador   | `reason`                                                      | consumidor, a cada `retry` e a cada envio à DLQ que falhou (`DEAD_LETTER_SEND_FAILED`)     |
| `queue_messages_dead_lettered_total`      | contador   | `reason`                                                      | consumidor, a cada cópia enviada à DLQ                                                     |
| `queue_message_handling_seconds`          | histograma | `disposition` (`ACK`, `RETRY` ou `DEAD_LETTER`)               | consumidor: do começo do tratamento até a disposição aplicada                              |
| `outbox_events_published_total`           | contador   | `event_type`                                                  | publisher                                                                                  |
| `outbox_publish_retries_total`            | contador   | `reason`                                                      | publisher, a cada `scheduleRetry`                                                          |
| `outbox_publish_lag_seconds`              | histograma | nenhum                                                        | publisher: o instante da confirmação menos o `occurredAt` do evento                        |
| `pending_reference_retries_total`         | contador   | nenhum                                                        | worker de referências, a cada reagendamento                                                |
| `pending_references_resolved_total`       | contador   | `status` (`PROCESSED`, `REJECTED` ou `FAILED`)                | worker de referências                                                                      |

**A exposição de métricas é uma etapa posterior: não há `/metrics`.** Hoje as métricas são contadores em memória (`InMemoryMetrics`, lidos por `snapshot()` nos testes) e se perdem ao reiniciar. Como os casos de uso e os workers só conhecem a porta `Metrics`, expor ou trocar a implementação não os altera. Com os nomes acima, cada item que a seção 12 pede tem uma métrica: transações por status (`wager_transactions_total` e, do lado do worker, `pending_references_resolved_total`, separados para não contar duas vezes a mesma transação), duplicatas (`duplicate_deliveries_total` e `wager_transactions_total` com `replay` verdadeiro), retries (os três contadores `*_retries_total`), mensagens em DLQ, conflitos de lock (`transient_failures_total`, por `reason`: `LOCK_TIMEOUT`, `DEADLOCK`), lag da outbox e latência. Mas só existem como contadores em memória: ninguém os lê fora dos testes. As unidades diferem: os dois histogramas novos recebem segundos (como o Prometheus espera) e `wager_transaction_processing_ms` recebe milissegundos; convém unificá-las quando a exposição existir. As durações usam `performance.now()` (relógio monotônico), não o `Clock`.

## Testes dos casos de uso e da API

Como os de persistência, rodam contra o PostgreSQL real do Compose, um banco por arquivo e sem mocks de banco. A aplicação real sobe com a configuração de teste; o suporte captura as linhas de log em memória e permite trocar o autenticador e os timeouts do executor.

- **Unidade (`bun test src`).** Classificação de falhas transitórias, gerador de ids, métricas, módulo `platform`, esquemas de entrada (cada linha da tabela de "Validação estrita", com casos válidos e inválidos), cursor, apresentadores, filtro de exceções, guard e acesso por provedor, e o `src/architecture.spec.ts` com as camadas novas.
- **Casos de uso de transação (`test/integration/wagering-application/`).** `rules`: cada regra da seção 7 com o estado conferido no banco (transação, saldo, versão, ledger, outbox), cada rejeição da política de referência, `PLAYER_MISMATCH`, `CURRENCY_MISMATCH` contra a carteira, `BALANCE_LIMIT_EXCEEDED` e a entrada recusada antes do I/O. `idempotency`: replay com o saldo observado depois de o saldo mudar, os dois conflitos, duas requisições em carteiras diferentes e o caminho de `DuplicateTransactionError`. `concurrency`: o cenário da seção 8, a mesma aposta 50 vezes em paralelo (um débito e 49 replays) e carteiras distintas em paralelo, com a espera pela trava provada pelo que o PostgreSQL informa. `inbox-atomicity`: entrega repetida, e uma falha depois das gravações não deixa nada. `ordering`: instantes decididos sob a trava, ordem dos eventos e leitura da idempotência depois da trava. `redelivery`: várias cópias de uma mensagem cuja linha da inbox já existia sem `processed_at`, seguradas num portão logo antes da trava até todas terem passado pela conferência da inbox; exatamente uma aplica, as outras respondem `DUPLICATE_DELIVERY`, nenhuma falha transitória e um lançamento só. `observability` e `queries`.
- **Casos de uso de carteira (`test/integration/wallet-application/`).** Abertura com saldo (carteira, `OPENING`, lançamento e dois eventos juntos), com saldo zero, duplicada e dez aberturas simultâneas do mesmo jogador (exatamente uma abre); consultas e paginação do ledger; reconciliação consistente e divergente (com `ALTER TABLE ... DISABLE TRIGGER USER` no banco de teste, para fabricar a divergência), sem corrigir nada, e a trava da carteira durante a soma.
- **API (`test/integration/api/`).** Cada endpoint e cada linha da tabela de status que o código produz sem autenticação real; replay pela API; as três concorrências pela API; o 503 por trava segurada além do `lock_timeout` e por banco inacessível (com `Retry-After`) e o 500 de um erro inesperado do banco, que loga o SQLSTATE e nunca a mensagem do driver; autenticadores falsos; as linhas de log; e a invariante final.
- **Executor (`test/integration/database/transaction-runner-timeouts.test.ts`).** Os timeouts valem dentro de `run` e a conexão volta aos valores da sessão depois; `LOCK_TIMEOUT`, `STATEMENT_TIMEOUT`, `CONNECTION` contra uma porta fechada, `POOL_EXHAUSTED`, e o pool de 20 conexões com espera de 5 s. Em `query-timeout.test.ts`, um proxy TCP congela o tráfego do PostgreSQL sem fechar a conexão (com o prazo de consulta em 1 s, e não 20 s): o `run` falha como `TransientFailureError` (`CONNECTION`, `QUERY_TIMEOUT`) dentro de um prazo (o `ROLLBACK` não espera outro, porque a conexão é fechada), o `run` seguinte funciona quando o tráfego é liberado, e o consumidor registra `RETRY` em vez de ficar pendurado e aplica a mensagem depois. Em `half-open-connections.test.ts`, o proxy descarta o tráfego das conexões já abertas do pool (como num failover sem reset) enquanto as novas chegam a um banco saudável: o pool é criado com `TimeoutClosingClient`; cada conexão morta falha uma transação (e uma consulta fora de transação) em cerca de um prazo, como `CONNECTION` com `QUERY_TIMEOUT`; e as seguintes funcionam, numa única conexão nova.
- **A invariante final.** Os arquivos de regras, idempotência, concorrência, ordem e inbox, o de abertura de carteira e todos os de API terminam conferindo que, em toda carteira que tocaram, o saldo é a soma do ledger e a cadeia de lançamentos não tem buraco (seção 13).

Limite do que isso prova: os testes sobem **uma** instância e usam várias conexões ao PostgreSQL. A entrada pela fila é exercitada aqui chamando o caso de uso com inbox; com o consumidor SQS de verdade, ela está em "Testes da mensageria". Ver "O que está provado e o que não está".

## Testes da mensageria

Rodam contra o PostgreSQL e o MiniStack do Compose, sem mocks (seção 13): um banco por arquivo e **filas próprias por arquivo**, com nome único, criadas e apagadas pelo teste. `createTestQueues` cria as três filas com os atributos de produção (pelo mesmo `bootstrapQueues` do `setup`), de modo que um teste nunca lê nem escreve as filas do projeto; a fila de eventos e a outbox são globais, e sem isso um teste enxergaria os eventos de outro. Nenhum teste usa `sleep` para forçar uma ordem: a sobreposição é provada pelo que o PostgreSQL informa (`pg_blocking_pids`) ou por um portão, e a espera por um estado observável (uma linha no banco, a contagem de uma fila, uma métrica) é feita por `pollUntil`.

- **Unidade (`bun test src`).** Cada linha da tabela de classificação (`message-disposition`), cada regra do esquema da mensagem, os atributos e o corte do detalhe da DLQ, `retryVisibilitySeconds` (1, 2, 4, ..., 256, 300), o escape de U+FFFE e U+FFFF, o `PollingLoop` (pausa, backoff, parada dentro e fora do prazo), `safeErrorFields`, o consumidor com um cliente SQS falso, o `OutboxPublisher` com publicador e repositório falsos, o worker de referências, o `WorkersModule`, a ferramenta de demonstração (a mensagem que ela monta passa pelo esquema do consumidor, e as regras de referência são conferidas antes do envio) e o `src/architecture.spec.ts` com as camadas novas.
- **Filas (`test/integration/messaging/queue-bootstrap.test.ts`).** As três filas são FIFO, sem deduplicação por conteúdo e com visibilidade de 30 s; só a principal tem redrive; uma segunda execução converge em vez de falhar; um nome sem `.fifo` é recusado antes de qualquer chamada.
- **Readiness (`test/integration/readiness.test.ts`).** 200 com as três filas, e 503 com `sqs: down` quando falta qualquer uma delas: a fila de eventos, a de entrada ou a DLQ.
- **Consumidor (`test/integration/consumer/`).** `inbox-redelivery`: a mesma mensagem enviada duas vezes sob ids de deduplicação diferentes é aplicada uma vez, e um tratador que confirma e não dá ack gera uma entrega repetida que sai como `DUPLICATE_DELIVERY`, sem segundo débito. `classification`: a rejeição recebe ack e fica gravada com o `failureCode` e o evento; cada caso permanente vai para a DLQ com o motivo, o detalhe e os atributos de origem; a fila de origem fica vazia; os contadores e os logs saem por `reason`; as linhas de inbox dos desfechos que vão para a DLQ ficam sem `processed_at`; nenhum log leva jogador, key, valor ou corpo. `retries`: com a carteira travada pelo teste, o backoff vale a cada recebimento e a mensagem vai para a DLQ no último, com `RETRIES_EXHAUSTED`; soltando a trava, a entrega seguinte aplica; um `retry` segura o resto do grupo enquanto os outros grupos seguem. `shutdown`: com a carteira travada e o prazo de drenagem curto, o `stop()` devolve as três mensagens do grupo, e outro consumidor aplica cada uma uma vez. `long-detail`: um envelope com 20 mil campos desconhecidos vai para a DLQ com um detalhe que lista os 20 primeiros problemas, conta os demais e cabe no limite, igual no log e no atributo. `dead-letter-failure`: com um proxy HTTP em que o `SendMessage` da DLQ falha, a mensagem envenenada recebe o backoff (1 s, depois 2 s) e conta `DEAD_LETTER_SEND_FAILED`, a mensagem de trás nunca é avaliada fora de ordem, e quando o proxy deixa passar a envenenada vai para a DLQ com o motivo e a de trás é aplicada. `stop-deadline`: com a exclusão e a troca de visibilidade penduradas, o `stop()` resolve cerca de um segundo depois do prazo de drenagem, com `finishedInTime` falso. Os proxies (TCP para o PostgreSQL, HTTP para o SQS) estão em `test/integration/support/proxies.ts`.
- **Publisher (`test/integration/outbox/`).** Os eventos reais do caso de uso são publicados com o grupo, o id de deduplicação, os atributos e o corpo descritos em "O que vai na mensagem"; uma falha parcial e uma falha total (fila apagada) agendam o retry com `attempts` e `next_attempt_at`, e a linha `outbox event publish failed` leva `correlationId`, `walletId` e `providerId` e nenhum dado do jogador, valor ou payload; um evento com U+FFFE e U+FFFF é publicado e o corpo volta igual. Dois publishers sobre a mesma outbox (200 linhas), com o envio num portão que só solta quando os dois estão dentro dele: conjuntos disjuntos, cada `eventId` uma vez na fila, toda linha publicada. O cenário de 5 passos, nas variantes (a) e (b).
- **Worker de referências (`test/integration/pending-references/`).** Com o relógio avançado até o `next_attempt_at`: resolve quando a referência chega, reagenda sem evento, esgota o limite (2 nos testes) com `REFERENCE_NOT_FOUND` e `WagerTransactionRejected`; `REFUND` e `ROLLBACK` antes da referência. `order`: numa passada, a transação vencida primeiro é decidida antes de outra que depende dela, qualquer que seja a ordem das linhas (com os índices desligados na leitura, para só o `ORDER BY` do statement poder dar a ordem), e o instante da resolução é lido depois da trava, com uma carteira travada por outra conexão. `stalled`: com uma trigger de teste que recusa todo `UPDATE` das candidatas, as passadas falham como `PendingReferencesStalledError` com pausas crescentes (1 s, 2 s, depois o teto, que o teste fixa em 2 s), e o número de linhas `pending reference resolution failed` segue as passadas com backoff, não a velocidade do laço. Dois workers na mesma transação vencida: um resolve, o outro pula, e há um lançamento só. `FAILED`: uma trigger criada só no banco de teste recusa a mudança para `PROCESSED`, e a transação vira `FAILED` com `INFRASTRUCTURE_FAILURE` no limite, sem lançamento e sem evento.
- **A aplicação inteira (`test/integration/workers/`).** `end-to-end`: o `WorkersModule` inicia os três workers; uma mensagem pela fila é aplicada e seus eventos saem na fila de eventos; uma mensagem entregue duas vezes pelo broker é aplicada uma vez. `pending-references`: uma reversão que chega antes da referência espera, é resolvida pelo worker, e os eventos saem na ordem da carteira. `restart`: a primeira instância encerra com uma mensagem presa numa trava, a drenagem a devolve, e uma segunda instância sobre o mesmo banco e as mesmas filas termina o trabalho: toda mensagem aplicada uma vez, filas vazias, outbox publicada.
- **A invariante final.** Os arquivos que movem saldo terminam conferindo que, em toda carteira que tocaram, o saldo é a soma do ledger e a cadeia de lançamentos não tem buraco (seção 13), e que nenhum log leva dado sensível.

Limite do que isso prova: ver "O que está provado e o que não está". Em resumo, uma instância por teste, a morte do processo simulada dentro dele, e o emulador no lugar da AWS.

## Testes de persistência

Todos rodam contra o PostgreSQL real do Compose, sem mocks (seção 13). Antes de rodá-los é preciso aplicar as migrations e criar as filas (`bun run setup`), porque os testes de prontidão da aplicação também fazem parte da mesma suíte.

**Um banco por arquivo de teste.** Cada arquivo cria o próprio banco (`CREATE DATABASE` com nome único, `wagering_test_...`), aplica as migrations de verdade e o apaga ao terminar. O motivo é que o ledger, as transações e as carteiras não aceitam `DELETE` nem `TRUNCATE`, então não há como limpar o banco entre um teste e outro; e a fila da outbox é global, de modo que um teste enxergaria as linhas de outro. O usuário do banco precisa poder criar bancos, o que vale para o do Compose. O `drop()` não usa `FORCE`: qualquer outra conexão ao banco de teste precisa ser fechada antes.

**Fixtures que respeitam o schema.** Uma carteira com saldo só existe com o trio completo: a carteira, a transação `OPENING` e o lançamento de abertura. As fixtures (`test/integration/support/fixtures.ts`) criam os três numa transação, direto por registro e SQL, sem usar os repositórios, e por isso servem a todos os testes. Não há atalho para criar uma carteira com saldo e sem lançamento, nem uma transação `PROCESSED` que mova saldo sem o lançamento dela: isso é o schema funcionando. Uma fixture de transação monta uma linha válida para o `kind` e o `status` pedidos, e o teste altera só o campo que quer violar.

**O que cada grupo prova:**

- **Schema e constraints** (`test/integration/database/schema-constraints.test.ts`). Um teste por constraint, índice único e ramo de trigger, cada um com SQL cru que tenta violar a regra e confere o nome da constraint no erro, mais o caso válido correspondente. Cobre, entre outros: saldo negativo, carteira duplicada, `UPDATE`, `DELETE` e `TRUNCATE` no ledger, aritmética errada do lançamento, lançamento duplicado por versão e por transação, lançamento que não bate com a carteira, com uma transação de outra carteira, `REJECTED` ou `LOSS` ou com a direção errada, saldo alterado sem lançamento e transação `PROCESSED` sem lançamento (os dois recusados **no commit**), lançamento que não parte do saldo em que o anterior terminou, primeiro lançamento que não parte de zero, lançamento sem anterior acima da versão 2, abertura fora da versão 1 e versão 1 que não é a abertura (com os casos válidos correspondentes), divergências forjadas entre saldo e ledger, `NaN` em cada coluna de valor, `PENDING_REFERENCE` sem referência, mudança em transação terminal, mudança de coluna de identidade, volta para `PENDING`, `DELETE` de transação e de carteira, as duas unicidades de transação, a segunda reversão `PROCESSED` da mesma referência (e que uma `REJECTED` não ocupa a vaga), a segunda `OPENING`, os `CHECK`s de coerência entre `status` e os campos opcionais, a unicidade da inbox e os `CHECK`s da outbox.
- **Migrations** (`test/integration/database/migrations.test.ts`). O que foi descrito em "Persistência", mais a leitura dos registros contra o schema migrado: `numeric(19,2)` como texto, `timestamptz(3)` como `Date` com milissegundos, `NULL` como `null` e `jsonb` como o mesmo objeto.
- **Executor de transações** (`test/integration/database/transaction-runner.test.ts`). Confirma o que o trabalho gravou; desfaz tudo e devolve o mesmo erro quando o trabalho lança; roda em `READ COMMITTED`; recusa `run` dentro de `run` com `NestedTransactionError`; lança `TransactionRequiredError` fora de `run`; duas transações em paralelo usam conexões diferentes e não veem o que a outra ainda não confirmou; o erro do driver (violação de `UNIQUE`, de `CHECK`, de uma das nossas triggers e a trigger adiada que levanta no `COMMIT`) sai de `run` como `PersistenceError`, com o código e a constraint, e um erro de domínio sai como o mesmo objeto; trabalho disparado sem `await` que sobrevive ao `run`, inclusive a um `run` desfeito, enxerga "nenhuma transação": a escrita tardia falha, a leitura e um `run` novo funcionam; e o executor funciona resolvido pelo container do NestJS sob o token `TRANSACTION_RUNNER`.
- **Repositório de carteiras e leitor do ledger** (`test/integration/wallet/`). Ida e volta de todos os campos (inclusive as datas com milissegundos); carteira duplicada vira `WalletAlreadyExistsError`; abertura com saldo e com saldo zero; `applyMovement` de crédito e de débito; versão defasada, e saldo diferente do gravado na mesma versão, viram `ConcurrentModificationError` sem gravar nada; um lançamento de abertura que não é da versão 1 ou que não parte de zero é recusado antes de qualquer SQL; toda escrita e `lockById` fora de `run` lançam `TransactionRequiredError`; ler depois de escrever na mesma transação devolve o estado novo; ids malformados dão "não encontrado"; `listEntries` pagina em ordem estável e recusa limites inválidos; `summarize` com zero lançamentos e com créditos e débitos. Em `wallet-lock.test.ts`, a trava de `lockById` com transações paralelas de verdade: a espera é provada pelo que o PostgreSQL informa (`pg_blocking_pids` e `NOWAIT`), nunca por um `sleep`.
- **Repositório de transações** (`test/integration/wagering/`). Cada um dos cinco estados é gravado e relido campo a campo; `update` de `PENDING_REFERENCE` para cada destino e de uma linha já terminal (`ConcurrentModificationError`); o saldo observado em moeda própria; os quatro valores de `conflict` do `DuplicateTransactionError`; `hasProcessedReversal` só verdadeiro para reversão `PROCESSED`; `findDuePendingReferences` respeita `now`, a ordem e o limite. Em `idempotency-concurrency.test.ts`, inserts simultâneos com a mesma chave, cada um na sua transação e na sua conexão: um grava e os outros falham com o erro tipado. Há uma variante com oito transações seguradas num portão até todas estarem abertas (para garantir que disputam de verdade, abaixo do tamanho do pool de conexões), uma com 50 em paralelo, uma com 50 cópias do mesmo pedido e uma com 50 pedidos distintos, que devem gravar todos.
- **Inbox e outbox** (`test/integration/messaging/`). `insertIfAbsent` devolve `true` e depois `false`; duas e cinco entregas simultâneas da mesma mensagem produzem exatamente um `true`, e uma entrega que espera devolve `false` se a primeira confirma e `true` se a primeira desfaz; `markProcessed` duas vezes lança `ConcurrentModificationError`, e `markProcessed` de uma mensagem cujo `messageId` tem o caractere NUL lança o erro do mapper sem chegar ao banco; `claimDue` ignora as publicadas e as que ainda não venceram e respeita ordem e limite; dois publishers simultâneos recebem conjuntos disjuntos; as linhas reivindicadas voltam a ficar disponíveis se a transação desfaz; o `payload` JSON volta igual.
- **Entre repositórios** (`test/integration/persistence/`). Cinco arquivos, que exercitam os repositórios juntos com o fluxo mínimo descrito em "Concorrência":
  - `atomicity.test.ts`: a atomicidade da seção 11 entre as cinco tabelas, a entrega repetida da seção 10 e a abertura de carteira com saldo, como descrito em "O que está provado e o que depende dos casos de uso", e a invariante final da seção 13.
  - `wallet-concurrency.test.ts`: o cenário da seção 8, a carteira muito disputada, a mesma aposta 50 vezes em paralelo, as carteiras diferentes em paralelo, os créditos e débitos intercalados e a invariante final da seção 13. As tentativas são transações reais em conexões diferentes, e a sobreposição é provada pelo que o PostgreSQL informa.
  - `hostile-input.test.ts`: textos hostis (aspas, barra invertida, `?`, `$1`, `$$`, comentário SQL, uma tentativa de `DROP TABLE`, curingas de `LIKE`, emoji e texto da direita para a esquerda, e textos no tamanho máximo de cada coluna) são gravados por cada repositório e relidos idênticos, sem outro efeito no banco. Buscas por textos de injeção que nunca foram gravados não acham nada e não dão erro, mesmo havendo linhas que uma tautologia casaria. Um caractere além do tamanho da coluna é recusado com o código 22001. O NUL e o surrogate isolado são recusados pelos mappers antes de qualquer SQL, as buscas por eles dizem "não encontrado" sem consultar, e dois textos que diferem só por um surrogate isolado são ambos recusados, em vez de gravados como a mesma chave. O NUL no payload da outbox é recusado pelo banco (22P05), e as conexões do pool continuam utilizáveis.
  - `text-arguments.test.ts`: um objeto de operador (`{ $ne: null }`, `{ $gt: '' }`, `{ $like: '%' }`), um array, `null`, `undefined`, um número ou um booleano nas três buscas por texto lança `TypeError`, dentro e fora de `run`, e as linhas "vítimas" continuam gravadas e achadas pelas chaves reais.
  - `error-logging.test.ts`: logar com o logger do projeto o erro que sai de `run` (uma carteira duplicada, uma violação de `CHECK`) não escreve o id do jogador nem o saldo, nem na cadeia de `cause`.
- **Unidade, sem banco.** Os mappers (ida e volta de cada tabela, valores desconhecidos que lançam erro, moedas misturadas que lançam erro, texto que não cabe no banco que lança erro), `money-columns`, `uuid`, `storable-text`, `persistence-errors`, os nomes dos arquivos de migration e o `src/architecture.spec.ts`.

## Limitações conhecidas

- A chegada de uma referência não antecipa a tentativa de quem a espera: a transação aguarda o instante já agendado, e o atraso extra pode chegar ao passo de backoff em que ela está (até 300 s). O limite de 10 tentativas (cerca de 18,5 minutos) é decisão nossa, e `REFERENCE_NOT_FOUND` quer dizer "não resolvida dentro do limite", inclusive quando a referência existe mas ainda esperava a sua própria. Ver "Worker de referências pendentes".
- O backoff não tem jitter, em nenhum dos três usos (a visibilidade das mensagens da fila, a outbox e a espera por referência). Muitas mensagens que falharam no mesmo instante (por exemplo, numa queda do broker) tentam de novo em sincronia. A escolha foi por previsibilidade e testabilidade.
- `gameId` não é comparado com o da referência, e um `REFUND` depois de uma `WIN` sobre a mesma `BET` continua aceito. Os motivos estão em "Política de referência".
- Só o worker de referências pendentes grava `FAILED` (com `INFRASTRUCTURE_FAILURE`), e `FAILED` não tem evento de integração: quem consome os eventos não é avisado de que uma transação terminou assim, e só uma consulta (o `GET` da transação, com `status: FAILED`) ou um reenvio (422) mostra. Nenhuma transação vira `FAILED` pela API nem pela fila.
- A moeda é validada só pelo formato (três letras maiúsculas), não contra a lista ISO-4217. A API aceita qualquer código com essa forma e abre carteira nele (por exemplo `XYZ`). O modelo é multi-moeda, e o desafio permite assumir só `BRL`.
- `src/architecture.spec.ts` confere as pastas listadas em "Camadas e fronteiras" por leitura do texto dos imports; uma pasta nova não é coberta até ser listada no teste, e os módulos de área, o `app.module.ts`, `src/workers` e `src/tools` ficam fora das regras de camada. Só a regra dos `*.record.ts` vale para todo o `src`. Um import só de tipo com `$` no nome ou com comentário dentro da cláusula escapa tanto das expressões regulares quanto do scanner, que ignora imports só de tipo.
- O emulador de SQS não é a AWS. Os testes fixam o comportamento observado na versão 1.5.44 do MiniStack; latência, limites de throughput e janelas de deduplicação reais não são reproduzidos. Em particular, não está provado na AWS: a janela de deduplicação (5 minutos na AWS; o emulador só foi observado dentro de segundos); o efeito de abortar um long poll (por isso o consumidor não aborta o recebimento no encerramento, ver "Encerramento: `SIGTERM`"); o que um receipt handle vencido faz numa fila FIFO (no emulador, `DeleteMessage` e a troca de visibilidade com o handle antigo respondem `ReceiptHandleIsInvalid` e a mensagem continua na fila); e os limites de tamanho de mensagem e de lote. O consumidor foi escrito para que o pior desses casos se resolva por uma entrega repetida e pela inbox.
- As credenciais do `docker-compose.yml` são fixas e fictícias. Servem ao ambiente local e não devem ser reaproveitadas.
- As portas do Compose são publicadas em todas as interfaces da máquina, o que é adequado apenas para desenvolvimento local.
- As provas com processos separados ainda não existem: três ou mais instâncias em processos separados, um processo morto com `SIGKILL` depois do commit e antes do ack ou da publicação, e o `SIGTERM` real chegando a um processo separado. Os testes da mensageria simulam a morte dentro do processo, e o Compose roda um serviço `app`. Ver "O que está provado e o que não está".
- Não há autenticação real: todo pedido é anônimo, e o ponto de extensão (`Authenticator`, `AuthGuard`) está descrito em "Autenticação". O desenho com um IdP externo não está implementado. Os endpoints que não são de um provedor (abrir carteira, reconciliar) ainda não têm um papel de operador definido.
- As métricas são contadores em memória, sem exposição (não há `/metrics`) e perdidas ao reiniciar. As que a seção 12 pede existem (fila, DLQ, retries, lag da outbox), mas só os testes as leem, e os histogramas têm unidades diferentes (`wager_transaction_processing_ms` em milissegundos, os dois novos em segundos).
- A `Idempotency-Key` é única globalmente, não por provedor: a `UNIQUE` é só sobre a chave. Com autenticação real, um provedor poderia ocupar o espaço de keys de outro e receber 409 numa key legítima. As mitigações naturais são tornar a unicidade por `(provider_id, idempotency_key)` ou exigir que a key comece com o `providerId` autenticado; nenhuma das duas está feita.
- Os erros do protocolo HTTP que o Node trata antes de o NestJS ver o pedido (linha de requisição malformada, cabeçalhos grandes demais) saem com a resposta padrão do Node, sem o corpo de erro único nem `correlationId`. Não há tratamento de `clientError`. Os erros do corpo e do caminho que chegam ao framework (JSON malformado, corpo acima de 100 KB, percent-encoding quebrado) usam o corpo padrão.
- Uma carteira muito disputada segura uma conexão do pool por operação enquanto espera a trava. Com mais de 20 operações simultâneas na mesma carteira numa instância, as demais esperam uma conexão por até 5 s e então recebem 503 (`POOL_EXHAUSTED`). Falhar rápido é intencional, mas o limite de vazão por carteira existe e é o trade-off da trava pessimista.
- Uma transação decidida e gravada com `FAILED` não muda por reenvio: o replay devolve o que está gravado. Uma em `PENDING_REFERENCE` também não é reavaliada pelo reenvio: o replay devolve o estado atual dela (202 enquanto espera, e o resultado final depois que o worker a decidiu). Um `404 WALLET_NOT_FOUND` num `POST /wagering/transactions` não grava nada, então a mesma requisição pode passar depois de a carteira existir.
- Os instantes (`createdAt`, `processedAt`, `occurredAt`, `createdAt` do lançamento) vêm do relógio de cada instância, e os relógios de instâncias diferentes não são sincronizados. A ordem confiável dentro de uma carteira é `walletVersion`, não a data; por isso o cursor do ledger e a ordenação do ledger usam a versão. O instante da decisão é lido sob a trava (ver "Casos de uso"), mas isso só alinha as datas à ordem da trava numa mesma instância.
- O dono da tabela e um superusuário conseguem desligar triggers (`ALTER TABLE ... DISABLE TRIGGER`), e com isso a imutabilidade do ledger e as demais guardas deixam de valer. O Compose usa um usuário só, que é dono das tabelas, então a trigger é o mecanismo de imutabilidade que existe hoje. Em produção o desenho seria outro: a aplicação conectaria com um papel que não é dono das tabelas e que não tem `UPDATE`, `DELETE` nem `TRUNCATE` sobre `wallet_ledger_entries` (e nem `DELETE` nas demais), e as migrations rodariam com um papel separado, o do job de setup. Esse desenho é decisão nossa e não está implementado. Pela mesma razão, o dono da tabela também burla a imutabilidade criando uma tabela filha por herança: as triggers da tabela-pai não valem para as linhas gravadas na filha.
- O MikroORM 7.2.12 não envia os valores como parâmetros ao servidor: ele os escapa no cliente (com uma função de escape portada do `libpq`) e manda o SQL pronto. Nosso código nunca concatena valor em SQL: tudo passa pela API do `EntityManager` ou por `?` nos dois SQLs crus, o de `summarize` e o que define os timeouts da transação (que só recebe números das constantes do código). Mas a proteção contra injeção de SQL é o escape da biblioteca, e não o servidor. Os testes cobrem ids malformados (inclusive um com aspas e `OR 1=1`), textos hostis gravados e relidos idênticos (aspas, barras invertidas, `?`, `$1`, `$$`, comentários, uma tentativa de `DROP TABLE`), buscas por textos de injeção e por objetos de operador que não devolvem a linha de ninguém, e o NUL e o surrogate isolado, que os repositórios recusam. A API valida o tamanho dos textos (100 caracteres, 255 na key) e recusa NUL e surrogate isolado com 400 antes de chegar ao banco, e o caso de uso repete essas conferências para o comando que não passa pela API.
- O `jsonb` não preserva a ordem das chaves: o `payload` da outbox volta com as chaves em outra ordem (o conteúdo e a ordem dos arrays se mantêm). Ninguém pode depender da ordem das chaves do payload, e os testes comparam por igualdade profunda.
- `version` e `wallet_version` são `integer`, cerca de 2,1 bilhões de movimentações por carteira. Um estouro vira erro do banco, não corrupção, mas não é tratado.
- A soma do ledger pode passar do intervalo do `Money`. `summarize` soma no banco em `numeric(38,2)` e converte para `Money`, então, se a soma de créditos ou de débitos de uma carteira passar de `99999999999999999.99`, lança `InvalidMoneyError`. Cada lançamento cabe no intervalo, a soma de muitos pode não caber. Na reconciliação isso exige créditos acumulados acima de 10^17 numa mesma carteira (o saldo nunca passa do máximo, mas o ledger só cresce); se acontecer, o erro não é tratado e a API responde 500 `INTERNAL_ERROR`, sem o relatório.
- Uma consulta que não recebe resposta é cortada pelo cliente (`query_timeout` de 20 s, ver "Consulta sem resposta") e a conexão é fechada. O custo é o prazo: com o PostgreSQL em silêncio, uma transação presa leva cerca de 20 s para falhar, e depois de um failover sem reset cada conexão morta do pool custa a um chamador no máximo um prazo, até o pool se renovar. Os 20 s ficam abaixo da visibilidade da fila e do `stop_grace_period` (30 s). O fechamento cobre só a forma de promessa de `query()` (a que o MikroORM usa) e depende de dois detalhes do `pg` 8.23, a mensagem exata do erro e o `end()`; por isso a versão é fixada e os testes de `query-timeout.test.ts` e `half-open-connections.test.ts` conferem o comportamento.
- Os timeouts do executor (5 s, 15 s e 30 s), o prazo de consulta do cliente (20 s) e o pool (20 conexões, espera de 5 s) são constantes do código, não configuração: mudá-los exige novo deploy. Não há retry de deadlock nem de nenhuma falha transitória no servidor, por decisão (ver "Sem retry automático no servidor"). Uma falha durante o `COMMIT` deixa o resultado incerto para o cliente; a mesma key reenviada resolve, como replay.
- O `down()` das migrations apaga dados: desfazer a primeira migration remove a tabela `wallets` com tudo o que ela guarda, e o mesmo vale para as outras. Reverter um banco que já tem dinheiro de verdade exige backup antes. O teste de migrations reverte um banco sem dados.
- `insert` e `update` de transação não conferem se o id é um `uuid` válido (só as buscas conferem): um id malformado sobe como `PersistenceError` com o código 22P02, sem tradução em erro tipado. E `outbox_messages.aggregate_id` é `uuid` enquanto o `IntegrationEvent` do domínio aceita qualquer texto: os eventos reais usam ids `uuid`, mas nada no tipo do domínio obriga.
- As regras de referência da seção 7 (mesmo provedor, mesmo jogador, mesma rodada, mesmo valor e tipo permitido) ficam no domínio, em `evaluateReference`, e o schema não as repete. Por isso o banco aceita, por exemplo, uma reversão com valor diferente do da referência se alguém a gravar por fora da aplicação. O que o schema amarra é a coerência entre transação, saldo e ledger, e a unicidade da reversão, não a regra de negócio que decide se a referência serve.
- `inbox_messages` e `outbox_messages` não têm trigger de imutabilidade: as linhas podem ser alteradas ou apagadas por SQL. Deixamos assim para permitir a retenção (apagar o que já foi publicado ou processado há tempo), que um dia será necessária. O ledger, as transações e as carteiras, que são o dinheiro, não aceitam isso.
- `claimDue` lê as pendentes em ordem de `occurred_at`, e o filtro por `next_attempt_at` é aplicado sobre elas. Com muito backlog de mensagens em backoff, ele percorre essas antes de achar as que já venceram. É um problema de escala, não de correção: o resultado é o certo, só fica mais lento.
- Datas fora do intervalo que o PostgreSQL aceita (anos de 1 a 9999) e `Invalid Date` viram erro do banco. Nenhum campo da API é data (os instantes vêm do relógio), então hoje a entrada externa não alcança isso; uma data vinda da fila precisaria ser validada.
- `outbox.update` e `transactions.update` supõem que a linha foi reivindicada (`claimDue`) ou que a carteira está travada na mesma transação. Sem isso, duas operações podem partir do mesmo estado e uma contagem de tentativas pode se perder, embora o `UPDATE` com guarda no `WHERE` impeça gravar sobre uma linha que já saiu do estado esperado.
- A guarda de versão da carteira protege a escrita do saldo, não as decisões que não movem saldo: uma rejeição por saldo insuficiente tomada com `findById` em vez de `lockById` passa sem erro. Os casos de uso decidem sempre com a carteira devolvida por `lockById`, mas isso é regra de uso: uma decisão futura que leia com `findById` passaria pelo schema sem erro. Ver "Duas guardas além da trava".
- A ordem dos eventos de uma mesma carteira não é garantida quando há mais de um publisher: a passada de um pode enviar eventos mais novos antes dos mais antigos que outro ainda tem na mão, e uma entrada que falhou e sai depois chega depois dos eventos mais novos. Quem consome os eventos precisa tolerar fora de ordem: todo evento tem `eventId`, e o `WalletBalanceChanged` leva `walletVersion`. Ver "Vários publishers".
- Uma mensagem de entrada perto do tamanho máximo do SQS (256 KB), somada aos atributos da cópia na DLQ, pode passar do limite. Só uma mensagem inválida chega perto disso (os campos válidos têm no máximo 100 caracteres e o envelope é estrito), mas então o envio da cópia explícita falha (`queue call failed`), a mensagem não é excluída e volta depois do backoff de um retry (1 s, 2 s, 4 s, ...), parando o grupo da carteira nesse intervalo, até o redrive do SQS movê-la para a DLQ depois de `maxReceiveCount` recebimentos (os dez se espalham por cerca de 8,5 minutos), sem o motivo e sem o detalhe, e com ela as mensagens de trás do grupo, sem avaliação: é a limitação descrita em "DLQ explícita e redrive do SQS".
- Se o envio explícito à DLQ falha, a mensagem recebe o backoff de um retry e o grupo não gira, mas as mensagens de trás dela são recebidas e liberadas junto com ela a cada tentativa e acumulam `ApproximateReceiveCount` sem avaliação. Só se o envio falhar durante toda a janela de tentativas (cerca de 8,5 minutos com 10 recebimentos) o redrive do SQS leva à DLQ a mensagem da frente e as de trás, sem motivo e, as de trás, sem avaliação. Nada se perde (ficam na DLQ, prontas para o redrive), e a contagem do SQS não foi observada na AWS. Ver "DLQ explícita e redrive do SQS".
- Uma passada do worker de referências que registra ao menos uma candidata é normal, mesmo que outra falhe: a que falhou continua vencida, é lida de novo na passada seguinte (1 s depois, ou na hora com o lote cheio) e deixa `pending reference resolution failed` a cada passada, enquanto as outras avançam. O backoff só entra quando nenhuma é registrada (ver "`REFERENCE_NOT_FOUND`, e quando uma transação vira `FAILED`").
- Não há ferramenta nem rotina nossa para reprocessar a DLQ. O corpo vai para lá sem alteração, justamente para que seja possível reenviá-lo depois de corrigido, mas quem faz isso é uma pessoa.
- O consumidor tem um laço por instância, com lote de 10 mensagens; a vazão não foi medida (não há teste de carga). Os workers dividem com a API o pool de 20 conexões de cada instância: o consumidor pode segurar até 10 (uma por grupo em tratamento), o publisher segura uma durante o envio do lote e o worker de referências uma por vez. Sob carga, as requisições HTTP esperam as conexões que sobram e, passados 5 s, recebem 503, o mesmo trade-off de "carteira muito disputada".
- Os workers não entram no readiness (ver "Quatro papéis em toda instância"): um laço preso não tira a instância de circulação. Os prazos por chamada existem para que ele não fique preso.
- O `stop()` do consumidor com o SQS pendurado tem prazo e teste (resolve cerca de um segundo depois do prazo de drenagem), mas o tempo de encerramento da aplicação inteira com mensagens em voo não foi medido por teste automatizado. O pior caso, uma conexão do banco que não volta, custa cerca de 20 s (uma transação presa), abaixo do `stop_grace_period` de 30 s, mas a soma com as outras fases da parada não foi medida; se passar de 30 s, o Compose envia `SIGKILL`, e o que estava em voo volta pela visibilidade (a inbox cobre a reentrega) ou é desfeito pelo PostgreSQL.
