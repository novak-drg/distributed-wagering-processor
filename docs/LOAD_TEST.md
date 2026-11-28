# Teste de carga

Este documento é a análise escrita à mão do teste de carga: como rodar, em que ambiente a execução de referência foi feita, como cada número é medido, o que os números mostram e o que eles não mostram. O enunciado ([`CHALLENGE.md`](CHALLENGE.md), seção 14) pede o ambiente, a metodologia, a vazão, p50, p95 e p99, a taxa de erro, os conflitos de concorrência e o outbox lag, e diz que não há meta de RPS: a qualidade do experimento e a honestidade da análise pesam mais que o número bruto.

A execução de referência está guardada, sem edição de conteúdo, em [`load-test/2026-11-28-reference.md`](load-test/2026-11-28-reference.md) (o relatório gerado, com todas as tabelas por repetição) e [`load-test/2026-11-28-reference.json`](load-test/2026-11-28-reference.json) (os mesmos dados, para comparar com outra execução). O Biome apenas reformatou as tabelas e o JSON. Os logs das instâncias (cerca de 140 MB) não estão no repositório. O relatório fala em `report.json`: é o arquivo que aqui se chama `2026-11-28-reference.json`.

**A execução de referência mede o código atual.** Ela foi feita no commit `04d6dc5`, com a árvore limpa, e depois dele só mudaram documentos: `git diff --stat 04d6dc5 HEAD -- src test migrations docker-compose.yml` é vazio. Ela substitui a execução `096b033c` (commit `1cf6ca2`, que continua no histórico do git), anterior ao consumidor com 10 laços de uma mensagem por recebimento, ao `hostname` e ao `pid` em cada linha de log, à métrica `wallet_lock_waits_total` e à aceitação do `ROLLBACK` de uma `BET` com a `WIN` de pé (o `mixed` não manda `ROLLBACK`). O que mudou entre as duas, e o que o experimento não separa, está em ["Comparação com a referência anterior"](#comparação-com-a-referência-anterior).

Onde está cada item pedido pelo enunciado:

| Item                           | Onde                                                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------------ |
| Ambiente                       | "Ambiente" abaixo; seção 2 do relatório                                                                |
| Metodologia                    | "Metodologia" abaixo; seção 3 do relatório                                                             |
| Vazão, p50, p95, p99, erro     | "Resultados" abaixo; seção 4 do relatório (resumo) e uma seção por bloco                               |
| Conflitos de concorrência      | "Conflitos de concorrência" abaixo; em cada bloco do relatório, as tabelas "Conflitos de concorrência" |
| Carteira quente e as outras    | "A carteira quente ao lado de carteiras frias" abaixo; no relatório, os blocos `hot-cold`              |
| Outbox lag                     | "Outbox lag" abaixo; em cada bloco do relatório, a tabela "Outbox"                                     |
| Corretude no fim de cada bloco | "O que foi conferido" abaixo; seção 6 do relatório                                                     |

Neste texto, **Medido** é o que está no relatório de referência ou numa medição citada com as condições dela. **Inferido** é conclusão tirada dos números que o experimento não isolou.

## Como rodar

Pré-requisitos: Bun, Docker, `bun install`, e o PostgreSQL e o MiniStack de pé nas portas padrão do Compose (`bun run infra:up`, que sobe só os dois; `POSTGRES_HOST_PORT` e `SQS_HOST_PORT` mudam as portas).

```bash
bun run infra:up
bun run test:load                    # plano padrão, cerca de 11 minutos
bun run test:load -- --quick         # 1 repetição de 4 s por bloco
bun run test:load -- --scenarios distinct,hot --instances 3 --concurrency 64
bun run test:load -- --scenarios hot-cold     # só a carteira quente ao lado das frias, com a linha de base
```

- O comando sobe as próprias instâncias da aplicação (o `src/main.ts` real, como processos no host), cria um banco só para a execução e filas só para a execução, e apaga tudo no fim. O banco `wagering` e as filas `wager-*.fifo` do Compose não recebem nenhuma linha. Uma execução interrompida à força pode deixar um banco `wagering_test_*` e filas `it-*`, que podem ser apagados.
- **Duração.** O plano padrão levou 671 s na referência. O `--quick` roda uma repetição de 4 s por bloco, com 500 mensagens na fila.
- **Onde fica o relatório.** `load-results/<data>-<id>/` (ignorada pelo git): `report.md`, `report.json` e `instances/*.log` (o `stdout` e o `stderr` de cada instância). O caminho do `report.md` é a penúltima linha do console.
- **Código de saída.** 0 se todas as conferências de corretude passaram; 1 se alguma falhou ou se um bloco não rodou; 2 para argumento inválido; 130 se a execução foi interrompida. A execução nunca falha por ser lenta.
- **Não rode junto** com `test:integration` ou `test:processes`: as três instâncias abrem até 66 conexões (20 do pool e 2 próprias cada; ver ["Pool de conexões"](architecture/concurrency.md#pool-de-conexões)), o gerador abre as dele, o PostgreSQL aceita 100, e as suítes disputariam também a CPU e a medição.
- **Para comparar duas execuções**, use as mesmas opções (e a mesma `--seed`), compare a mediana e o intervalo de cada bloco (no JSON, `blocks[]` e, para a quente do `hot-cold`, `blocks[].hot`, cada número com `median`, `min` e `max`) e compare antes as tabelas de ambiente e de CPU: uma diferença de CPU ocupada, de versão ou de tempo de ida e volta ao banco explica mais que uma mudança no código. Execuções de plano diferente (janela de 4 s contra 8 s, por exemplo) não são comparáveis no outbox lag, como mostra a seção "Outbox lag".
- **No CI**, cada push na `main` e cada pull request rodam `bun run test:load -- --quick` e guardam `load-results/` como artefato `load-test-report`. O número do runner é de uma VM compartilhada e de outro sistema (Linux); não é referência e não entra nas tabelas abaixo.

## Ambiente

Da seção 2 do relatório de referência (execução `0e1e2d01`, commit `04d6dc5`, árvore limpa).

| Item                         | Valor                                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------------- |
| Sistema                      | Windows (`win32` 10.0.26300), x64                                                           |
| CPU e memória                | AMD Ryzen 9 9950X3D 16-Core Processor, 32 núcleos lógicos; 31,1 GiB                         |
| Bun                          | 1.4.4                                                                                       |
| Docker                       | 29.8.0, Docker Desktop, VM com 32 CPUs e 9,7 GiB                                            |
| PostgreSQL                   | 17.12 (Alpine, em container), `max_connections` 100                                         |
| MiniStack (emulador SQS)     | 1.5.44, em container                                                                        |
| Aplicação                    | processos do Bun no host, não containers; `LOG_LEVEL` `info`                                |
| Pool e tempos da transação   | 20 conexões por instância (espera máxima 5 s); `lock_timeout` 5 s, `statement_timeout` 15 s |
| Publisher da outbox          | lote de 10 eventos, pausa ociosa de 500 ms                                                  |
| Consumidor da fila           | 10 laços de recebimento, uma mensagem por recebimento; espera longa de 5 s                  |
| Ida e volta ao banco         | 0,63 ms (mediana de `SELECT 1` a partir do gerador)                                         |
| Containers rodando no início | 6 (a contagem inclui o PostgreSQL e o MiniStack do teste)                                   |

O gerador de carga, as instâncias, o PostgreSQL e o MiniStack rodam **na mesma máquina** e disputam a mesma CPU. É a máquina de desenvolvimento, não dedicada: a execução rodou sem nenhuma suíte nem outro teste junto, e a CPU da máquina estava abaixo de 10% em três leituras seguidas logo antes de começar (fora do relatório), mas com o Docker Desktop e o resto do sistema. O host marcou de 10,2% a 87,0% de CPU durante as janelas medidas. No bloco de 1 cliente, o host marcava de 10,2% a 12,0% da máquina (3,3 a 3,8 núcleos lógicos dos 32) enquanto o gerador usava de 0,8% a 2,9% de um núcleo e a instância de 25% a 33% de um núcleo: a maior parte dessa CPU não era da instância nem do gerador. **O relatório não separa** quanto vinha do PostgreSQL e do MiniStack do próprio teste, do Docker Desktop e do resto da máquina.

## Metodologia

A seção 3 do relatório descreve cada número; o resumo, com o porquê:

- **Ferramenta: um script em Bun**, sem k6. Nada a instalar, a mesma linguagem e o mesmo suporte de teste do projeto, e a conferência de corretude, metade do valor do experimento, roda no processo que gerou a carga. O gerador foi medido à parte contra um servidor de eco (medição não guardada no repositório): sustenta cerca de 51 mil req/s, muito acima do que a aplicação alcança. Na referência ele usou de 0,8% a 21,5% de um núcleo durante as janelas medidas, então não é o gargalo. Alternativa descartada: k6 em container, que não confere o banco sem um binário compilado com extensão.
- **Instâncias, banco e filas da própria execução**, não o Compose. A conferência vale para o banco inteiro (sem dado de outra execução) e a carga não suja o banco do Compose, cujas tabelas do ledger só crescem.
- **Laço fechado.** Cada cliente manda um pedido, espera a resposta e manda o próximo, sem pausa. A concorrência máxima é 64, o limite medido do gerador no Windows: com 96 ou 128 pedidos simultâneos ele esgota as portas efêmeras.
- **Cinco cenários**, cada um com a sua conferência de corretude:
  - `distinct`: carteiras distintas, nunca dois pedidos em voo na mesma carteira, `BET 1.00`. Mede a vazão sem disputa.
  - `hot`: todos os clientes numa só carteira, `BET 0.01`. Mede a disputa pela trava.
  - `hot-cold`: uma carteira quente ao lado de carteiras frias, nas mesmas instâncias e na mesma janela. Os 4 primeiros clientes usam carteiras só suas, como no `distinct`; os outros 60 mandam todos os pedidos a uma só carteira; todo pedido é um `BET 1.00`, e o cliente `n` vai sempre à instância `n` módulo o número de instâncias, como no `distinct` e no `hot` (com 3 instâncias: 2 frias na primeira, 1 em cada uma das outras, e 20 clientes da quente em cada). Mede o que a fila de uma carteira faz com os pedidos das outras, que dividem com ela o pool de conexões da instância. O bloco de 4 clientes, sem a carteira quente, é a linha de base das frias: os mesmos 4 clientes, nas mesmas instâncias, logo antes. As frias e a quente são dois laços fechados que abrem e fecham a janela juntos, e o relatório mostra os números de cada uma separados.
  - `mixed`: 16 carteiras com saldo pequeno; 45% de `BET`, 15% de `WIN`, 10% de `REFUND` (um em cada quatro mandado duas vezes ao mesmo tempo), 20% de replay e 10% de conflito de chave de idempotência. Os desfechos 409 e 422 são esperados, não erros.
  - `queue`: 2000 mensagens pela fila de entrada, com 10% mandadas em duplicata.
- **Plano padrão:** 13 blocos, cada um com 3 repetições de 8 s de janela depois de 2 s de aquecimento, cada repetição com carteiras novas. No grupo de 1 instância: `distinct` com 1 e com 32 clientes, `hot`, a linha de base e o bloco do `hot-cold`, `mixed` e `queue`; no de 3, os mesmos sem o `distinct` de 1 cliente. Cada grupo de instâncias tem as próprias filas.
- **Regras da janela.** A **vazão** é a de pedidos concluídos dentro da janela ÷ duração da janela (um pedido do aquecimento que termina na janela conta). A **latência e a taxa de erro** valem para todo pedido iniciado na janela, inclusive os que ainda estavam em voo quando ela fechou: o gerador espera por eles, então uma falha lenta, como um 503 depois de 5 s de espera, entra na cauda e na taxa de erro em vez de sumir.
- **Percentis exatos** sobre todas as amostras de cada repetição (posto mais próximo: a amostra de posto `ceil(q × n)`), sem histograma. As tabelas-resumo mostram a mediana das repetições e, entre parênteses, o mínimo e o máximo; amostras de repetições diferentes nunca são misturadas. Os quantis tirados de histogramas (espera pela carteira) são só limites superiores por faixa, e o relatório os rotula assim.
- **Taxa de erro:** pedidos com status fora dos esperados do cenário ÷ pedidos da janela; na `queue`, a fração de mensagens sem transação `PROCESSED`. Na carteira quente, o 503 conta como erro. No `hot-cold`, as frias e a quente têm cada uma a sua taxa de erro e os seus 503; as métricas do servidor (`transient_failures_total` por motivo, espera pela carteira, outbox) são por instância e somam as duas.

### O laço fechado e a _coordinated omission_

Num laço fechado, quando o sistema trava, os clientes travam junto e deixam de mandar pedidos. Um sistema real, com chegadas independentes das respostas, continuaria recebendo pedidos durante a travada, e a fila e a latência deles seriam maiores. O laço fechado não vê isso, o efeito conhecido como _coordinated omission_. As latências sob saturação são, portanto, **otimistas** em relação a um sistema aberto sob sobrecarga. O que elas medem é o tempo de serviço mais a fila dos outros clientes do próprio bloco: com `C` clientes e vazão `X`, a latência média é `C ÷ X`, e a típica fica perto dela. Confere nos dados (com a vazão da tabela de resultados): 32 ÷ 580 req/s = 55 ms contra p50 de 54,10 ms em `distinct` (1 instância); 32 ÷ 114 req/s = 281 ms contra 280,99 ms na carteira quente; 64 ÷ 1216 req/s = 53 ms contra 51,28 ms em `distinct` (3 instâncias); 60 ÷ 85 req/s = 706 ms contra 698,12 ms na carteira quente do `hot-cold` com 3 instâncias. O bloco de 1 cliente existe para mostrar a latência sem fila (p50 de 13,15 ms).

Uma taxa de chegada fixa mediria a latência corrigida, mas exige uma taxa abaixo da capacidade de cada máquina, que não conhecemos de antemão, e acima de 64 pedidos em voo o gerador não a sustenta: ficou descartada, e o que ela mediria está nesta seção como limitação.

## Resultados

Execução de referência, plano padrão, resultado aprovado em 671 s. Mediana das 3 repetições e, entre parênteses, o mínimo e o máximo. Vazão em req/s (operações/s no `mixed`; mensagens/s na `queue`); latências em ms. Nos blocos 5 e 11 (`hot-cold` com a carteira quente), uma linha é das carteiras frias e outra da quente, medidas na mesma janela. Todos os blocos tiveram **taxa de erro 0,00%, zero 503, zero `LOCK_TIMEOUT` e zero deadlocks**, nas duas populações do `hot-cold` também.

| Bloco | Cenário                      | Instâncias | Clientes | Vazão            | p50    | p95    | p99                     |
| ----- | ---------------------------- | ---------- | -------- | ---------------- | ------ | ------ | ----------------------- |
| 1     | distinct                     | 1          | 1        | 73 (68–75)       | 13,15  | 16,98  | 20,31 (18,44–22,24)     |
| 2     | distinct                     | 1          | 32       | 580 (511–585)    | 54,10  | 73,01  | 93,91 (85,13–130,29)    |
| 3     | hot                          | 1          | 32       | 114 (113–118)    | 280,99 | 291,24 | 311,67 (297,79–336,60)  |
| 4     | hot-cold, frias sem a quente | 1          | 4        | 299 (292–309)    | 12,74  | 17,38  | 21,37 (20,08–23,31)     |
| 5     | hot-cold, frias com a quente | 1          | 4        | 263 (253–275)    | 14,42  | 19,60  | 25,53 (23,87–31,85)     |
| 5     | hot-cold, quente             | 1          | 60       | 92 (87–95)       | 651,62 | 692,99 | 702,11 (665,42–838,49)  |
| 6     | mixed                        | 1          | 32       | 652 (648–719)    | 45,69  | 92,11  | 120,91 (119,32–124,28)  |
| 7     | queue                        | 1          | n/d      | 226 (218–242)    | n/d    | n/d    | n/d                     |
| 8     | distinct                     | 3          | 64       | 1216 (1163–1397) | 51,28  | 68,31  | 79,62 (69,67–81,94)     |
| 9     | hot                          | 3          | 64       | 96 (93–96)       | 662,25 | 749,11 | 807,41 (772,54–808,74)  |
| 10    | hot-cold, frias sem a quente | 3          | 4        | 269 (258–280)    | 14,05  | 19,13  | 23,40 (20,31–24,29)     |
| 11    | hot-cold, frias com a quente | 3          | 4        | 251 (233–268)    | 15,35  | 20,00  | 24,92 (24,50–36,82)     |
| 11    | hot-cold, quente             | 3          | 60       | 85 (78–92)       | 698,12 | 822,70 | 899,34 (768,66–1403,23) |
| 12    | mixed                        | 3          | 64       | 1091 (950–1100)  | 41,17  | 187,87 | 299,26 (277,18–372,09)  |
| 13    | queue                        | 3          | n/d      | 276 (246–310)    | n/d    | n/d    | n/d                     |

Na `queue` não há latência de pedido: o tempo até aplicar fica na seção do bloco (com 3 instâncias, a mediana por repetição ficou entre 2,99 s e 4,07 s e é sobretudo tempo em fila, porque a fila é despejada de uma vez). Cada repetição de um bloco HTTP tem de 544 pedidos (bloco 1) a 11179 (bloco 8) iniciados na janela. Com tão poucas amostras (ver "Limitações"), o p99 do bloco 1 e o da carteira quente são ruidosos. A **variação entre repetições** é real: o p99 da quente no bloco 11 foi de 768,66 a 1403,23 ms em repetições idênticas, e a vazão do bloco 8 de 1163 a 1397 req/s.

## Análise

### O que escala e o que não escala

**Carteiras distintas escalam com instâncias, menos que o proporcional.** Com 1 instância e 32 clientes, 580 req/s; com 3 instâncias e 64 clientes, 1216 req/s, cerca de 2,1 vezes (os dois blocos têm números de clientes diferentes; uma instância já está saturada com 32). A instância saturada usou de 95% a 109% de um núcleo (medido); como o JavaScript roda numa thread só e o excedente acima de 100% é de threads auxiliares, a thread principal é o provável limite (**inferido**, não foi medido por thread). Com 3 instâncias, cada uma ficou entre 98% e 120% e o host entre 72% e 76% da máquina; por que o ganho não chega a 3 vezes (o PostgreSQL e o MiniStack na mesma máquina, por exemplo) o experimento não isolou (**inferido**). Pelos mesmos números, o `mixed` foi de 652 para 1091 operações/s (1,7 vez) e a fila de 226 para 276 mensagens/s (1,2 vez); na fila com 1 instância a instância usou de 89% a 100% de um núcleo, e com 3, de 46% a 68% cada, então o que limita a fila com 3 instâncias não ficou isolado.

**A carteira quente não escala com instâncias, e isso é o projeto.** A exclusão mútua de uma carteira é a trava de linha do PostgreSQL (`SELECT ... FOR UPDATE`), não um lock global: o enunciado proíbe o lock global (restrição 6 da seção 5), e com carteiras distintas nada se bloqueia. Com todos os clientes numa carteira, a vazão ficou em 114 req/s com 1 instância e em 96 com 3. O tempo que uma transação fica com a trava aparece como o inverso da vazão: com 1 instância, no máximo cerca de 8,4 a 8,8 ms por pedido (1 ÷ 118 a 1 ÷ 113), um limite superior, porque a vazão serial também inclui o repasse da trava de uma transação para a seguinte. Outra evidência de que o limite é a trava e não a CPU das instâncias: na carteira quente elas usaram de 40% a 47% de um núcleo (1 instância) e de 17% a 22% cada (3 instâncias), contra 95% a 120% em `distinct`. A queda com 3 instâncias está em ["Comparação com a referência anterior"](#comparação-com-a-referência-anterior).

**Espera pela carteira**, medida na instância pelo histograma `wallet_lock_wait_seconds`. Ele recebe uma observação por espera: uma na fila da admissão por carteira, só para o pedido que entrou nela, e outra na trava da linha (ver ["Admissão por carteira"](architecture/concurrency.md#admissão-por-carteira)). Um pedido que entrou na fila conta duas vezes, e a média é por espera, não por pedido. A medição inclui a espera na fila do laço de eventos da própria instância, e por isso `distinct` não é zero. A linha de base é o `distinct` com os mesmos clientes e instâncias, onde por construção não há disputa. Nos blocos `hot-cold` o histograma soma as frias e a quente:

| Bloco                    | Esperas por repetição | Média (ms)    | Acima de 50 ms | Acima de 500 ms | Acima de 2500 ms |
| ------------------------ | --------------------- | ------------- | -------------- | --------------- | ---------------- |
| 1: distinct, 1 cliente   | 544 a 601             | 0,8 a 0,9     | 0%             | 0%              | 0%               |
| 2: distinct, 1×32 (base) | 4100 a 4682           | 2,5 a 2,8     | 0%             | 0%              | 0%               |
| 3: hot, 1×32             | 1867 a 1949           | 128,1 a 133,9 | 49,9% a 50,0%  | 0%              | 0%               |
| 5: hot-cold, 1×(4+60)    | 3526 a 3831           | 130,1 a 143,0 | 21,4% a 21,5%  | 21,1% a 21,3%   | 0%               |
| 8: distinct, 3×64 (base) | 9262 a 11179          | 3,1 a 3,9     | 0%             | 0%              | 0%               |
| 9: hot, 3×64             | 1593 a 1647           | 323,5 a 334,9 | 99,5% a 99,8%  | 41,3% a 46,5%   | 0%               |
| 11: hot-cold, 3×(4+60)   | 3210 a 3720           | 135,0 a 158,1 | 40,9% a 41,5%  | 14,2% a 19,6%   | 0%               |
| 6: mixed, 1×32           | 3941 a 4442           | 11,0 a 11,9   | 0,8% a 1,0%    | 0%              | 0%               |
| 12: mixed, 3×64          | 5854 a 6637           | 46,3 a 55,7   | 29,1% a 34,2%  | 0% a 0,02%      | 0%               |

No `hot` com 1 instância há cerca de duas esperas por pedido (1867 a 1949 por repetição, para 905 a 947 pedidos iniciados na janela), e metade delas, de 49,9% a 50,0%, passa de 50 ms: é o que se espera com 4 vagas, em que quase todo pedido espera muito na fila, sem conexão, e depois pouco na trava, atrás de no máximo 3 sessões (**inferido**: o histograma não separa as duas esperas). Com 3 instâncias são 4 vagas em cada, até 12 sessões na trava, e quase todas as esperas passam de 50 ms. Com o dobro de clientes e a vazão menor, o p50 e o p99 subiram 2,4 e 2,6 vezes (de 281 para 662 ms e de 312 para 807 ms), com máximo de 838 ms. A cauda ficou estreita em todos os blocos com a quente: o p99 ficou em no máximo cerca de 1,3 vez o p50. Nenhuma espera passou de 2,5 s: não houve `LOCK_TIMEOUT`. A espera por conexão do pool continua sem métrica: a latência do cliente soma a fila da vaga, a trava, o pool e o serviço.

### A carteira quente ao lado de carteiras frias

A seção 8 do enunciado pede que carteiras diferentes sejam processadas em paralelo. A trava garante isso no banco: uma carteira fria nunca espera a trava da quente, por construção (as travas são por linha). Mas cada instância tem **um** pool de 20 conexões, e um pedido que espera a trava segura uma conexão durante a espera. A admissão por carteira (`src/wagering/application/wallet-admission.ts`; ver ["Admissão por carteira"](architecture/concurrency.md#admissão-por-carteira)) limita isso: em cada instância, uma carteira tem no máximo um quinto do pool em execução ao mesmo tempo (4 vagas com 20 conexões), e os outros pedidos dela esperam numa fila da própria carteira, em memória, sem conexão e por ordem de chegada, por até 5 s. O `hot-cold` mede o que sobra para as frias. Mediana das repetições (mínimo–máximo):

| Clientes                       | Instâncias | Número | Vazão (req/s) | p50 (ms)               | p95 (ms)                | p99 (ms)                | 503 |
| ------------------------------ | ---------- | ------ | ------------- | ---------------------- | ----------------------- | ----------------------- | --- |
| frias, sem a quente (bloco 4)  | 1          | 4      | 299 (292–309) | 12,74 (12,34–13,16)    | 17,38 (17,00–17,75)     | 21,37 (20,08–23,31)     | 0   |
| frias, com a quente (bloco 5)  | 1          | 4      | 263 (253–275) | 14,42 (13,79–14,76)    | 19,60 (19,23–21,77)     | 25,53 (23,87–31,85)     | 0   |
| quente (bloco 5)               | 1          | 60     | 92 (87–95)    | 651,62 (628,72–658,42) | 692,99 (660,77–807,38)  | 702,11 (665,42–838,49)  | 0   |
| frias, sem a quente (bloco 10) | 3          | 4      | 269 (258–280) | 14,05 (13,94–14,82)    | 19,13 (16,96–19,65)     | 23,40 (20,31–24,29)     | 0   |
| frias, com a quente (bloco 11) | 3          | 4      | 251 (233–268) | 15,35 (14,30–15,53)    | 20,00 (18,22–25,88)     | 24,92 (24,50–36,82)     | 0   |
| quente (bloco 11)              | 3          | 60     | 85 (78–92)    | 698,12 (651,14–706,45) | 822,70 (734,78–1266,38) | 899,34 (768,66–1403,23) | 0   |

Erros por código: nenhum, nas duas populações e nas 3 repetições de cada bloco. Zero 503 vistos pelos clientes e zero `transient_failures_total` de qualquer motivo, inclusive `LOCK_TIMEOUT` e `POOL_EXHAUSTED`. Todas as conferências de corretude passaram nos quatro blocos: saldo igual ao ledger, nenhum saldo negativo, nenhum débito duplicado, o saldo de cada carteira igual à soma do que o cliente mandou.

**Com 1 instância, as frias ao lado da quente ficaram cerca de 13% mais lentas, sem erro nenhum.** O p50 delas foi de 12,74 ms para 14,42 ms, o p99 de 21,37 ms para 25,53 ms, e a vazão de 299 para 263 req/s (88% da linha de base). Dos 60 pedidos da quente, no máximo 4 seguram conexão numa escrita; os outros 56 esperam na memória, e sobram 16 das 20 conexões para as 4 frias e os workers (conta do código; a espera pelo pool não tem métrica). O que elas ainda perdem é compatível com a instância dividir a thread e o banco com a quente (ela usou de 87% a 100% de um núcleo, contra 74% a 80% na linha de base), mas o experimento não separa a causa (**inferido**).

**Com 3 instâncias, as frias ficaram perto da linha de base:** p50 de 14,05 para 15,35 ms, p99 de 23,40 para 24,92 ms e vazão de 269 para 251 req/s (93%). Cada instância dá à quente no máximo 4 conexões, 12 sessões no banco ao todo. A medição à parte de ["Admissão por carteira"](architecture/concurrency.md#admissão-por-carteira), com `--quick` (uma repetição de 4 s por bloco), deu a ordem inversa entre 1 e 3 instâncias (95% e 81% da linha de base); com tão poucas repetições, a diferença entre 1 e 3 instâncias não é firme, e este texto não tira conclusão dela.

**O que continua custando é a própria carteira quente.** Ao lado das frias ela fez 92 req/s com 1 instância e 85 com 3, contra 114 e 96 sozinha (bloco `hot`, com 32 e com 64 clientes), e o p50 dela foi de 651,62 ms e 698,12 ms: é a fila dos 60 clientes num laço fechado (60 ÷ 92 req/s = 652 ms contra p50 de 651,62 ms; a média por repetição ficou de 627 ms a 683 ms). Que a vazão serial caia quando a instância atende também as frias é compatível com cada transação segurar a trava por mais tempo numa instância mais ocupada (**inferido**; o relatório não mede o tempo com a trava). A admissão não muda a vazão serial: só impede que a espera da quente custe conexões às outras.

**A outbox da mesma instância quase acompanha a escrita.** Cada passada do publisher pega uma conexão do mesmo pool. No bloco 5, com a quente ao lado, o publisher publicou de 627 a 668 eventos/s durante a janela, para uma escrita de 680 a 739 eventos/s (conta: eventos da janela ÷ 8 s, menos o crescimento dos pendentes): os pendentes cresceram nas 3 repetições, até 742 no fim da janela, e o lag p99 foi de 1037 (1004–1126) ms, contra 518 (518–519) ms na linha de base do bloco 4, que publicou de 587 a 651 eventos/s. As repetições do bloco 5 têm de 5440 a 5912 eventos, acima do limiar em que o relatório diz "inclui o limite do emulador" (ver "Outbox lag").

**Por que não houve 503, e quando haveria.** No laço fechado, a fila da quente tem no máximo 56 pedidos numa instância (16 por instância com 3), e o pedido mais lento da execução levou 1441 ms, longe dos 5 s do prazo da fila. Com chegada aberta acima da vazão serial da carteira (mais de cerca de 114 pedidos por segundo nela), a fila em memória cresceria até a espera passar de 5 s, e o fim dela sairia com 503 `LOCK_TIMEOUT`, reenviável com a mesma chave; as frias manteriam as conexões delas, porque a quente não passa de 4 por instância (**inferido**; o gerador não faz chegada aberta). O teste de integração `test/integration/api/hot-wallet-isolation.test.ts` prova os dois lados (as frias respondem; a fila que passa do prazo responde 503 com `Retry-After`); o teste de carga não reproduz esse regime.

**O que este teste não mede: várias carteiras quentes ao mesmo tempo.** Cada bloco tem uma só. Cada carteira disputada segura até 4 conexões por instância, então 5 quentes na mesma instância ocupam as 20 (menos, com os workers segurando conexões), e daí em diante um pedido de outra carteira volta a esperar por conexão e, passados 5 s, recebe 503 `POOL_EXHAUSTED` (o esgotamento foi medido à parte, o 503 é conta do código; ver ["Limitações conhecidas"](architecture/limitations.md#limitações-conhecidas)).

**Antes da admissão.** Na execução `99414fee` (commit `137605a`), mesmo plano e mesma máquina, as frias ao lado da quente tinham p50 de 350,00 ms e vazão de 12 req/s com 1 instância, e p50 de 33,08 ms e p99 de 178,61 ms com 3; com 1 instância, o lag p99 da outbox foi de 6,3 s no `hot` e 8,4 s no `hot-cold`. Mudou mais que a admissão desde então; a medição à parte que trocou só ela mostra a mesma direção, com as frias de 1 instância indo de 12 req/s e p50 de 330 ms para 308 req/s e p50 de 12 ms.

**Resumo honesto:** com a admissão, "carteiras diferentes em paralelo" vale no banco e, nesta medição, quase inteiro na instância: ninguém perdeu dinheiro, nenhum pedido falhou, e um pedido de outra carteira que levava cerca de 13 ms com 1 instância levou cerca de 14 ms com a quente ao lado. O custo ficou na própria carteira quente, com vazão serial de 85 a 114 req/s e latência de centenas de milissegundos para 60 clientes. Os regimes em que o previsto é 503 não foram medidos (ver "Limitações").

### Comparação com a referência anterior

A anterior é a execução `096b033c` (commit `1cf6ca2`): mesma máquina, mesmo plano, mesmas versões e 6 containers no início; a ida e volta ao banco foi de 0,61 ms nela e 0,63 ms nesta. A "CPU fora da aplicação" é a do host menos a das instâncias e a do gerador: PostgreSQL, MiniStack, Docker Desktop e o resto da máquina, juntos.

- **Iguais, dentro do ruído (medido):** com 1 instância, o `hot` (116 e 114 req/s) e o `hot-cold` (frias sem a quente 298 e 299, com a quente 254 e 263; a quente 87 e 92).
- **Mais lentos com 1 instância, com a CPU fora da aplicação na mesma faixa (medido):** `distinct` com 1 cliente (de 87 para 73 req/s, p50 de 11,24 para 13,15 ms), `distinct` com 32 (de 651 para 580) e `mixed` (de 739 para 652). Nos blocos 1 a 6 a CPU fora da aplicação ficou de 3,0 a 11,2 núcleos, contra 3,4 a 10,1. O que roda em todo bloco teve três mudanças: o `hostname` e o `pid` em cada linha de log, o contador `wallet_lock_waits_total` a cada `lockById` de 5 ms ou mais e os 10 laços de recebimento de cada instância esperando na fila em vez de um; o experimento não separa o efeito de cada um (**inferido**).
- **Mais lentos do bloco 7 em diante, com a CPU fora da aplicação acima (medido):** a fila com 1 instância (de 252 para 226 mensagens/s) e todo o grupo de 3 instâncias: `distinct` de 1466 para 1216 req/s, `hot` de 116 para 96, frias do `hot-cold` de 326 para 269 sem a quente e de 308 para 251 com ela, a quente de 105 para 85, `mixed` de 1283 para 1091 e a fila de 486 para 276. A CPU fora da aplicação foi de 14,0 a 14,3 núcleos contra 6,2 a 7,6 na fila com 1 instância, e de 13,9 a 16,5 contra 4,3 a 4,4 no `hot` com 3; as instâncias usaram quase o mesmo que antes no grupo de 3 e mais na fila com 1 (de 89% a 100% de um núcleo, contra 72% a 79%). **Inferido:** a alta começa no primeiro bloco que recebe mensagens com os 10 laços e segue enquanto as 3 instâncias (30 laços) estão de pé, o que é compatível com o emulador trabalhar mais com mais recebimentos simultâneos; o relatório não mede a CPU dele e a máquina não é dedicada, então outro processo também explicaria.
- **A forma do bloco `queue` (medido):** com uma mensagem por recebimento, cada mensagem custa uma `ReceiveMessage`, antes uma para até 10. O tratamento médio de uma mensagem (`queue_message_handling_seconds`: a transação e a exclusão) foi de 23,6 a 24,6 ms para 31,1 a 32,6 ms com 1 instância e de 30,7 a 38,0 ms para 52,6 a 62,9 ms com 3, e o gerador levou mais para enviar as 2200 mensagens (de 496 a 1616 ms para 1225 a 2990 ms com 3 instâncias). Que a causa seja o emulador é **inferido**: a medição não o separa da aplicação.

### Latência

Com 1 cliente (sem fila), o p50 foi de 13,15 ms e o p99 de 20,31 ms, com a instância usando de 25% a 33% de um núcleo: um pedido sozinho passa a maior parte do tempo esperando o banco (**inferido**; a ida e volta é de 0,63 ms e, pela contagem de statements por pedido, feita no código e não repetida sobre a versão final, um pedido faz cerca de uma dezena delas), não executando CPU. Saturada, a instância gasta cerca de 1,8 ms de CPU por pedido (cerca de 103% ÷ 580 req/s, incluindo os workers de fundo e o log em `info`). Nos blocos saturados a latência é essencialmente a fila de clientes (`C ÷ X`, seção anterior) e não o custo do pedido.

### Conflitos de concorrência

Com trava pessimista, o conflito normal é **espera**, não erro; o relatório mostra as três formas:

- **Virou falha:** nenhuma. Zero 503 vistos pelos clientes, zero `transient_failures_total` (de qualquer motivo, inclusive `LOCK_TIMEOUT`, `DEADLOCK` e `POOL_EXHAUSTED`) em todas as repetições dos 13 blocos.
- **Virou espera:** a tabela da espera pela carteira, acima, que junta a fila da admissão e a trava. Os contadores `wallet_lock_contentions_total` (um pedido que entra na fila da carteira) e `wallet_lock_waits_total` (um `lockById` de 5 ms ou mais) não são lidos pelo relatório.
- **Deadlock no banco:** zero, por repetição (aproximado, porque o PostgreSQL publica o contador cerca de uma vez por segundo) e exato na conferência final do banco inteiro. Cada transação trava uma só carteira, regra dos casos de uso que evita ciclos de espera (ver ["Trava pessimista por carteira"](architecture/concurrency.md#trava-pessimista-por-carteira)); este resultado é consistente com isso, mas é uma ausência observada em uma execução, não uma prova.

Zero `LOCK_TIMEOUT` não deve ser lido como "nunca acontece": o pedido mais lento da execução levou 1441 ms (a quente do bloco 11), nenhuma espera passou de 2,5 s, e o prazo de 5 s da fila da carteira só estoura com centenas de pedidos dela à frente numa instância (cerca de 570, a 114 por segundo; **inferido**). Numa execução mais longa, com mais clientes por carteira ou com chegadas sem teto, alguns na cauda seriam possíveis; o contrato da API trata o 503 como reenviável, e o oráculo do teste resolve os desfechos desconhecidos pela consulta da transação.

### Outbox lag

O **lag exato** é `published_at − occurred_at` de cada evento ocorrido na janela, lido no banco depois de o sistema ficar quieto (os dois instantes são gravados pelas instâncias, com o mesmo relógio). O relatório também mostra os gauges `outbox_pending_messages` e `outbox_oldest_pending_age_seconds` a cada segundo e o histograma `outbox_publish_lag_seconds`; o histograma conta mais eventos que o lag exato (os do aquecimento e dos pedidos que terminam depois da janela) e por isso o relatório diz "não comparável" e não mostra os quantis dele.

Lag p99 e tempo de esvaziamento (do fim da janela até não restar evento sem publicar), mediana das repetições (mínimo–máximo):

| Bloco                  | Eventos por repetição | Lag p99 (ms)        | Esvaziamento (ms)   | Pendentes (máximo das leituras de 1 s) |
| ---------------------- | --------------------- | ------------------- | ------------------- | -------------------------------------- |
| 1: distinct, 1 cliente | 1088 a 1200           | 520 (519–522)       | 273 (232–541)       | 66 a 74                                |
| 2: distinct, 1×32      | 8178 a 9364           | 17318 (11910–19806) | 17629 (12110–20091) | 7938 a 9374                            |
| 3: hot, 1×32           | 1808 a 1894           | 515 (514–516)       | 555 (428–586)       | 102 a 118                              |
| 4: hot-cold, 1×4       | 4672 a 4950           | 518 (518–519)       | 226 (207–274)       | 264 a 332                              |
| 5: hot-cold, 1×(4+60)  | 5440 a 5912           | 1037 (1004–1126)    | 1272 (1222–1344)    | 644 a 742                              |
| 6: mixed, 1×32         | 7037 a 7772           | 9407 (8023–10102)   | 9543 (8153–10238)   | 6023 a 6700                            |
| 7: queue, 1            | 4000                  | 555 (523–928)       | 373 (287–427)       | 240 a 258                              |
| 8: distinct, 3×64      | 18616 a 22392         | 46199 (31246–61047) | 47145 (31810–62798) | 17064 a 21396                          |
| 9: hot, 3×64           | 1482 a 1534           | 511 (508–513)       | 1005 (978–1019)     | 84 a 94                                |
| 10: hot-cold, 3×4      | 4128 a 4488           | 515 (514–517)       | 455 (327–507)       | 200 a 244                              |
| 11: hot-cold, 3×(4+60) | 4980 a 5760           | 517 (508–524)       | 1161 (1117–1299)    | 312 a 352                              |
| 12: mixed, 3×64        | 10064 a 11666         | 9142 (8215–14272)   | 9424 (8589–14680)   | 5126 a 6998                            |
| 13: queue, 3           | 4000                  | 452 (223–603)       | 345 (310–377)       | 132 a 196                              |

A leitura, separando o que está medido do que não está:

- **Sem pressão, o lag é de cerca de meio segundo.** Com 1 cliente, no `hot` com 1 e com 3 instâncias e no `hot-cold` (linhas de base e o bloco com a quente com 3 instâncias), o p99 fica entre 508 ms e 524 ms, e o evento pendente mais antigo ficou em até 0,53 s nas leituras de 1 s; na fila, de 223 a 928 ms (a repetição 3 do bloco 7, com o mais antigo em 1,03 s). Isso é coerente com a pausa ociosa de 500 ms do publisher (**inferido**: o relatório mostra o número, não a causa).
- **Com alta escrita, o publisher não acompanha, e o lag passa a depender do tamanho da janela.** O relatório avisa que os pendentes cresceram do começo ao fim da janela nos blocos 2, 5, 6, 8, 10, 11, 12 e 13. Nos blocos 5, 10, 11 e 13 o crescimento é pequeno (até 742 pendentes no fim da janela, com lag p99 de 223 a 1126 ms); nos blocos 2, 6, 8 e 12 o publisher não acompanhou a escrita. Nesse regime, uma janela mais longa daria um lag maior; por isso os lags de 8,0 a 61,0 s **não são uma propriedade do sistema**, e sim o resultado de despejar 8 s de escrita máxima e medir quanto demora até esvaziar. É o pior caso, não o caso típico, e só se aplica a quem escreve sem parar acima do que o publisher publica.
- **Taxas, por conta a partir dos números do relatório** (eventos da janela ÷ 8 s, menos o crescimento dos pendentes): em `distinct` com 1 instância o publisher publicou cerca de 238 a 267 eventos/s durante a janela, e depois dela, com a instância livre das requisições, esvaziou os pendentes a cerca de 440 a 656 eventos/s. Que o publisher fique mais lento enquanto a instância atende pedidos é compatível com os dois dividirem uma thread de JavaScript (**inferido**).
- **Carteira quente com 1 instância (blocos 3 e 5):** o lag p99 ficou em 515 ms e 1037 ms (antes da admissão, 6,3 s e 8,4 s).

**O limite do emulador.** O MiniStack reconstrói o cache de deduplicação das mensagens enviadas nos últimos 5 minutos a cada envio a uma fila FIFO. O custo de um envio cresce então com as mensagens enviadas há pouco: medido, um lote de 10 levou 2,6 ms numa fila nova, 28 ms depois de 20 mil mensagens enviadas e 110 ms depois de 40 mil (medição do emulador feita à parte e não guardada no repositório; a leitura do código dele confirma que o cache é reconstruído a cada envio). Isso é um limite do **emulador**, e por isso:

- O teste **recria a fila de eventos entre as repetições** de um grupo, quando toda a outbox já foi publicada, com o mesmo nome, os mesmos atributos e a mesma URL (a recriação levou de 10 ms a 71 ms por repetição na referência). Sem isso, a repetição seguinte começa com o cache da anterior ainda dentro dos 5 minutos: num teste à parte, não guardado no repositório, só com o bloco `distinct` de 3 instâncias, o lag p99 das repetições 2 e 3 subiu de 46–54 s para 200–219 s, e a execução de 165 s para 498 s. Nada consome a fila de eventos durante a carga; os eventos são conferidos evento a evento pela tabela `outbox_messages`.
- **Dentro de uma repetição de alta escrita, o lag ainda inclui o limite do emulador.** As linhas com mais de 5000 eventos na janela dizem "inclui o limite do emulador" no relatório; o limiar é aproximado (o bloco 11, com até 5760 eventos por repetição, passa dele com lag de meio segundo). O lag de 31 s a 61 s do `distinct` com 3 instâncias soma o publisher que não acompanha e esse custo do emulador, e o experimento não separa as duas partes (**inferido**); o `hot` com 3 instâncias, com poucos eventos, tem 511 ms.
- **Com o SQS real** (**inferido**, não medido), o envio não teria esse custo, e o limite passaria a ser o do próprio publisher (lote de 10, uma passada por vez em cada instância) e as cotas da fila FIFO (ver ["Recebimento"](architecture/messaging.md#recebimento)), não medidas aqui. O lag em alta escrita deste relatório não se extrapola para a AWS, para cima nem para baixo.

### O publisher em lote

Cada passada do publisher reivindica até 10 eventos, envia o lote ao SQS e marca todos como publicados num único statement (`UPDATE ... FROM (VALUES ...)`): 5 statements por passada cheia (medido por um log de queries), contra 14 com um por evento (contagem sobre o código anterior, **inferida**). Medido à parte, em execuções `--quick` (janela de 4 s) com outras suítes rodando: com 1 instância saturada, o esvaziamento caiu de 13,6 s para 8,7 s (cerca de 36%) e o lag p99 cerca de 37%; com 3 instâncias a diferença (2%) ficou dentro do ruído. Com outra janela, esses números **não são comparáveis** com os da referência.

### O que foi conferido

Depois de cada repetição o gerador espera o sistema ficar quieto (outbox publicada, nenhuma transação `PENDING` ou `PENDING_REFERENCE`, fila de entrada vazia) e confere o banco; uma conferência que não teve nenhum caso para olhar falha como "not exercised". A execução de referência passou em **todas**, em todas as repetições, e na conferência final do banco inteiro (1764 carteiras, 152368 transações encerradas, 299526 eventos na outbox, 4979 reversões processadas, 12000 mensagens da inbox):

- **Invariantes:** `saldo == ledger` em cada carteira; cadeia do ledger sem buraco (cada saldo anterior igual ao saldo posterior do lançamento anterior); a reconciliação da API concorda com o banco; um lançamento por transação aplicada e nenhum para as que não foram; nenhum débito duplicado; nenhum saldo negativo; nenhum deadlock; nenhuma referência revertida duas vezes.
- **Livro de partidas dobradas fechado:** nenhum lançamento sem contrapartida e soma zero por moeda, em cada repetição e no banco inteiro.
- **Oráculo do cliente:** o que o cliente viu contra o que o banco tem (mesmo `transactionId`, status e código de falha em cada resposta), o saldo final de cada carteira igual à soma do que o cliente mandou, nenhuma transação que o cliente não mandou, e os desfechos desconhecidos (503, erro de rede, pedido em voo no fim da janela) resolvidos pela consulta da transação. Um débito duplicado pelo servidor quebraria a soma mesmo com o ledger coerente consigo mesmo. As funções de conferência têm testes de unidade com os casos de falha. No `hot-cold`, o oráculo cobre as carteiras frias e a quente juntas, e cada população tem também as próprias conferências de janela (pedidos na janela e ao menos metade com o sucesso esperado).
- **`mixed`:** cada replay devolveu exatamente o original (mesmo `transactionId`, status e saldo, com `idempotentReplay: true`); toda chave reutilizada com outro valor deu 409 e não aplicou nada; em cada reembolso mandado duas vezes ao mesmo tempo, exatamente um aplicado e um rejeitado como já revertido (na primeira repetição do bloco 6, 182 casos, nenhum diferente disso).
- **Outbox evento a evento:** nenhuma linha sem publicar; cada transação encerrada tem exatamente os eventos dela, nenhum evento repetido, nenhum evento sem transação.
- **`queue`:** toda mensagem única aplicada uma vez (inbox e uma transação cada), nenhuma na DLQ, e `duplicate_deliveries_total` igual ao número de duplicatas mandadas (200 em cada repetição).

## Limitações e o que os números não dizem

- **Uma máquina só.** Gerador, instâncias, PostgreSQL e MiniStack disputam a mesma CPU, num Windows com Docker Desktop no meio: o PostgreSQL e o MiniStack passam pela virtualização e pelo encaminhamento de portas, o que soma ao tempo de ida e volta (0,63 ms). Não foi medido o efeito disso nem a diferença para Linux sem Docker Desktop.
- **A máquina não é dedicada** (ver "Ambiente"): é a de desenvolvimento, e a ocupação mudou entre os blocos (o host marcou de 10,2% a 87,0%). O experimento não separa o peso disso nos números, então os números absolutos valem para esta execução; não são uma capacidade do sistema.
- **O emulador não é o SQS.** O que ele sustenta e o custo dele por envio e por recebimento não dizem nada da AWS; as conclusões sobre a fila e o outbox lag valem para o emulador.
- **Janelas curtas.** 8 s por repetição e 3 repetições não mostram efeitos de longo prazo: autovacuum, crescimento de índices, a outbox que nunca apaga linhas publicadas, a fila de eventos que o emulador acumula. O banco terminou a execução com 299526 linhas de outbox, mas isso não é uma execução de horas.
- **Carga simples.** Uma moeda, valores fixos, uma só carteira quente por bloco, nenhum `ROLLBACK`, e no máximo 64 clientes por execução (o limite do gerador no Windows). Nada de rede entre zonas, disco de produção, réplicas, nem a aplicação dentro de container (as instâncias são processos no host).
- **O laço fechado** não mede sobrecarga aberta (ver acima), e as caudas sob saturação são otimistas. No `hot-cold` isso tem um efeito concreto: a medição tem no máximo 60 pedidos simultâneos na carteira quente, e os regimes em que o previsto é 503 (chegada acima da vazão serial, para a quente; cinco ou mais carteiras quentes numa instância, para as outras) não foram medidos.
- **Percentis por repetição** com poucas amostras (544 a 601 pedidos no bloco 1, 624 a 761 na carteira quente do `hot-cold` e 741 a 767 no bloco 9) são ruidosos, e a variação entre repetições deve ser lida junto da mediana.
- **O resultado depende só da corretude.** O relatório não reprova por vazão baixa, e este texto não afirma que um número é bom ou ruim por uma meta: não há meta. Onde diz que um efeito é pequeno ou grande (as frias ao lado da carteira quente), é por comparação com a linha de base medida na mesma execução.

## O que mudaria o resultado

Sem implementar, o que se espera que mude o resultado:

- **Outbox:** um publisher com lote maior, mais de uma passada em paralelo por instância, ou o envio e a marcação sem dividir a thread principal com os pedidos reduziriam o lag em alta escrita; com o SQS real o limite do emulador some (**inferido**). Uma conexão própria para o publisher, fora do pool das requisições (como já são a do `/metrics` e a do readiness), o deixaria de fora quando várias carteiras quentes ocupam o pool (**inferido**).
- **Carteira quente:** menos trabalho dentro da transação que segura a trava (menos idas ao banco por pedido) é o único caminho para a vazão serial dela, porque a trava por carteira é a garantia de exatidão e não pode ser removida.
- **Várias carteiras quentes:** a admissão limita cada carteira a um quinto do pool, mas não o total que as carteiras com fila seguram juntas; um limite para esse total deixaria conexões para as outras carteiras mesmo com cinco ou mais quentes numa instância (**inferido**; não implementado).
- **Fila de entrada:** a vazão pela fila (226 e 276 mensagens/s) ficou abaixo do que o emulador sustenta sozinho (medido sem a aplicação, em outra ocasião: cerca de 1 mil a 1,3 mil mensagens/s recebidas e excluídas); o que a limita não foi isolado (ver ["Comparação com a referência anterior"](#comparação-com-a-referência-anterior)). Medir a CPU do emulador à parte separaria a parte dele da parte da aplicação.
