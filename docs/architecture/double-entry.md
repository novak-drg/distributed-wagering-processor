# Partidas dobradas (diferencial opcional)

Este arquivo cobre o ledger de partidas dobradas: o lado da casa de cada lançamento da carteira, as garantias que o banco mantém, a ordem dos statements, a migration com backfill, a reconciliação por carteira, o comando `bun run ledger:check`, o custo e o que os testes provam.

_Parte do detalhamento de [ARCHITECTURE.md](../../ARCHITECTURE.md)._

## Partidas dobradas

A seção 6.4 diz que o ledger de partidas dobradas é diferencial opcional, não requisito, e fixa o que não pode mudar: o lançamento da carteira é imutável, uma transação produz no máximo um lançamento por carteira, e `LOSS` e transação `REJECTED` não geram lançamento. O que segue é decisão nossa, e nenhuma dessas garantias foi enfraquecida.

### O desenho

**É aditivo.** `wallet_ledger_entries` continua como a seção 6.4 descreve: é o lado da carteira. A tabela nova, `system_ledger_entries`, guarda o lado da casa: para cada lançamento da carteira, um lançamento de mesmo valor, mesma moeda e mesma transação, em direção oposta, numa conta da casa. Na convenção que o ledger já usa (`CREDIT` soma, `DEBIT` subtrai), a soma assinada de todas as linhas de uma transação é zero, e a de todas as linhas de uma moeda também. O domínio, a API e os eventos não mudaram: `WalletBalanceChanged` continua levando o lançamento da carteira. **Alternativa descartada:** um ledger genérico (`ledger_entries` com conta, débito e crédito) no lugar de `wallet_ledger_entries`. É o desenho de livro-texto, mas reescreveria o schema mais conferido do projeto e a cadeia de saldo, para um diferencial.

**Plano de contas.** Três contas, cada uma por moeda (a identidade de uma conta é o par conta mais moeda):

| Conta     | O que registra                                                                               |
| --------- | -------------------------------------------------------------------------------------------- |
| `FUNDING` | O dinheiro que entrou para abrir carteiras (o crédito da `OPENING`).                         |
| `STAKES`  | Os valores apostados que a casa segura. Reembolso e cancelamento de aposta devolvem por ela. |
| `PAYOUTS` | Os prêmios pagos. O cancelamento de um prêmio devolve por ela.                               |

A conta e a direção da contrapartida de cada transação (a direção é sempre a oposta à da carteira):

| Transação                                          | Carteira                | Contrapartida         |
| -------------------------------------------------- | ----------------------- | --------------------- |
| `OPENING`                                          | `CREDIT`                | `DEBIT` em `FUNDING`  |
| `BET`                                              | `DEBIT`                 | `CREDIT` em `STAKES`  |
| `WIN`                                              | `CREDIT`                | `DEBIT` em `PAYOUTS`  |
| `REFUND`                                           | `CREDIT`                | `DEBIT` em `STAKES`   |
| `ROLLBACK` de uma `BET`                            | `CREDIT`                | `DEBIT` em `STAKES`   |
| `ROLLBACK` de um `REFUND`                          | `DEBIT`                 | `CREDIT` em `STAKES`  |
| `ROLLBACK` de uma `WIN`                            | `DEBIT`                 | `CREDIT` em `PAYOUTS` |
| `LOSS`, `REJECTED`, `PENDING_REFERENCE` e `FAILED` | nenhum lançamento (6.4) | nenhuma               |

A regra numa frase: **a reversão volta pela conta de onde o dinheiro saiu.** É a mesma escolha que `ledgerDirectionFor(reference)` já faz para a direção, e a conta de cada transação sai de `WagerTransaction.systemAccountFor(reference)`. Com isso a soma assinada de `STAKES` é o que a casa segura em apostas (já descontado o que voltou) e a de `PAYOUTS` é o que pagou em prêmios (já descontado o que foi cancelado). **Alternativa descartada:** uma conta por tipo de transação (cinco contas). `ROLLBACKS` misturaria cancelamentos de aposta e de prêmio em sentidos opostos.

