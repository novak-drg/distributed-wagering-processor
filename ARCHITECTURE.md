# Arquitetura

Este documento registra as decisões técnicas do projeto, as alternativas descartadas e as limitações conhecidas. Ele cresce junto com o código e só descreve o que já está implementado. O enunciado está em [`docs/CHALLENGE.md`](docs/CHALLENGE.md); as seções citadas abaixo são dele.

## Estado atual

Fundação. A aplicação sobe com configuração validada, logs estruturados, health checks, executor de migrations e criação das filas. Ainda não há regra de negócio.

## Stack

| Item                                          | Escolha                         | Versão |
| --------------------------------------------- | ------------------------------- | ------ |
| Runtime, gerenciador de pacotes e test runner | Bun                             | 1.4.4  |
| Linguagem                                     | TypeScript em modo estrito      | 7.0.2  |
| Framework                                     | NestJS, adaptador Express       | 12.6.3 |
| ORM                                           | MikroORM, driver PostgreSQL     | 7.2.12 |
| Banco                                         | PostgreSQL                      | 17.12  |
| Mensageria                                    | AWS SQS, emulado pelo MiniStack | 1.5.44 |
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

## Limitações conhecidas

- O emulador de SQS não é a AWS. Os testes fixam o comportamento observado na versão 1.5.44 do MiniStack; latência, limites de throughput e janelas de deduplicação reais não são reproduzidos.
- As credenciais do `docker-compose.yml` são fixas e fictícias. Servem ao ambiente local e não devem ser reaproveitadas.
- As portas do Compose são publicadas em todas as interfaces da máquina, o que é adequado apenas para desenvolvimento local.
