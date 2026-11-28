# Autenticação (diferencial opcional)

Este arquivo cobre a autenticação opcional da API: os dois modos escolhidos por `AUTH_MODE`, o ponto de extensão que isola o provedor de identidade, a verificação dos tokens do Keycloak, as rotas abertas e o que a identidade autoriza. Também registra os testes que provam esse comportamento. _Parte do detalhamento de [ARCHITECTURE.md](../../ARCHITECTURE.md)._

## Autenticação

A seção 2 do enunciado deixa a autenticação a cargo de quem implementa e não prescreve mecanismo, mas, se ela for implementada, espera que se integre um provedor de identidade externo, sem tabela própria de usuários nem hash de senha. É o que existe: o Keycloak (OIDC) emite os tokens, e a aplicação só os verifica. Há dois modos, escolhidos por `AUTH_MODE`, uma variável **obrigatória e sem valor padrão**, para que uma API sem autenticação tenha de ser pedida de forma explícita:

| `AUTH_MODE` | O que faz                                                                                                                     | Quando usar                                                                      |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `anonymous` | Todo pedido é `{ subject: 'anonymous' }`, sem `providerId`. É o que o `docker compose up` sobe e o que o `.env.example` traz. | O padrão do ambiente de avaliação: os `curl` do `README.md` funcionam sem token. |
| `oidc`      | Exige `Authorization: Bearer <token>` de um token de acesso do Keycloak, em todo endpoint menos o health e o `/metrics`.      | O profile `auth` do Compose (`bun run auth:up`).                                 |

No modo `oidc`, `OIDC_ISSUER` (o `iss` que o provedor escreve nos tokens), `OIDC_AUDIENCE` (o que `aud` tem de conter: esta API) e `OIDC_JWKS_URL` (de onde vêm as chaves públicas) passam a ser obrigatórias. As duas URLs só aceitam `http:` ou `https:` e recusam usuário e senha na URL (o emissor sai no log de arranque, e uma credencial não tem lugar nele). Uma configuração inválida derruba a subida com a linha `fatal` que nomeia a variável, nunca o valor. A linha `authentication configured` diz o modo e, no `oidc`, o emissor e a audiência.

### O ponto de extensão

O ponto de extensão que a seção 2 pede continua sendo o desenho: nenhum controller nem caso de uso conhece o Keycloak.