**Uma contrapartida por lançamento, chaveada pelo lançamento.** A chave primária de `system_ledger_entries` é `wallet_entry_id`, que também é chave estrangeira para `wallet_ledger_entries.id`. A segunda contrapartida do mesmo lançamento é, então, uma violação de chave primária, sem índice a mais, e a contrapartida não precisa de id próprio: é "o outro lado do lançamento X". `transaction_id` fica na linha, com chave estrangeira para `wager_transactions`, para a soma por transação não precisar de junção. As demais colunas são `account`, `direction`, `amount`, `currency` e `created_at` (a mesma do lançamento da carteira).

**Quem escreve a contrapartida: a aplicação.** O domínio monta (`SystemLedgerEntry.counterpartOf(entry, account)`) e o repositório grava, na mesma chamada que grava o lançamento: `applyMovement(wallet, entry, counterpart)` e `appendOpeningEntry(entry, counterpart)`. O valor das partidas dobradas é a conferência independente: a aplicação declara os dois lados e o banco confere que fecham. **Alternativas descartadas:** uma trigger que insere a contrapartida depois do lançamento, ou uma view sobre `wallet_ledger_entries`. As duas deixariam o lado da casa incapaz de divergir, e então o equilíbrio não provaria nada: seria uma projeção, não um livro.

### O banco mantém o livro fechado

Os mecanismos seguem o estilo das triggers de "[Persistência](persistence.md#persistência)": `RAISE EXCEPTION` com `integrity_constraint_violation` e o nome da regra no campo `CONSTRAINT`.

| Garantia                                                                                             | Mecanismo                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A contrapartida espelha o lançamento: mesma transação, mesmo valor, mesma moeda, direção oposta      | trigger `system_ledger_entries_mirror_wallet_entry` antes do `INSERT`, constraint `system_ledger_entries_mirrors_wallet_entry`                                                                                                                 |
| A contrapartida está na conta que o tipo da transação manda (no `ROLLBACK`, a do tipo da referência) | a mesma trigger, constraint `system_ledger_entries_account_matches_kind`                                                                                                                                                                       |
| Todo lançamento de carteira tem contrapartida                                                        | constraint trigger `wallet_ledger_entries_has_counterpart`, `AFTER INSERT`, `DEFERRABLE INITIALLY DEFERRED`: confere no `COMMIT`                                                                                                               |
| Uma contrapartida por lançamento                                                                     | chave primária `system_ledger_entries_pkey (wallet_entry_id)`                                                                                                                                                                                  |
| A contrapartida nunca é alterada, apagada nem truncada                                               | triggers `system_ledger_entries_no_update_delete` (`UPDATE` e `DELETE`, por linha) e `system_ledger_entries_no_truncate` (`TRUNCATE`, por comando), as duas com a função `system_ledger_entries_append_only`, que dá nome à constraint do erro |
| Conta, direção, valor e moeda válidos                                                                | `CHECK`s `system_ledger_entries_account_valid`, `_direction_valid`, `_amount_positive` (que também exclui `NaN`) e `_currency_format`; chaves estrangeiras `ON DELETE RESTRICT`                                                                |

Por que duas triggers e não uma que soma a transação inteira no `COMMIT`: com uma contrapartida por lançamento, "o espelho existe e bate" equivale a "a transação soma zero". A conferência vira uma busca por chave primária, e o erro diz qual regra foi violada. A do espelho é imediata, então uma contrapartida errada nunca chega a ser gravada. A de existência tem de ser adiada: dentro da transação o lançamento da carteira entra antes da contrapartida (a chave estrangeira exige essa ordem), e só no `COMMIT` se sabe que ela veio.

**Sem linha quente.** O saldo de uma conta da casa é a soma das linhas dela, e não uma coluna atualizada. Uma coluna de saldo em `STAKES`/`BRL`, escrita por toda aposta de toda carteira, seria uma linha que toda transação financeira escreve: o lock global que a restrição 6 da seção 5 proíbe, com outro nome. Pelo mesmo motivo não há uma tabela de contas com chave estrangeira: cada contrapartida tomaria `FOR KEY SHARE` na mesma linha. Isso não é uma espera (`KEY SHARE` não conflita com `KEY SHARE`), mas cria um _multixact_ compartilhado por todas as transações. Numa medição à parte, com três instâncias e 64 clientes, a versão com a chave estrangeira gerou cerca de 66 mil acessos às páginas de _multixact_ por bloco de medição, contra zero sem ela, sem diferença de vazão (a medição não está guardada no repositório). O que o `INSERT` da contrapartida toma são `FOR KEY SHARE` no lançamento e na transação, duas linhas gravadas pela própria transação que nenhuma outra disputa. O custo aceito: ler o saldo de uma conta da casa é uma soma sobre a tabela. É leitura de relatório, nunca do caminho do dinheiro.

