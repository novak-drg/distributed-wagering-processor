# Stack e decisões da fundação

Este arquivo reúne a stack com as versões fixadas, a justificativa do ORM, do mapeamento do `Money` e da estratégia transacional, o emulador de SQS escolhido e as decisões de base do projeto: build, setup, migrations, configuração, health, logs, encerramento e testes de integração.

_Parte do detalhamento de [ARCHITECTURE.md](../../ARCHITECTURE.md)._

## Stack

| Item                                           | Escolha                                                                                                                         | Versão               |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| Runtime, gerenciador de pacotes e test runner  | Bun                                                                                                                             | 1.4.4                |
| Linguagem                                      | TypeScript em modo estrito                                                                                                      | 7.0.2                |
| Framework                                      | NestJS, adaptador Express                                                                                                       | 12.6.3               |
| ORM                                            | MikroORM, driver PostgreSQL                                                                                                     | 7.2.12               |
| Integração do MikroORM com o NestJS            | @mikro-orm/nestjs                                                                                                               | 7.1.0                |
| Banco                                          | PostgreSQL                                                                                                                      | 17.12                |
| Driver do PostgreSQL                           | pg                                                                                                                              | 8.23.1               |
| Mensageria                                     | AWS SQS, emulado pelo MiniStack                                                                                                 | 1.5.44               |
| Cliente do SQS                                 | @aws-sdk/client-sqs                                                                                                             | 3.1178.0             |
| Aritmética decimal exata (`Money`)             | decimal.js                                                                                                                      | 10.6.0               |
| Validação de configuração e da entrada HTTP    | zod                                                                                                                             | 4.6.7                |
| Verificação dos tokens de acesso (modo `oidc`) | jose                                                                                                                            | 6.2.18               |
| Rastreamento (opcional)                        | OpenTelemetry: `api` 1.10.0; `sdk-trace`, `core`, `resources` e `context-async-hooks` 3.1.1; `exporter-trace-otlp-http` 0.301.2 | seis pacotes diretos |
| Logs                                           | pino                                                                                                                            | 10.4.0               |
| Lint e formatação                              | Biome                                                                                                                           | 2.6.9                |
| Base exigida pelo NestJS                       | reflect-metadata e rxjs                                                                                                         | 0.2.2 e 7.8.2        |
| Tipos do Bun e módulo de testes do NestJS      | `@types/bun` e `@nestjs/testing`, só em desenvolvimento                                                                         | 1.4.5 e 12.6.3       |

Todas as dependências estão fixadas em versão exata e o `bun.lock` é versionado. Quem roda o projeto instala exatamente o que foi testado.

### MikroORM

A seção 4 pede que a escolha do ORM, o mapeamento do `Money` e a estratégia transacional sejam justificados aqui. As três justificativas seguem abaixo.

#### Por que MikroORM