| Peça                                         | O que faz                                                                                                                                                                         |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Authenticator` (token `AUTHENTICATOR`)      | Porta: recebe os headers do pedido e devolve um `Principal` (`subject` e, se a identidade for de um provedor, `providerId`) ou lança `UnauthenticatedError`.                      |
| `AnonymousAuthenticator`                     | A implementação do modo `anonymous`.                                                                                                                                              |
| `OidcAuthenticator`                          | A do modo `oidc`, descrita abaixo. `createAuthenticator` escolhe uma ou outra pela configuração, sem nenhuma chamada de rede na construção.                                       |
| `AuthGuard` (global, `APP_GUARD`)            | Roda antes de todo controller, chama o `Authenticator` e guarda o `Principal` no pedido. Recusa contextos que não sejam HTTP.                                                     |
| `@Public()`                                  | Marca uma rota ou controller que o guard deixa passar sem autenticar. Aplicado ao `HealthController` e ao `MetricsController`: ficam abertos, como a seção 2 manda para o health. |
| `assertProviderAccess` e `canAccessProvider` | Ligam a identidade ao `providerId` do pedido: um `Principal` com `providerId` só age para esse provedor. Sem `providerId` (o anônimo), nunca nega.                                |
| `assertIdempotencyKeyNamespace`              | Um `Principal` com `providerId` só usa `Idempotency-Key` que comece com `<providerId>:`. O anônimo não tem restrição.                                                             |

### O fluxo com o Keycloak

1. O provedor pede um token ao Keycloak pelo fluxo de credenciais de cliente (cada provedor é um cliente) e o envia em `Authorization: Bearer`. `bun run --silent auth:token -- --client provider-a` faz o pedido e imprime só o token.
2. O `OidcAuthenticator` valida o token e transforma a claim `provider_id` em `Principal.providerId`. O `providerId` vem **só do token**: nunca do corpo, de header ou da query.
3. A partir daí as checagens de provedor valem: em `POST /wagering/transactions`, o `providerId` do corpo tem de ser o do token (403 `PROVIDER_ACCESS_DENIED`) e a `Idempotency-Key` tem de começar com `<providerId>:` (400 `INVALID_REQUEST`, campo `Idempotency-Key`); em `GET /providers/:providerId/...`, o `providerId` do caminho tem de ser o do token (403); em `GET /wagering/transactions/:transactionId`, uma transação de outro provedor é tratada como inexistente (404, para não revelar que o id existe). A ordem em `POST` é: a key, o corpo, o provedor, o prefixo da key. A key é conferida primeiro quanto à forma, que vale também no modo `anonymous` e na fila: só ASCII imprimível, sem espaço nas pontas, de 1 a 255 caracteres, sem `internal:` (ver "[`Idempotency-Key`](use-cases-and-api.md#idempotency-key)"); o prefixo `<providerId>:` é a regra a mais do modo `oidc`.

O realm importado (`infra/keycloak/wagering-realm.json`) tem dois clientes de credenciais de cliente, `provider-a` e `provider-b`, cada um com um mapper que escreve a claim `provider_id` fixa e outro que acrescenta a audiência `wagering-api`. Os tokens duram 300 s. O Keycloak do profile é o 26.8.2 em modo de desenvolvimento (`start-dev`), com a imagem oficial e sem conta nem token para baixar.

### O que o autenticador confere

Um token é aceito só se passar por todas estas conferências, com a biblioteca `jose` (versão fixada) fazendo a verificação criptográfica:

| Conferência         | Regra                                                                                                                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cabeçalho           | `Authorization` como texto único no formato `Bearer <token>` (o esquema em qualquer caixa; o token só com caracteres de base64url e pontos, de até 8192). Ausente, em forma de lista ou fora do formato: 401. |
| Assinatura          | Só `RS256`, com uma chave do `OIDC_JWKS_URL`. Qualquer outro algoritmo é recusado.                                                                                                                            |
| `iss` e `aud`       | O emissor é igual a `OIDC_ISSUER`; `aud` contém `OIDC_AUDIENCE`.                                                                                                                                              |
| `exp`, `iat`, `sub` | Os três obrigatórios; `sub` é um texto não vazio. Tolerância de 5 s no `exp` e no `nbf`, e nenhuma além disso.                                                                                                |
| `typ`               | Tem de ser `Bearer`, o tipo de um token de acesso: um token de ID ou de refresh do mesmo realm, que carregaria as mesmas claims, é recusado.                                                                  |
| `provider_id`       | Texto de 1 a 100 caracteres de `A-Z a-z 0-9 . _ -` (sem `:`, o separador do prefixo da key), e **diferente de `internal`**, o provedor reservado das aberturas de carteira.                                   |

**A recusa vem antes da busca de chaves.** O autenticador lê as claims sem verificar a assinatura e recusa na hora um token que a verificação recusaria de qualquer jeito (corpo que não é um conjunto de claims, `exp` vencido, `iss`, `aud`, `typ` ou `provider_id` errados). Essa leitura **nunca aceita nada**: a aceitação continua só pelo `jwtVerify`, e as mesmas conferências rodam de novo sobre as claims verificadas. Ela existe para que um token que as claims já condenam não espere a busca de chaves (que leva até 2 s se o provedor estiver pendurado) e, principalmente, não receba um 503 quando o provedor de identidade estiver fora. O motivo de cada recusa vai para o log em `debug` (`authentication refused`, só com `code` e, quando é uma claim, o nome dela: `MISSING_TOKEN`, `MALFORMED_HEADER`, `MALFORMED_TOKEN`, `INVALID_EXPIRY_CLAIM`, `INVALID_ISSUER_CLAIM`, `INVALID_AUDIENCE_CLAIM`, `INVALID_TOKEN_TYPE`, `INVALID_PROVIDER_CLAIM`, `INVALID_SUBJECT_CLAIM` e os códigos do `jose`). É `debug` porque um cliente mal configurado num laço encheria o log. O token, o header `Authorization` e o segredo nunca são registrados.

### 401 contra 503

- **401 `UNAUTHENTICATED`**: o token é o problema. Qualquer falha de token é 401, sem distinguir no corpo o motivo.
- **503 `TEMPORARILY_UNAVAILABLE`, com `Retry-After: 1`**: as chaves do provedor de identidade **não puderam ser buscadas** (o `reason` é `IDENTITY_PROVIDER_UNAVAILABLE`, contado em `transient_failures_total`). É o mesmo sinal de "reenvie" das falhas do banco, e só aparece para um token que passa na leitura prévia das claims (a que vem antes da busca de chaves, descrita acima). Um erro de token que as claims já mostram é sempre 401. A assinatura, porém, só é conferida depois que a chave chega: um token forjado com claims plausíveis, ou com um `kid` desconhecido, também recebe 503 enquanto o provedor de identidade estiver fora. O 503 diz que a verificação não pôde ser feita, não que o token é bom: quando as chaves voltam, o mesmo token recebe o 401.

**O cache das chaves.** As chaves são buscadas no primeiro uso e guardadas por **10 minutos**; um `kid` desconhecido provoca uma nova busca, no máximo uma a cada 30 s. A busca tem prazo de 2 s. Uma busca que falha é lembrada por **1 s**: nesse intervalo, quem precisa de uma busca falha na hora, sem consultar o provedor de identidade, o que limita a carga sobre ele enquanto se recupera e o tempo de conexão presa. Um token cuja chave já está no cache não é afetado pela memória da falha. Uma consequência que o desenho aceita: **com a aplicação já no ar e o cache quente, um Keycloak que cai não causa 503**, porque as chaves em cache continuam valendo por até 10 minutos; o 503 só aparece com o cache frio (a aplicação subiu com o Keycloak fora, o cache venceu, ou o `kid` é desconhecido). Para demonstrar o 503, suba a aplicação com o Keycloak já parado (o `README.md` mostra os comandos). Um teste de integração (`test/integration/api/oidc.test.ts`) prova os dois lados com um servidor de chaves que sai do ar: 401 sem buscar chaves para um token que as claims condenam, 503 com `Retry-After` e a recuperação na mesma porta, e 503 em até 3 s com um servidor que nunca responde.

### Rotas abertas, a fila e as rotas que não existem

- **Abertas:** `/health/live`, `/health/ready` e `/metrics`. O readiness não depende de token nem do pool das requisições: confere o banco por uma conexão própria (ver "[Liveness e readiness separados](foundation.md#liveness-e-readiness-separados)"). O Express casa o caminho sem diferenciar maiúsculas de minúsculas e com ou sem barra final, então `/health/live/`, `/HEALTH/LIVE`, `/metrics/` e `/Metrics` também passam sem token; `/wallets/:id/` com barra final continua guardada (401). Um teste fixa isso.
- **Rota que não existe responde 404 `ROUTE_NOT_FOUND`, antes do guard**, com o mesmo corpo com ou sem token. Não revela nada: o 404 não diz se o recurso existe.
- **A fila é um canal interno confiável** (seção 2): não passa pelo guard. Mesmo assim, a mensagem passa pelo esquema da fila, que aplica à `idempotencyKey` a mesma regra de forma do header (só ASCII imprimível, sem espaço nas pontas e sem `internal:`; o prefixo do provedor é do modo `oidc`, e a fila não o exige), e o caso de uso confere o comando como confere o da API (texto em branco, tamanho, `kind`); a identidade do provedor na mensagem continua sujeita às mesmas validações de domínio.

### Quem pode movimentar uma carteira: por desenho

**A carteira é do jogador, não de um provedor, e qualquer provedor autenticado pode movimentá-la.** Um jogador pode jogar jogos de provedores diferentes, então uma carteira (um `playerId` numa moeda) é compartilhada, e o que o desenho restringe é **em nome de quem** o provedor envia: o `providerId` da transação tem de ser o dele, a `Idempotency-Key` tem de estar no espaço de keys dele, e ele só lê as transações dele.

O que a transação toca é conferido pelo domínio: o `playerId` tem de ser o dono da carteira (`PLAYER_MISMATCH` se não for) e a moeda tem de ser a dela.

Consequências, ditas sem rodeio: um provedor autenticado pode abrir carteira, ler uma carteira e o ledger dela e pedir a reconciliação de qualquer carteira, e pode enviar transações (`BET`, `WIN`, `LOSS`, `REFUND` e `ROLLBACK`) para uma carteira de um jogador que outro provedor atende, desde que acerte o `playerId` e o `walletId`.

A restrição que o desenho adota, a de que o provedor só envie em nome próprio, é cumprida; a de que um provedor só mexa nas carteiras de "seus" jogadores não existe no modelo. Os endpoints que não são de um provedor (abrir carteira, ler carteira, ledger e reconciliação) pediriam um papel de operador, e esse recorte de papéis não está decidido.

### Testes

- **Unidade** (`src/http/auth/*.spec.ts`, `src/config/env.schema.spec.ts`): o autenticador contra tokens forjados (`alg: none`, `HS256` com segredo compartilhado, outra chave sob o mesmo `kid`, corpo alterado depois de assinado, `kid` desconhecido, expirado ou ainda não válido, emissor ou audiência errados, `typ` de ID ou de refresh, `provider_id` ausente, inválido ou `internal`, cabeçalho malformado), a memória de 1 s da busca (cinco pedidos dentro do intervalo fazem uma busca), a escolha do modo e a validação das variáveis (nenhuma mensagem repete um valor).
- **Integração** (`test/integration/api/oidc.test.ts`): a aplicação inteira com `AUTH_MODE=oidc` e um servidor de chaves do próprio teste; as rotas abertas e as variantes de caminho; 401 em toda outra rota, sem gravar nada; 403, 404 e 400 cruzados entre `provider-a` e `provider-b`; a invariante final de cada carteira e a ausência de token, jogador, valor e key nos logs.
- **Ponta a ponta com o Keycloak real** (`bun run test:keycloak`, `test/keycloak/keycloak.test.ts`): a mesma aplicação contra o Keycloak do profile `auth`, com os tokens que ele emite (confere o emissor, a audiência, o `typ` e a claim) e o mesmo roteiro de 200, 401, 403, 404 e 400. Precisa do profile no ar (`bun run auth:up`).

### Limitações da autenticação

Estão em [Limitações conhecidas](limitations.md#limitações-conhecidas): não há revogação de token, o cache das chaves de 10 minutos, o `https` que o código aceita mas não obriga, o modo de desenvolvimento do Keycloak e a ausência do papel de operador.