### A ordem dos statements e as travas não mudam

A contrapartida entra **depois da trava da carteira e dentro de `applyMovement`**. Os casos de uso só passam um argumento a mais:

| Caminho                  | Ordem dentro de um `run` (a linha nova é a contrapartida)                                                                                                                                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Abrir carteira com saldo | `wallets.insert` → `transactions.insert` (a `OPENING`) → `appendOpeningEntry`: lançamento, **contrapartida** → `outbox.insertAll`                                                                                                                                              |
| Aplicar transação        | `inbox.insertIfAbsent` (fila) → `transactions.findByIdempotencyKey` (key já gravada responde aqui) → `wallets.lockById` → leituras → `transactions.insert` → `applyMovement`: `UPDATE` da carteira, lançamento, **contrapartida** → `outbox.insertAll` → `inbox.markProcessed` |
| Worker de referências    | `transactions.claimPendingReference` (`FOR NO KEY UPDATE SKIP LOCKED`, não espera) → `wallets.lockById` → releitura → `transactions.update` → `applyMovement` (igual) → `outbox.insertAll`                                                                                     |

A ordem de travas de "[Concorrência](concurrency.md#concorrência)" (inbox, carteira e só então os inserts que a referenciam) é a mesma, e a única trava de linha pela qual se espera continua sendo a da carteira (a do worker na linha em espera é pega com `SKIP LOCKED`, e o teste da carteira que o worker faz na leitura das vencidas também é `FOR UPDATE SKIP LOCKED`, sem espera). Não há ciclo novo possível. O que a aplicação ganhou na frente do `run` é a admissão por carteira, uma fila em memória da instância que limita quantas execuções da mesma carteira seguram conexão ao mesmo tempo: não é trava do banco e não muda a ordem dos statements acima, só adia o `BEGIN`. Os testes de `test/integration/double-entry/concurrency.test.ts` conferem a ordem dos statements de cada caminho por um registro dos statements de cada transação, o contador `deadlocks` do PostgreSQL (`pg_stat_database`) sem crescer em todas as movimentações concorrentes, e que 20 transações em 20 carteiras seguram a contrapartida da mesma conta (`STAKES` em `BRL`) ao mesmo tempo, sem nenhuma esperar outra.

### Migrações e backfill

A migration `create_system_ledger_entries` cria a tabela, as três funções e as quatro triggers, e **faz o backfill**: os lançamentos gravados antes dela ganham a contrapartida pela mesma regra do plano de contas, num `INSERT ... SELECT` depois de criadas as triggers. Cada linha do backfill é, então, conferida pela mesma trigger que confere as novas. Sem o backfill, a reconciliação acusaria todo lançamento antigo como sem contrapartida. Um lançamento antigo que a regra não sabe colocar (um dado que as triggers da carteira já recusariam) faz a trigger recusar a contrapartida pelo nome da regra, e a migration inteira é desfeita, sem o id do lançamento na mensagem. O `down()` apaga a trigger adiada e a função dela, a tabela (com as triggers dela) e as outras duas funções, sem `IF EXISTS` nem `CASCADE`; não se perde informação, porque o lado da casa é reconstruível pela regra, e um `up()` seguinte o reconstrói. Os testes de `test/integration/double-entry/migration.test.ts` provam o backfill sobre um banco que já tinha lançamentos, a equivalência entre a regra do backfill e a da aplicação, o `down()` e o `up()` de novo.

Uma segunda migration, `pin_trigger_function_search_path`, fixa `search_path = public, pg_temp` nas seis funções das triggers que já existiam (as três da migration nova já nascem assim, e as duas das guardas da inbox e da outbox, da décima migration, também). Uma função de trigger resolve os nomes das tabelas quando roda, com o `search_path` da sessão que escreve, e nesse caminho o esquema temporário (`pg_temp`) vem primeiro. Um papel sem permissão de DDL ainda pode criar tabelas temporárias, então podia criar uma tabela temporária com o nome de uma tabela do ledger e fazer as triggers lerem a sombra: o `COMMIT` passaria com o livro aberto. Com `pg_temp` por último, a sombra não é achada. `test/integration/database/trigger-search-path.test.ts` tenta o ataque com um papel que não é superusuário e confere que cada tentativa é recusada pela regra que tentou contornar.