A seção 4 aceita MikroORM ou TypeORM, indica o MikroORM como preferencial e exclui Prisma e os demais. Dos recursos que ela cita, usamos dois: `EntityManager.transactional()`, que abre a transação, confirma quando o trabalho termina e desfaz quando ele falha, e `LockMode`, que faz o ORM emitir `SELECT ... FOR UPDATE` (trava pessimista) e `FOR UPDATE SKIP LOCKED`. A reivindicação de uma transação pendente, com `FOR NO KEY UPDATE SKIP LOCKED`, é SQL escrito à mão. Não usamos o Unit of Work nem o Identity Map como mecanismo de gravação; o porquê está em [Estratégia transacional](#estratégia-transacional). Como o que precisamos o MikroORM já entrega e o enunciado o prefere, não houve motivo técnico para trocar de ORM. Ele também fornece o `Migrator` que roda as migrations de SQL escritas à mão.

#### Como o ORM é usado

- **Registros planos.** Cada tabela tem um registro definido com `defineEntity` (um arquivo `*.record.ts` em `infrastructure/persistence` de cada área). Os registros não usam decorators e não têm relações: uma chave estrangeira é uma coluna comum (`walletId` é um `uuid`, não um objeto `Wallet`). O domínio não conhece os registros.
- **Classes de domínio puras.** `Wallet`, `WagerTransaction` e os demais continuam sem importar MikroORM (o `src/architecture.spec.ts` confere). Deixar o ORM instanciar e alterar essas classes passaria por cima das factories e do congelamento dos objetos, e as invariantes da seção 6 deixariam de estar encapsuladas. Por isso há uma camada de tradução entre os dois.
- **Mappers puros.** São funções (`walletFromRow`, `walletToRow` e as equivalentes de cada tabela) sem acesso a banco. A leitura reconstrói o objeto de domínio por `rehydrate`, como manda a seção 6.0, sem validar de novo o que já foi validado ao gravar. Duas conversões ficam nos mappers: `NULL` do banco vira `undefined` no domínio (o ORM devolve `null`) e um valor de `kind`, `status`, `direction` ou `failure_code` que não existe no domínio lança `Error`, porque dado corrompido deve falhar alto em vez de virar um objeto errado. Na gravação, os mappers também lançam `Error` para um texto que o PostgreSQL não guardaria igual ao original (ver [Convenções de tipo](persistence.md#convenções-de-tipo)).

#### Mapeamento do `Money`

A seção 6.1 permite guardar valor e moeda em colunas separadas. O mapeamento é:

| No domínio                                      | No registro                              | No banco                                                |
| ----------------------------------------------- | ---------------------------------------- | ------------------------------------------------------- |
| `Money` (valor e moeda)                         | `string` com 2 casas e `string` da moeda | `numeric(19,2)` e `varchar(3)`                          |
| Saldo observado da transação                    | par de colunas próprio, anulável         | `observed_balance_amount` e `observed_balance_currency` |
| Valor, saldo antes e saldo depois do lançamento | três `string` e uma moeda                | três `numeric(19,2)` e uma coluna `currency`            |

- **Nunca `number`.** A restrição 1 da seção 5 proíbe dinheiro em `number`. No registro a coluna é declarada como decimal lido como `string` (`p.decimal('string')`), e um teste confere que o valor `7.5` gravado é lido como `"7.50"` e que `"99999999999999999.99"` volta sem perder um dígito (um `number` perderia). A gravação usa `amountColumn(money)` (o texto com 2 casas de `toJSON()`) e a leitura usa `moneyFromColumns(amount, currency)`, que passa por `Money.from`: um valor armazenado que não seja um dinheiro válido lança `InvalidMoneyError` em vez de entrar no domínio. As somas de lançamentos não passam por `moneyFromColumns`: são lidas por `MoneySum.from` (ver [Somas (`MoneySum`)](domain.md#somas-moneysum)). `amountColumn` e `moneyFromColumns` ficam em `src/database/money-columns.ts`; o `p.decimal('string')` está nos registros, como em `src/wallet/infrastructure/persistence/wallet.record.ts`.
- **Por que `numeric(19,2)`.** É decimal exato, e a escala de 2 casas vem do tipo da coluna. O 19 é a soma de 17 dígitos inteiros e 2 decimais, o mesmo intervalo que o `Money` aceita (até `99999999999999999.99`). Assim todo `Money` válido cabe na coluna, e um resultado fora do intervalo já falha no `Money` antes de chegar ao banco. Um cuidado: o PostgreSQL arredonda em silêncio um valor com mais casas que a coluna. A barreira contra isso é o `Money`, que recusa 3 casas na entrada; o schema não tem `CHECK` de escala.
- **Alternativa descartada: inteiro em centavos (`bigint`).** Também é exato, mas a escala ficaria implícita no código, e qualquer consulta ou relatório feito direto no banco teria de lembrar de dividir por 100. Com `numeric(19,2)` o valor lido no banco é o valor do domínio.
- **Uma moeda por linha onde as moedas são sempre iguais.** O saldo da carteira usa a coluna `currency` da própria carteira. Os três valores do lançamento (`amount`, `balance_before`, `balance_after`) dividem uma única coluna `currency`, porque o domínio já exige a mesma moeda nos três. Duas colunas de moeda permitiriam gravar uma linha incoerente. Se um objeto chegar ao mapper com moedas misturadas, `walletToRow` e `ledgerEntryToRow` lançam `Error`: gravar assim perderia uma moeda em silêncio.
- **O saldo observado tem moeda própria.** Uma transação rejeitada por `CURRENCY_MISMATCH` observa o saldo da carteira, que está em outra moeda que a da transação. Por isso `wager_transactions` guarda `observed_balance_amount` e `observed_balance_currency` como um par: dois `CHECK` cuidam disso: um exige que os dois existam ou que os dois sejam nulos, e o outro exige que uma transação `PROCESSED` tenha saldo observado na moeda dela.

#### Estratégia transacional

- **Uma porta e uma implementação.** Os casos de uso dependem da porta `TransactionRunner` (`src/shared/transaction-runner.ts`), que tem um único método, `run(work)`: confirma a transação quando `work` termina e a desfaz quando `work` lança. Um erro que não vem do driver sai intacto, com a mesma classe; um erro do driver sai convertido, como descrito mais abaixo em "Erros do banco saem como `PersistenceError`". O `MikroOrmTransactionRunner` implementa a porta com `em.fork().transactional(...)`. O domínio e os casos de uso não importam MikroORM. Os timeouts de cada transação, o pool e a classificação de falhas transitórias também vivem no executor e estão em [Executor de transações: timeouts, pool e falhas transitórias](concurrency.md#executor-de-transações-timeouts-pool-e-falhas-transitórias).
- **`AsyncLocalStorage`.** O `EntityManager` da transação fica guardado em um `AsyncLocalStorage` (o mesmo mecanismo que já carrega o `correlationId` nos logs). Os repositórios o encontram sem receber a transação por parâmetro. A alternativa, passar o objeto da transação por todo método, poluiria as portas dos repositórios com um tipo do ORM. O contexto guardado traz uma marca de atividade, que o executor desliga quando o trabalho de `run` termina. Trabalho disparado sem `await` que ainda esteja rodando depois disso enxerga "nenhuma transação": uma escrita lança `TransactionRequiredError`, uma leitura usa um `EntityManager` descartável e um `run` novo abre uma transação nova. Sem a marca, esse trabalho esquecido herdaria o contexto e faria todo `run` seguinte lançar `NestedTransactionError`.
- **`READ COMMITTED`, explícito.** O executor abre a transação com `IsolationLevel.READ_COMMITTED`. O motivo é a trava por carteira (ver [Concorrência](concurrency.md#concorrência)): quem espera a trava, ao ser liberado, relê a linha já confirmada por quem estava na frente e segue com o saldo certo. Em `REPEATABLE READ` essa mesma espera terminaria em erro de serialização e exigiria retry. Escrever o nível no código, em vez de confiar no padrão do servidor, impede que uma mudança de configuração do banco mude o comportamento; um teste confere com `SHOW transaction_isolation`.
- **Sem transação aninhada.** Chamar `run` dentro de `run` lança `NestedTransactionError`. A transação de fora só é desfeita se esse erro se propagar até o fim do trabalho dela; quem o captura segue normalmente na transação de fora. O trabalho de uma transação de negócio também não usa savepoints (pontos de salvamento dentro de uma transação): uma falha desfaz a transação inteira. A unidade atômica da seção 6.5 é uma transação SQL, e aninhar sugeriria que parte dela pode ser desfeita sozinha. Decisão nossa. O único savepoint do código é o do teste das carteiras livres na leitura das pendentes vencidas, desfeito antes da leitura para soltar as travas que o teste pegou (`src/wagering/infrastructure/persistence/mikro-orm-wager-transaction.repository.ts`; ver ["Worker de referências pendentes"](messaging.md#worker-de-referências-pendentes)).
- **Escrita e trava exigem transação.** Toda escrita e toda leitura com trava pedem o `EntityManager` por `transactionalEntityManager()`, que lança `TransactionRequiredError` fora de `run`. Falhar alto é o ponto: fora de uma transação a escrita seria confirmada sozinha e a trava de `SELECT ... FOR UPDATE` seria solta na mesma hora, o que quebraria a atomicidade e a exclusão mútua sem nenhum aviso. Leituras simples usam `entityManager()`, que dentro de `run` devolve o da transação e fora dela devolve um `EntityManager` descartável, para uma única consulta em auto-commit.
- **Statements explícitos, sem `persist` e `flush`.** Os repositórios escrevem com `em.insert`, `em.insertMany`, `em.nativeUpdate` (um `UPDATE` com guarda no `WHERE`, que informa quantas linhas afetou) e, na inbox, um `INSERT ... ON CONFLICT DO NOTHING` montado pelo query builder. A outbox atualiza várias linhas de uma vez com um `UPDATE ... FROM (VALUES ...)` escrito à mão, e as consultas com SQL próprio, como a reivindicação com `FOR NO KEY UPDATE SKIP LOCKED` e a leitura das pendentes vencidas (que reveza as carteiras e deixa de fora, sem esperar, as que outra sessão está segurando), passam por `em.execute`.

  Não usamos o modo normal do MikroORM, em que se alteram objetos e o `flush` do Unit of Work decide o que gravar. Há dois motivos. Primeiro, o `flush` decide a ordem dos statements (inserts antes de updates) e aqui a ordem é regra: a trigger do ledger só aceita um lançamento se a carteira já foi atualizada. Segundo, uma violação de constraint só apareceria no `flush`, longe do código que a causou; com o statement explícito o erro sai na linha exata e o repositório pode traduzi-lo em um erro tipado. `em.transactional()` ainda chama `flush()` no fim, mas como nenhum repositório faz `persist`, não há nada a gravar.
- **Leituras que ignoram o Identity Map.** O Identity Map é o cache que o `EntityManager` mantém dos objetos já carregados: uma segunda leitura da mesma linha devolve o mesmo objeto, sem consultar o banco. Como as escritas dos repositórios passam por fora do Unit of Work, esse cache não saberia delas e devolveria um registro velho. Por isso toda leitura dos repositórios usa `disableIdentityMap: true`. Os testes conferem que ler depois de escrever, na mesma transação, devolve o estado novo.
- **O custo, dito com franqueza.** Abrimos mão da detecção automática de mudanças e do cache do Identity Map, que são justamente o que muita gente procura num ORM. Em um caminho de dinheiro não queremos nenhum dos dois: um cache pode devolver saldo velho e uma gravação automática esconde a ordem e o momento do `UPDATE`. O preço é escrever os statements à mão e tratar o número de linhas afetadas.
- **Ordem obrigatória dos statements.** As triggers, as chaves estrangeiras e as travas fixam a ordem:
  1. Abrir carteira: inserir a `wallets`; se o saldo inicial é maior que zero, inserir a transação `OPENING` (já `PROCESSED`), depois o lançamento de abertura, que exige a transação e a carteira já gravadas, e só então a contrapartida da casa, que exige o lançamento.
  2. Aplicar uma transação: travar a carteira (`lockById`) antes de qualquer insert que a referencie (só a leitura pela `Idempotency-Key` pode vir antes: uma key já gravada responde sem pedir a trava, e um pedido da API que encontraria a fila da carteira cheia faz essa leitura numa transação curta própria, antes de entrar na fila); fazer as leituras; gravar a transação já no estado decidido (`insert`; só o worker de referências faz `update`, ao resolver uma transação em `PENDING_REFERENCE`); depois, se houve movimentação, `applyMovement`, que atualiza a carteira e em seguida insere o lançamento (a trigger do ledger só o aceita com a carteira já atualizada e com a transação já `PROCESSED`) e a contrapartida da casa (a trigger do espelho só a aceita com o lançamento já gravado).
  3. Quando a entrada vem da fila, a inbox vem primeiro e a carteira depois. A ordem completa é: `inbox.insertIfAbsent` → `transactions.findByIdempotencyKey` (uma key já gravada responde aqui, sem pedir a trava; a entrega avaliada de novo pula esta leitura) → `wallets.lockById` → leituras → `transactions.insert` → `wallets.applyMovement` (o `UPDATE` da carteira, o lançamento e a contrapartida) → `outbox.insertAll` → `inbox.markProcessed`.

  Antes dessas ordens, ainda fora da transação, vem a admissão por carteira (ver [Casos de uso](use-cases-and-api.md#aplicar-transação)): ela não escreve nada, só limita quantas execuções de uma carteira seguram conexão ao mesmo tempo.

  O motivo das duas regras de ordem (a carteira antes de qualquer insert que a referencie, a inbox antes da carteira) é evitar deadlock, e está em [Trava pessimista por carteira](concurrency.md#trava-pessimista-por-carteira). A outbox não tem chave estrangeira nem trigger que a prendam a um ponto exato, e entra depois das gravações da carteira. O caso de uso de aplicar transação segue essa ordem (ver [Casos de uso](use-cases-and-api.md#casos-de-uso)), e os testes entre repositórios (ver [Testes de persistência](tests.md#testes-de-persistência)) também: o de atomicidade com a inbox primeiro, o de concorrência (que não passa pela fila) travando a carteira primeiro.
- **Erros do banco saem como `PersistenceError`.** Todo erro do driver que sai de `run`, inclusive o do `COMMIT` (onde chegam as triggers adiadas), é convertido. Se uma nova tentativa pode vencê-lo, vira um `TransientFailureError` (ver [Executor de transações: timeouts, pool e falhas transitórias](concurrency.md#executor-de-transações-timeouts-pool-e-falhas-transitórias)); qualquer outro passa por `toPersistenceError` e vira um `PersistenceError` (`src/shared/errors.ts`), que carrega só o código (o SQLSTATE ou, num erro de conexão, o nome curto do erro, como `ECONNREFUSED`; `UNKNOWN` quando nenhum dos dois serve), o nome da constraint e a tabela. O motivo é a seção 12, que proíbe dado sensível em log: o erro do PostgreSQL traz em `detail` a chave duplicada ou a linha inteira que violou um `CHECK`, com id do jogador e saldo, e o MikroORM repete isso na mensagem. A conversão descarta mensagem, detalhe e erro original.

  Os erros tipados dos repositórios (`WalletAlreadyExistsError`, `DuplicateTransactionError`) levam um `PersistenceError` como `cause`, nunca o erro cru. Qualquer erro que não seja do driver (de domínio, tipado, de programação) sai como está.

  Leituras feitas fora de `run` propagam o erro do driver como está: depois das guardas de texto (ver [Repositórios e seus erros](persistence.md#repositórios-e-seus-erros)) elas só falham por infraestrutura, e embrulhar cada leitura não compensava. Quem logar um erro de driver capturado fora de `run` deve passá-lo antes por `toPersistenceError`. Os casos de uso nunca leem fora de `run` (ver [Casos de uso](use-cases-and-api.md#casos-de-uso)), então nenhum erro cru de driver chega à API.
- **Depois de uma violação de unicidade.** No PostgreSQL, um erro dentro de uma transação a invalida: todo comando seguinte é recusado até o `ROLLBACK`. Por isso o repositório só traduz o erro (`DuplicateTransactionError`, `WalletAlreadyExistsError`) e quem chama deixa a transação desfazer e decide fora dela o que fazer (reler, tratar como replay ou conflito). Nunca se continua na mesma transação depois de um erro do banco.

### MiniStack no lugar do LocalStack

A seção 4 aceita os dois. As imagens atuais do LocalStack exigem um token de autenticação, mudança que entrou em vigor em março de 2026. Com ele, quem for rodar o projeto teria de criar uma conta antes de rodar `docker compose up`. O MiniStack é de código aberto e sobe sem conta.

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

A seção 4 pede migrations versionadas e reversíveis, e a restrição 9 exige que unicidade, imutabilidade e não-negatividade sejam garantidas pelo schema. Constraints, índices parciais e triggers são parte do desenho, então são escritos explicitamente, e não gerados por comparação automática entre entidades e banco.

Cada migration roda dentro de uma transação. O `down()` é obrigatório: a classe base do MikroORM não o declara abstrato, então esquecê-lo compila sem erro e só falha na hora de reverter, com `This migration cannot be reverted`. Um teste de unidade confere o nome de cada arquivo e a presença do `down()`. As dez migrations do projeto estão descritas em [Persistência](persistence.md#persistência).

### Configuração validada na subida

Todas as variáveis de ambiente passam por um schema, e são obrigatórias, menos as opcionais abaixo. As três `OIDC_*` são lidas, e então obrigatórias, só quando `AUTH_MODE` é `oidc` (ver [Autenticação](authentication.md#autenticação)). Das demais, duas são opcionais. `OTEL_EXPORTER_OTLP_ENDPOINT` liga o rastreamento (ver [Rastreamento (OpenTelemetry)](observability.md#rastreamento-opentelemetry)); ausente ou vazia, ele fica desligado. `DATABASE_POOL_MAX` é o número de conexões do pool de cada instância, um inteiro de 1 a 100; ausente, vale 20.

Fora do pool, cada instância abre uma conexão para os gauges de métrica e outra para o readiness (ver "[Liveness e readiness separados](#liveness-e-readiness-separados)"), então instâncias × (`DATABASE_POOL_MAX` + 2) tem de caber no `max_connections` do PostgreSQL (100 por padrão, que o Compose mantém): com o padrão são 22 conexões por instância e 66 com três. O pool também dimensiona as vagas por carteira da admissão, um quinto dele, no mínimo 1 (ver [Casos de uso](use-cases-and-api.md#aplicar-transação)).

Configuração inválida derruba o processo na inicialização com um único erro que lista cada variável e o motivo. O erro cita só os nomes, nunca os valores, porque algumas variáveis são credenciais.

Além das regras de cada variável, `loadConfig` confere que `SQS_WAGER_QUEUE_NAME`, `SQS_WAGER_DLQ_NAME` e `SQS_EVENTS_QUEUE_NAME` são três nomes diferentes, e recusa a subida com o mesmo erro se dois forem iguais (`SQS_WAGER_DLQ_NAME: must differ from SQS_WAGER_QUEUE_NAME`, por exemplo; a mensagem cita as variáveis, não os nomes). Uma DLQ igual à fila de entrada mandaria a mensagem recusada de volta para onde ela falhou, sem fim, e uma fila de eventos igual à de entrada faria o consumidor ler os eventos que o publisher envia.

Na aplicação, a alternativa de valores padrão dentro do código foi descartada: uma variável esquecida em produção cairia silenciosamente em um valor de desenvolvimento. A exceção é o tamanho do pool, cujo padrão de 20 não é um valor de desenvolvimento: é o dimensionamento que cabe no `max_connections` padrão com três instâncias, e esquecer a variável não leva a lugar nenhum que a configuração explícita não leve. As ferramentas de diagnóstico de `tools/` são a outra exceção: `check-observability` e `get-token` assumem as portas de desenvolvimento do Compose quando a variável não está definida.

### Liveness e readiness separados

As seções 9 e 12 pedem os dois.

- `GET /health/live` responde 200 sem consultar nenhuma dependência. Diz apenas que o processo está de pé. Os dois endpoints de health, assim como o `/metrics`, são abertos: ficam fora da autenticação em qualquer modo (ver [Autenticação](authentication.md#autenticação)).
- `GET /health/ready` consulta PostgreSQL e SQS em paralelo, com limite de 2 segundos para cada um (o PostgreSQL, por uma conexão própria, descrita abaixo). Estourado o prazo, as chamadas ao SQS são abortadas e deixam de ficar pendentes; o check do PostgreSQL não usa esse sinal, e os timeouts do pool próprio o limitam. Responde 200 se os dois estão acessíveis e 503 caso contrário, indicando qual falhou. O corpo continua `{ status, checks: { postgres, sqs } }`.

A aplicação inicia mesmo com o PostgreSQL fora do ar e passa a responder 503 no readiness. Derrubar o processo nesse caso causaria um ciclo de reinícios que não ajuda em nada, porque o problema está fora dele.

O PostgreSQL é conferido com `select 1` por um pool próprio de uma só conexão (`application_name` `wagering-health`, em `src/observability/health/checkers.ts`), fora do pool das requisições. A conexão, o statement e a resposta ficam todos limitados ao prazo do check, 2 s. A razão é que, num check pelo pool das requisições, as 20 conexões esperando a trava de uma carteira fariam o readiness expirar e ler "postgres fora do ar" com o banco no ar; com a conexão própria ele continua respondendo 200 nessa situação. Uma conexão que falhou no check é fechada, não reaproveitada, e o pool do readiness fecha quando a aplicação encerra, depois do servidor HTTP, para nenhum check começar depois disso.

O readiness confere a existência das três filas (um `GetQueueUrl` para cada uma, em paralelo, dentro dos mesmos 2 segundos), e não só se o endpoint do SQS responde. Um SQS acessível mas sem uma das filas ainda é um ambiente em que a aplicação não consegue trabalhar: sem a fila de transações o consumidor não recebe nada, sem a DLQ ele não consegue mandar nada para ela, e sem a fila de eventos o publisher não publica. Os workers de segundo plano não entram no readiness (ver [Quatro papéis em toda instância](messaging.md#quatro-papéis-em-toda-instância)). Quando a instância começa a encerrar, o readiness passa a responder 503 com `status: shutting_down`, para que um balanceador a tire de circulação enquanto as rotas de negócio ainda respondem (ver [Health](observability.md#health), em [Logs e métricas](observability.md#logs-e-métricas)).

### Logs estruturados

A seção 12 pede logs em JSON com identificadores de correlação e sem dados sensíveis.

- Uma linha JSON por evento, com `level` em texto, `time` em ISO-8601, `service`, `hostname` (o id do container quando roda em container; o nome da máquina nos processos do host) e `pid`, para dizer qual instância escreveu a linha.
- O `correlationId` vem do header `x-correlation-id` ou é gerado, fica em um `AsyncLocalStorage` e é acrescentado automaticamente a toda linha de log da requisição. Nenhuma função precisa recebê-lo por parâmetro.
- O header só é aceito se for curto e formado por caracteres seguros. Ele é devolvido na resposta e escrito nos logs, então aceitar qualquer conteúdo abriria espaço para injeção de linhas de log.
- O log de requisição registra método, caminho, status e duração. Corpo, cabeçalhos e query string nunca são registrados.

Os demais campos pedidos pela seção 12 (`messageId`, `transactionId`, `walletId`, `providerId`) entram nas linhas dos casos de uso. Os campos de cada linha, o que nunca é registrado e as métricas estão em [Logs e métricas](observability.md#logs-e-métricas).

### Encerramento

Ao receber `SIGTERM`, o NestJS para os workers de segundo plano (o consumidor devolve ou conclui as mensagens em andamento, como a seção 10 pede), depois fecha o servidor HTTP e as conexões, e o container termina com código 0. A ordem e os prazos estão em [Encerramento: `SIGTERM`](messaging.md#encerramento-sigterm), dentro de [Mensageria](messaging.md#mensageria). O pior caso da parada inteira, com um pedido cortado esperando trava, é de cerca de 34 s, dentro dos 45 s do `stop_grace_period` das instâncias no Compose; só com o banco sem responder ela pode passar disso e levar `SIGKILL`. A conta e o que acontece nesse caso estão lá.

O fechamento do servidor HTTP não depende de os clientes largarem as conexões. O `src/main.ts` cria a aplicação com o `DrainingExpressAdapter` (`src/http/draining-express-adapter.ts`), o adaptador Express do NestJS com outro `close()`: ele deixa de aceitar conexões, fecha na hora as ociosas, responde com `Connection: close` a cada pedido em andamento e a cada pedido novo que chegue por uma conexão já aberta (cada conexão fecha logo depois da sua resposta normal) e, se depois de 10 s (`HTTP_DRAIN_TIMEOUT_MS`, o mesmo prazo que o consumidor dá a uma mensagem, porque um pedido espera as mesmas travas) ainda sobrar conexão, fecha todas, a de um pedido ainda em andamento inclusive.

Com o `server.close()` do NestJS sozinho, a conexão ocupada no instante do fechamento ficava aberta depois da resposta, e um cliente que a reutilizava (o pool do `fetch`, um balanceador, um health check a cada 150 ms) segurava o fechamento até o `SIGKILL` do Compose, aos 30 s do prazo de então, com código 137. Medido no Compose, com um pedido esperando uma trava e um health check keep-alive: antes, 137 aos 30 s nas três instâncias; depois, código 0 em 5,0 a 9,7 s (medido antes de o consumidor passar a receber uma mensagem por vez).

O encerramento escreve `http server closing` (`requestsInProgress`) ao começar o fechamento e, só se o prazo vencer, `http server drain timed out` (`warn`, com `timeoutMs` e `requestsInProgress`): o pedido que ainda estava em andamento fica sem resposta, e o provedor reenvia com a mesma `Idempotency-Key`, que aplica uma vez só.

Entre o `SIGTERM` e o fim dos workers (até cerca de 11 s) a instância ainda aceita e atende conexões novas, com o readiness em 503, de propósito, para o balanceador ter tempo de tirá-la de circulação.

### Testes de integração contra containers reais

A seção 13 exige PostgreSQL e emulador de SQS reais, e trocar os dois por mocks é falha eliminatória na seção 14. Os testes de integração rodam contra os containers do Compose. Os testes de unidade ficam ao lado do código e não precisam de infraestrutura. Os de persistência estão descritos em [Testes de persistência](tests.md#testes-de-persistência).