### Reconciliação por carteira

`POST /wallets/:walletId/reconciliation` ganhou o campo `unbalancedEntries`: quantos lançamentos da carteira não têm a contrapartida que os anula (ausente, de outra transação, de outro valor ou moeda, ou na mesma direção). `consistent` passou a ser **"o saldo bate com o ledger e o ledger está equilibrado"**, isto é, `difference` zero e `unbalancedEntries` zero. Por quê: um lançamento sem o outro lado é uma divergência do livro, e a seção 9 pede que divergências sejam sinalizadas. Quem lê só `consistent` não pode receber `true` com o livro aberto. **Alternativa descartada:** um campo novo sem mudar `consistent`. A divergência sai no mesmo log `warn` e na mesma métrica de antes (ver "[Logs e métricas](observability.md#logs-e-métricas)"), e continua sem ser corrigida. A conta em que a contrapartida está não entra na reconciliação.

**Um statement só, sem travar a carteira.** O saldo gravado, a soma dos lançamentos e a conferência das contrapartidas saem de um único `SELECT` (`LedgerReader.balanceAndSummary`): a linha de `wallets` com, num `CROSS JOIN LATERAL`, a consulta que soma o ledger e junta cada lançamento à contrapartida pela chave primária. Em `READ COMMITTED` um statement lê de um _snapshot_ só, e uma movimentação grava saldo, lançamento e contrapartida na mesma transação, então ela entra na leitura inteira ou não entra: não aparece uma divergência falsa de uma movimentação confirmada entre duas leituras.

Não há `FOR UPDATE` e a reconciliação não passa por `lockById`, então as movimentações da carteira não esperam pela soma, e a reconciliação responde mesmo com a carteira travada por outra transação, com o estado confirmado até ali. O `statement_timeout` de 15 s do executor continua valendo: num ledger enorme a soma pode estourá-lo, e então só a reconciliação falha.

**Alternativas descartadas:** manter a trava e a soma em duas leituras, que segurava toda movimentação da carteira pelo tempo da soma e, num ledger grande, a fazia esperar até estourar o `lock_timeout`; e duas leituras numa transação `REPEATABLE READ`, que exigiria mudar o executor de transações.

Os testes de `test/integration/wallet-application/reconcile-wallet.test.ts` (bloco "one snapshot, no wallet lock") provam as duas coisas: a resposta enquanto uma aposta segura a linha da carteira, e que pelo menos cem reconciliações de uma carteira que recebe apostas confirmadas sem parar (cobrindo pelo menos cinquenta apostas entre a primeira e a última) saem todas `consistent: true`.

### `bun run ledger:check`

A soma por moeda é sobre o banco inteiro (todas as carteiras e todas as contas), então não cabe na reconciliação de uma carteira. É um comando:

```bash
bun run ledger:check
docker compose exec app bun run ledger:check
```

Ele lê o livro num único statement (um só _snapshot_, mesmo em `READ COMMITTED`) e imprime **uma linha JSON** no `stdout`, só com agregados: por moeda, o total de créditos e de débitos da carteira e de cada conta da casa, a soma dos saldos gravados (todos esses totais são `MoneySum`, sem o teto de um saldo: o relatório sai também quando passam de `99999999999999999.99`), `divergentWallets` (quantas carteiras têm o saldo gravado diferente da soma dos próprios lançamentos), `total` (a soma assinada dos dois lados), `storedBalancesMatch` e `balanced`; e, no conjunto, `unbalancedEntries` e um `balanced` geral, verdadeiro quando toda moeda fecha e `unbalancedEntries` é zero. Nenhum id de carteira, de jogador ou de lançamento sai. Os livros fecham quando, em toda moeda, `total` é `0.00`, `divergentWallets` é zero e a soma dos saldos gravados bate com os lançamentos, e `unbalancedEntries` é zero. O `divergentWallets` existe porque só as somas por moeda não pegam duas carteiras com diferenças de sinais opostos que se compensam.

| Código | Significado                                                                                                                                                                                                                                                                                 |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0      | Os livros fecham em todas as moedas.                                                                                                                                                                                                                                                        |
| 1      | Livro aberto: o JSON do `stdout` diz onde.                                                                                                                                                                                                                                                  |
| 2      | O comando não conseguiu ler (configuração inválida, banco fora, prazo estourado). Uma linha JSON de erro vai para o `stderr`, com o nome e o código do erro; para configuração inválida, leva também o motivo (`reason`), a mensagem que lista os nomes das variáveis e as regras violadas. |

O comando tem prazos próprios, porque a leitura é em auto-commit e fora do executor de transações: 5 s para abrir a conexão, 30 s para o statement (o servidor cancela) e 35 s para o cliente desistir da resposta. Visto pelo `bun run`, o código 1 aparece também como uma linha `error: script "ledger:check" exited with code 1` no `stderr`: é o `bun`, e o código de saída é o do comando.

### Custo

Cada movimentação ganhou um statement (o `INSERT` da contrapartida), dentro da trava. Numa medição à parte, comparando uma versão com e outra sem a contrapartida (três repetições por variante, uma instância), o custo ficou em cerca de 0,8 ms por transação na mediana com um cliente, a vazão de carteiras distintas com 32 clientes caiu cerca de 4% e a da carteira quente cerca de 11%. É uma medição pequena, numa máquina só, e não está guardada no repositório. O teste de carga mede a implementação final, já com a contrapartida, e confere o livro fechado ao fim de cada repetição ([`docs/LOAD_TEST.md`](../LOAD_TEST.md)); a comparação com e sem a contrapartida não foi refeita sobre a implementação final.

### O que está provado

`test/integration/double-entry/` tem sete arquivos:

- `constraints.test.ts`: cada regra por SQL cru, com a violação e o caso válido: conta errada para cada tipo, espelho com cada campo diferente, contrapartida antes do lançamento, segunda contrapartida, `UPDATE`/`DELETE`/`TRUNCATE`, a constraint adiada no `COMMIT` (inclusive com `ROLLBACK TO SAVEPOINT`, e a recusa de desligar a trigger enquanto um lançamento espera a conferência, código `55006`) e os `CHECK`s e chaves estrangeiras que ficam atrás das triggers.
- `atomicity.test.ts`: as seis tabelas voltam ao que eram quando o trabalho falha depois da contrapartida ou quando o banco a recusa, nos três caminhos (aplicar, resolver uma transação em espera, abrir carteira).
- `balance.test.ts`: uma carteira movimentada por todos os tipos de transação tem uma contrapartida por lançamento, na conta do tipo e em direção oposta; `LOSS`, aposta rejeitada e carteira aberta com saldo zero não geram nada; cada moeda fecha, e a conferência global acha os livros fechados.
- `concurrency.test.ts`: o descrito acima.
- `detection.test.ts`: um movimento confirmado sem contrapartida (fabricado desligando triggers) aparece como um lançamento desequilibrado, com o saldo ainda igual ao ledger; a reconciliação responde `consistent: false` e conta uma divergência; `ledger:check` sai com 1; nada é corrigido depois.
- `ledger-check.test.ts`: dois saldos gravados errados por valores opostos, que as somas por moeda não veem, são pegos pela contagem por carteira; os prazos do comando; três carteiras no saldo máximo, com totais por moeda acima do intervalo do `Money`, fecham ao centavo (código 0), e um saldo gravado um centavo abaixo do ledger é encontrado entre esses totais (código 1).
- `migration.test.ts`: acima.

A invariante `expectWalletIntact`, que fecha os testes que movem saldo, passou a conferir também que todo lançamento da carteira tem a contrapartida que o anula, e vale na suíte inteira. O teste de carga confere, no fim de cada repetição, que os livros fecham no banco inteiro.

### O que não está coberto

- **Quem tem poder de desligar as triggers desliga o equilíbrio também**, como desliga a imutabilidade do ledger (ver "[Limitações conhecidas](limitations.md#limitações-conhecidas)").
- A conta em que a contrapartida está só é conferida pela trigger de espelho: nem a reconciliação nem o `ledger:check` a conferem. Com as triggers ligadas, não há como gravar uma contrapartida na conta errada.
- Não há fechamento periódico de saldo por conta: o saldo de uma conta da casa é sempre a soma de todas as linhas.
