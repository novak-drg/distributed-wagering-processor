# Teste de carga

Este documento é a análise escrita à mão do teste de carga: como rodar, em que ambiente a execução de referência foi feita, como cada número é medido, o que os números mostram e o que eles não mostram. O enunciado ([`CHALLENGE.md`](CHALLENGE.md), seção 14) pede o ambiente, a metodologia, a vazão, p50, p95 e p99, a taxa de erro, os conflitos de concorrência e o outbox lag, e diz que não há meta de RPS: a qualidade do experimento e a honestidade da análise pesam mais que o número bruto. É assim que este documento foi escrito.

A execução de referência está guardada, sem edição de conteúdo, em [`load-test/2026-11-28-reference.md`](load-test/2026-11-28-reference.md) (o relatório gerado, com todas as tabelas por repetição) e [`load-test/2026-11-28-reference.json`](load-test/2026-11-28-reference.json) (os mesmos dados, para comparar com outra execução). O Biome apenas reformatou as tabelas e o JSON. Os logs das instâncias (cerca de 140 MB) não estão no repositório. O relatório fala em `report.json`: é o arquivo que aqui se chama `2026-11-28-reference.json`.

**A execução de referência mede o código atual.** Ela foi feita no commit `1cf6ca2`, com a árvore limpa; depois dele o histórico só acrescenta documentos, um teste de integração e a correção de um comentário, e `git diff --stat 1cf6ca2 HEAD -- src test/load migrations` mostra só esse comentário, em `src/wagering/domain/failure-code.ts`. Ela substitui a execução `99414fee` (commit `137605a`, que continua no histórico do git), feita antes de várias mudanças no código, entre elas a admissão por carteira, o readiness com conexão própria, o publisher que não agenda backoff por linha quando o envio inteiro falha e a leitura das pendentes pelo worker de referências. As duas rodaram na mesma máquina, com o mesmo plano, as mesmas versões e 6 containers no início; a ida e volta ao banco foi de 0,70 ms numa e 0,61 ms na outra. Fora da carteira quente, a vazão subiu no `distinct` (de 519 para 651 req/s com 1 instância e de 1234 para 1466 com 3) e no `mixed` com 1 instância (de 594 para 739), e quase não mudou no `mixed` com 3 (1305 e 1283) nem no `hot` com 1 (116 e 116). O experimento não separa quanto disso é do código e quanto é do estado da máquina, que não estava parada em nenhuma das duas; a admissão sozinha não explica a subida do `distinct`, porque a medição à parte que trocou só ela não viu diferença nesse cenário (ver ["Admissão por carteira"](architecture/concurrency.md#admissão-por-carteira); **inferido**). O que mudou com a carteira quente está em ["A carteira quente ao lado de carteiras frias"](#a-carteira-quente-ao-lado-de-carteiras-frias).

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
- **Duração.** O plano padrão levou 659 s na referência. O `--quick` roda uma repetição de 4 s por bloco, com 500 mensagens na fila.
- **Onde fica o relatório.** `load-results/<data>-<id>/` (ignorada pelo git): `report.md`, `report.json` e `instances/*.log` (o `stdout` e o `stderr` de cada instância). O caminho do `report.md` é a penúltima linha do console.
- **Código de saída.** 0 se todas as conferências de corretude passaram; 1 se alguma falhou ou se um bloco não rodou; 2 para argumento inválido; 130 se a execução foi interrompida. A execução nunca falha por ser lenta.
- **Não rode junto** com `test:integration` ou `test:processes`: as três instâncias abrem até 66 conexões (20 do pool e 2 próprias cada; ver ["Pool de conexões"](architecture/concurrency.md#pool-de-conexões)), o gerador abre as dele, o PostgreSQL aceita 100, e as suítes disputariam também a CPU e a medição.
- **Para comparar duas execuções**, use as mesmas opções (e a mesma `--seed`), compare a mediana e o intervalo de cada bloco (`blocks[].throughput`, `p50`, `p95`, `p99` e `outboxLagP99` no JSON, cada um com `median`, `min` e `max`; nos blocos `hot-cold` com carteira quente, `blocks[].hot` traz `throughput`, `p50`, `p95`, `p99` e `errorRate` da quente) e compare antes as tabelas de ambiente: uma diferença de CPU ocupada, de versão ou de tempo de ida e volta ao banco explica mais que uma mudança no código. Execuções de plano diferente (janela de 4 s contra 8 s, por exemplo) não são comparáveis no outbox lag, como mostra a seção "Outbox lag".
- **No CI**, cada push na `main` e cada pull request rodam `bun run test:load -- --quick` e guardam `load-results/` como artefato `load-test-report`. O número do runner é de uma VM compartilhada e de outro sistema (Linux); não é referência e não entra nas tabelas abaixo.

## Ambiente

Da seção 2 do relatório de referência (execução `096b033c`, commit `1cf6ca2`, árvore limpa).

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
| Consumidor da fila           | 10 mensagens por recebimento, espera longa de 5 s                                           |
| Ida e volta ao banco         | 0,61 ms (mediana de `SELECT 1` a partir do gerador)                                         |
| Containers rodando no início | 6 (a contagem inclui o PostgreSQL e o MiniStack do teste)                                   |

O gerador de carga, as instâncias, o PostgreSQL e o MiniStack rodam **na mesma máquina** e disputam a mesma CPU. É a máquina de desenvolvimento, não uma máquina dedicada: a execução rodou sem nenhuma suíte nem outro teste junto, mas com o Docker Desktop e o resto do sistema. O host marcou de 11,7% a 65,5% de CPU durante as janelas medidas. No bloco de 1 cliente, o host marcava de 11,7% a 13,1% da máquina (3,7 a 4,2 núcleos lógicos dos 32) enquanto o gerador usava de 1,2% a 2,5% de um núcleo e a instância de 31% a 46% de um núcleo: a maior parte dessa CPU não era da instância nem do gerador. **O relatório não separa** quanto vinha do PostgreSQL e do MiniStack do próprio teste, do Docker Desktop e do resto da máquina.

## Metodologia

A seção 3 do relatório descreve cada número com precisão. O resumo, com o porquê:

- **Ferramenta: um script em Bun**, sem k6. Nada a instalar (o Bun já é exigido pelo projeto), a mesma linguagem e o mesmo suporte de teste do projeto, e a conferência de corretude, que é metade do valor do experimento, roda no mesmo processo que gerou a carga. O gerador foi medido à parte contra um servidor de eco (medição não guardada no repositório): sustenta cerca de 51 mil req/s, muito acima do que a aplicação alcança. Na referência ele usou de 1,2% a 29,5% de um núcleo durante as janelas medidas, então não é o gargalo. Alternativa descartada: k6 em container, que não confere o banco sem um binário compilado com extensão.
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

Num laço fechado, quando o sistema trava, os clientes travam junto e deixam de mandar pedidos. Um sistema real, com chegadas independentes das respostas, continuaria recebendo pedidos durante a travada, e a fila e a latência deles seriam maiores. O laço fechado não vê isso, o efeito conhecido como _coordinated omission_. As latências sob saturação são, portanto, **otimistas** em relação a um sistema aberto sob sobrecarga. O que elas medem é o tempo de serviço mais a fila dos outros clientes do próprio bloco: com `C` clientes e vazão `X`, a latência média é `C ÷ X`, e a típica fica perto dela. Confere nos dados (com a vazão da tabela de resultados): 32 ÷ 651 req/s = 49 ms contra p50 de 49,42 ms em `distinct` (1 instância); 32 ÷ 116 req/s = 276 ms contra 274,13 ms na carteira quente; 64 ÷ 1466 req/s = 44 ms contra 42,62 ms em `distinct` (3 instâncias); 60 ÷ 105 req/s = 571 ms contra 574,03 ms na carteira quente do `hot-cold` com 3 instâncias. O bloco de 1 cliente existe para mostrar a latência sem fila (p50 de 11,24 ms).

O laço fechado pesa mais no `hot-cold`: a carteira quente tem no máximo os 60 clientes dela em voo, e a medição mostra o efeito de 60 pedidos simultâneos numa carteira, não o de uma chegada sem teto. A seção "A carteira quente ao lado de carteiras frias" diz o que mudaria.

Uma alternativa seria uma taxa de chegada fixa, que mede a latência corrigida, mas exige escolher uma taxa abaixo da capacidade de cada máquina, que não conhecemos de antemão, e acima de 64 pedidos em voo o gerador não a sustenta. Ficou descartada; o que ela mediria está nesta seção como limitação.

## Resultados

Execução de referência, plano padrão, resultado aprovado em 659 s. Mediana das 3 repetições e, entre parênteses, o mínimo e o máximo. Vazão em req/s (operações/s no `mixed`; mensagens/s na `queue`); latências em ms. Nos blocos 5 e 11 (`hot-cold` com a carteira quente), uma linha é das carteiras frias e outra da quente, medidas na mesma janela. Todos os blocos tiveram **taxa de erro 0,00%, zero 503, zero `LOCK_TIMEOUT` e zero deadlocks**, nas duas populações do `hot-cold` também.

| Bloco | Cenário                      | Instâncias | Clientes | Vazão            | p50    | p95    | p99                    |
| ----- | ---------------------------- | ---------- | -------- | ---------------- | ------ | ------ | ---------------------- |
| 1     | distinct                     | 1          | 1        | 87 (82–87)       | 11,24  | 13,28  | 15,61 (14,96–17,32)    |
| 2     | distinct                     | 1          | 32       | 651 (633–670)    | 49,42  | 64,12  | 70,83 (70,04–76,72)    |
| 3     | hot                          | 1          | 32       | 116 (112–116)    | 274,13 | 298,54 | 311,80 (287,77–316,92) |
| 4     | hot-cold, frias sem a quente | 1          | 4        | 298 (270–300)    | 12,86  | 17,12  | 21,81 (21,72–27,50)    |
| 5     | hot-cold, frias com a quente | 1          | 4        | 254 (241–270)    | 15,16  | 20,31  | 25,13 (22,82–25,24)    |
| 5     | hot-cold, quente             | 1          | 60       | 87 (79–94)       | 656,23 | 777,96 | 788,91 (695,69–811,89) |
| 6     | mixed                        | 1          | 32       | 739 (686–748)    | 40,09  | 82,40  | 109,42 (107,99–117,39) |
| 7     | queue                        | 1          | n/d      | 252 (238–265)    | n/d    | n/d    | n/d                    |
| 8     | distinct                     | 3          | 64       | 1466 (1429–1493) | 42,62  | 55,61  | 66,86 (63,96–70,58)    |
| 9     | hot                          | 3          | 64       | 116 (116–116)    | 548,45 | 608,30 | 632,89 (617,13–637,52) |
| 10    | hot-cold, frias sem a quente | 3          | 4        | 326 (325–326)    | 11,88  | 14,86  | 19,07 (18,08–20,20)    |
| 11    | hot-cold, frias com a quente | 3          | 4        | 308 (304–313)    | 12,67  | 15,65  | 19,74 (18,71–20,20)    |
| 11    | hot-cold, quente             | 3          | 60       | 105 (104–106)    | 574,03 | 633,34 | 647,97 (638,44–685,93) |
| 12    | mixed                        | 3          | 64       | 1283 (1142–1322) | 33,79  | 162,60 | 270,09 (241,16–313,22) |
| 13    | queue                        | 3          | n/d      | 486 (395–545)    | n/d    | n/d    | n/d                    |

Na `queue` não há latência de pedido: o tempo até aplicar fica na seção do bloco (com 3 instâncias, a mediana por repetição ficou entre 1,70 s e 2,60 s e é sobretudo tempo em fila, porque a fila é despejada de uma vez). Cada repetição de um bloco HTTP tem de 632 pedidos (a carteira quente do bloco 5) a 11945 (bloco 8) iniciados na janela. No bloco 1 (655 a 694 por repetição) e na carteira quente (632 a 850 no `hot-cold`, 924 a 927 no bloco 9) o p99 vem de poucas amostras e é ruidoso. A **variação entre repetições** é real: o p99 da quente no bloco 5 foi de 695,69 a 811,89 ms em repetições idênticas, e na repetição 3 do bloco 4 o host marcou 33,2% da máquina, contra 22,5% a 24,2% nas outras duas, com vazão de 270 req/s (298 e 300 nas outras), um pedido de 575 ms e lag p99 da outbox de 801 ms.

Não há ainda um número do CI (Linux) ao lado destes: quando houver, é de outro ambiente e não substitui a referência.

## Análise

### O que escala e o que não escala

**Carteiras distintas escalam com instâncias, menos que o proporcional.** Com 1 instância e 32 clientes, 651 req/s; com 3 instâncias e 64 clientes, 1466 req/s, cerca de 2,3 vezes (os dois blocos têm números de clientes diferentes; uma instância já está saturada com 32). A instância saturada usou de 104% a 111% de um núcleo (medido); como o JavaScript roda numa thread só e o excedente acima de 100% é de threads auxiliares, a thread principal é o provável limite (**inferido**, não foi medido por thread). Com 3 instâncias, cada uma ficou entre 107% e 131% e o host entre 64% e 65% da máquina, o que não indica falta de CPU no total; por que o ganho não chega a 3 vezes (o PostgreSQL e o MiniStack na mesma máquina, por exemplo) o experimento não isolou (**inferido**). Pelos mesmos números, o `mixed` foi de 739 para 1283 operações/s (1,7 vez) e a fila de 252 para 486 mensagens/s (1,9 vez); na fila a instância usou de 72% a 79% de um núcleo, então o que a limita não ficou isolado.

**A carteira quente não escala com instâncias, e isso é o projeto.** A exclusão mútua de uma carteira é a trava de linha do PostgreSQL (`SELECT ... FOR UPDATE`), não um lock global: o enunciado proíbe o lock global (restrição 6 da seção 5), e com carteiras distintas nada se bloqueia. Com todos os clientes numa carteira, a vazão ficou em 116 req/s com 1 instância e com 3. O tempo que uma transação fica com a trava aparece como o inverso da vazão: no máximo cerca de 8,6 a 8,9 ms por pedido (1 ÷ 116 a 1 ÷ 112), um limite superior, porque a vazão serial também inclui o repasse da trava de uma transação para a seguinte. Outra evidência de que o limite é a trava e não a CPU: na carteira quente as instâncias usaram de 41% a 45% de um núcleo (1 instância) e de 14% a 21% cada (3 instâncias), contra mais de 100% em `distinct`.

**Espera pela carteira**, medida na instância pelo histograma `wallet_lock_wait_seconds`. Ele recebe uma observação por espera: uma na fila da admissão por carteira, só para o pedido que entrou nela, e outra na trava da linha (ver ["Admissão por carteira"](architecture/concurrency.md#admissão-por-carteira)). Um pedido que entrou na fila conta duas vezes, e a média é por espera, não por pedido. A medição inclui a espera na fila do laço de eventos da própria instância, e por isso `distinct` não é zero. A linha de base é o `distinct` com os mesmos clientes e instâncias, onde por construção não há disputa. Nos blocos `hot-cold` o histograma soma as frias e a quente:

| Bloco                    | Esperas por repetição | Média (ms)    | Acima de 50 ms | Acima de 500 ms | Acima de 2500 ms |
| ------------------------ | --------------------- | ------------- | -------------- | --------------- | ---------------- |
| 1: distinct, 1 cliente   | 655 a 694             | 0,9           | 0%             | 0%              | 0%               |
| 2: distinct, 1×32 (base) | 5071 a 5366           | 2,4 a 2,5     | 0%             | 0%              | 0%               |
| 3: hot, 1×32             | 1843 a 1917           | 130,4 a 135,5 | 49,9%          | 0%              | 0%               |
| 5: hot-cold, 1×(4+60)    | 3303 a 3777           | 132,3 a 152,9 | 21,3% a 21,5%  | 20,8% a 21,3%   | 0%               |
| 8: distinct, 3×64 (base) | 11374 a 11943         | 2,9 a 3,2     | 0%             | 0%              | 0%               |
| 9: hot, 3×64             | 1961 a 1965           | 268,3 a 268,8 | 99,5% a 99,8%  | 2,1% a 3,9%     | 0%               |
| 11: hot-cold, 3×(4+60)   | 4199 a 4309           | 115,3 a 118,1 | 40,8% a 41,1%  | 0,4% a 1,9%     | 0%               |
| 6: mixed, 1×32           | 4210 a 4619           | 10,5 a 11,8   | 0,5% a 1,1%    | 0%              | 0%               |
| 12: mixed, 3×64          | 7044 a 8145           | 38,5 a 46,7   | 25,6% a 29,4%  | 0%              | 0%               |

No `hot` com 1 instância há cerca de duas esperas por pedido (1843 a 1917 por repetição, para 897 a 930 pedidos iniciados na janela), e metade delas, 49,9%, passa de 50 ms: é o que se espera com 4 vagas, em que quase todo pedido espera muito na fila, sem conexão, e depois pouco na trava, atrás de no máximo 3 sessões (**inferido**: o histograma não separa as duas esperas). Com 3 instâncias são 4 vagas em cada, até 12 sessões na trava, e quase todas as esperas passam de 50 ms. Os 64 clientes dobram a fila na mesma carteira, e o p50 e o p99 dobraram juntos (de 274 para 548 ms e de 312 para 633 ms, 2,0 vezes cada), com máximo de 644 ms. A cauda ficou estreita em todos os blocos com a quente: o p99 ficou em no máximo cerca de 1,2 vez o p50. Na referência anterior, sem a admissão, o p99 do `hot` tinha crescido 2,4 vezes de 1 para 3 instâncias (de 318 para 769 ms), e a quente do `hot-cold` com 3 instâncias teve p99 de 2,00 s. É compatível com a fila da admissão ser por ordem de chegada e com só 4 sessões por instância disputarem a trava no banco, que o PostgreSQL não concede em ordem de chegada (**inferido**; o relatório não mede a ordem de concessão). Nenhuma espera passou de 2,5 s: não houve `LOCK_TIMEOUT`. A espera por conexão do pool continua sem métrica: a latência do cliente soma a fila da vaga, a trava, o pool e o serviço.

### A carteira quente ao lado de carteiras frias

A seção 8 do enunciado pede que carteiras diferentes sejam processadas em paralelo. A trava garante isso no banco: uma carteira fria nunca espera a trava da quente, por construção (as travas são por linha). Mas cada instância tem **um** pool de 20 conexões, e um pedido que espera a trava segura uma conexão durante a espera. A admissão por carteira (`src/wagering/application/wallet-admission.ts`; ver ["Admissão por carteira"](architecture/concurrency.md#admissão-por-carteira)) limita isso: em cada instância, uma carteira tem no máximo um quinto do pool em execução ao mesmo tempo (4 vagas com 20 conexões), e os outros pedidos dela esperam numa fila da própria carteira, em memória, sem conexão e por ordem de chegada, por até 5 s. O `hot-cold` mede o que sobra para as frias. Mediana das repetições (mínimo–máximo):

| Clientes                       | Instâncias | Número | Vazão (req/s) | p50 (ms)               | p95 (ms)               | p99 (ms)               | 503 |
| ------------------------------ | ---------- | ------ | ------------- | ---------------------- | ---------------------- | ---------------------- | --- |
| frias, sem a quente (bloco 4)  | 1          | 4      | 298 (270–300) | 12,86 (12,75–13,03)    | 17,12 (17,05–18,20)    | 21,81 (21,72–27,50)    | 0   |
| frias, com a quente (bloco 5)  | 1          | 4      | 254 (241–270) | 15,16 (14,06–16,15)    | 20,31 (19,20–21,06)    | 25,13 (22,82–25,24)    | 0   |
| quente (bloco 5)               | 1          | 60     | 87 (79–94)    | 656,23 (634,03–767,89) | 777,96 (686,99–800,23) | 788,91 (695,69–811,89) | 0   |
| frias, sem a quente (bloco 10) | 3          | 4      | 326 (325–326) | 11,88 (11,80–11,90)    | 14,86 (14,76–14,88)    | 19,07 (18,08–20,20)    | 0   |
| frias, com a quente (bloco 11) | 3          | 4      | 308 (304–313) | 12,67 (12,42–12,74)    | 15,65 (15,54–16,16)    | 19,74 (18,71–20,20)    | 0   |
| quente (bloco 11)              | 3          | 60     | 105 (104–106) | 574,03 (567,90–577,87) | 633,34 (613,36–647,56) | 647,97 (638,44–685,93) | 0   |

Erros por código: nenhum, nas duas populações e nas 3 repetições de cada bloco. Zero 503 vistos pelos clientes e zero `transient_failures_total` de qualquer motivo, inclusive `LOCK_TIMEOUT` e `POOL_EXHAUSTED`. Todas as conferências de corretude passaram nos quatro blocos: saldo igual ao ledger, nenhum saldo negativo, nenhum débito duplicado, o saldo de cada carteira igual à soma do que o cliente mandou.

**Com 1 instância, as frias ao lado da quente ficaram cerca de 18% mais lentas, sem erro nenhum.** O p50 delas foi de 12,86 ms para 15,16 ms, o p99 de 21,81 ms para 25,13 ms, e a vazão de 298 para 254 req/s (85% da linha de base). Dos 60 pedidos da quente, no máximo 4 seguram conexão; os outros 56 esperam na memória, e sobram 16 das 20 conexões para as 4 frias e os workers (conta do código; a espera pelo pool não tem métrica). O que elas ainda perdem é compatível com a instância dividir a thread e o banco com os pedidos da quente, e a instância usou de 85% a 95% de um núcleo, contra 71% a 79% na linha de base, mas o experimento não separa a causa (**inferido**).

**Com 3 instâncias, as frias ficaram perto da linha de base:** p50 de 11,88 para 12,67 ms, p99 de 19,07 para 19,74 ms e vazão de 326 para 308 req/s (95%). Cada instância dá à quente no máximo 4 conexões, 12 sessões no banco ao todo. A medição à parte de ["Admissão por carteira"](architecture/concurrency.md#admissão-por-carteira), com `--quick` (uma repetição de 4 s por bloco), deu a ordem inversa entre 1 e 3 instâncias (95% e 81% da linha de base); com tão poucas repetições, a diferença entre 1 e 3 instâncias não é firme, e este texto não tira conclusão dela.

**O que continua custando é a própria carteira quente.** Ao lado das frias ela fez 87 req/s com 1 instância e 105 com 3, contra 116 sozinha (bloco `hot`, com 32 e com 64 clientes), e o p50 dela foi de 656,23 ms e 574,03 ms: é a fila dos 60 clientes num laço fechado (60 ÷ 87 req/s = 690 ms contra p50 de 656,23 ms; a média por repetição ficou de 634 ms a 759 ms). Que a vazão serial caia quando a instância atende também as frias é compatível com cada transação segurar a trava por mais tempo numa instância mais ocupada (**inferido**; o relatório não mede o tempo com a trava). A admissão não muda a vazão serial: só impede que a espera da quente custe conexões às outras.

**A outbox da mesma instância quase acompanha a escrita.** Cada passada do publisher pega uma conexão do mesmo pool. No bloco 5, com a quente ao lado, o publisher publicou de 580 a 656 eventos/s durante a janela, para uma escrita de 640 a 728 eventos/s (conta: eventos da janela ÷ 8 s, menos o crescimento dos pendentes): os pendentes cresceram nas 3 repetições, até 730 no fim da janela, e o lag p99 foi de 1011 (794–1111) ms, contra 527 (515–801) ms na linha de base do bloco 4, que publicou de 571 a 613 eventos/s. Na referência anterior, sem a admissão, o publisher dessa instância tinha caído para 27 a 29 eventos/s e o lag p99 tinha ido a 8,4 s. É compatível com a admissão ter tirado a passada do publisher da fila do pool atrás da quente (**inferido**: a espera do publisher por conexão não tem métrica). As repetições do bloco 5 têm de 5122 a 5826 eventos, acima do limiar em que o relatório diz "inclui o limite do emulador" (ver "Outbox lag").

**Por que não houve 503, e quando haveria.** No laço fechado, a fila da quente tem no máximo 56 pedidos numa instância (16 por instância com 3), e o pedido mais lento da execução levou 830 ms, longe dos 5 s do prazo da fila. Com chegada aberta acima da vazão serial da carteira (mais de cerca de 116 pedidos por segundo nela), a fila em memória cresceria pelo excesso até a espera passar de 5 s, e os pedidos do fim dela sairiam com 503 `LOCK_TIMEOUT`, reenviáveis com a mesma chave; as frias continuariam com as conexões delas, porque a quente não passa de 4 por instância (**inferido**; o gerador não faz chegada aberta). O teste de integração `test/integration/api/hot-wallet-isolation.test.ts`, com o pool em 10 e a trava presa pelo teste, prova os dois lados: as frias respondem, e a fila que passa do prazo responde 503 com `Retry-After`. O teste de carga não reproduz esse regime.

**O que este teste não mede: várias carteiras quentes ao mesmo tempo.** Cada bloco tem uma só. Cada carteira disputada segura até 4 conexões por instância, então 5 quentes na mesma instância ocupam as 20 (menos, com os workers segurando conexões), e daí em diante um pedido de outra carteira volta a esperar por conexão e, passados 5 s, recebe 503 `POOL_EXHAUSTED` (conta do código, não medida; ver ["Limitações conhecidas"](architecture/limitations.md#limitações-conhecidas)).

**Antes da admissão.** Na referência anterior (execução `99414fee`, commit `137605a`), com o mesmo plano e na mesma máquina, as frias ao lado da quente tinham p50 de 350,00 ms e vazão de 12 req/s com 1 instância, e p50 de 33,08 ms e p99 de 178,61 ms com 3. Entre as duas execuções mudou mais que a admissão; a medição à parte que trocou só ela mostra a mesma direção, com as frias de 1 instância indo de 12 req/s e p50 de 330 ms para 308 req/s e p50 de 12 ms.

**Resumo honesto:** com a admissão, "carteiras diferentes em paralelo" vale no banco e, nesta medição, quase inteiro na instância: ninguém perdeu dinheiro, nenhum pedido falhou, e um pedido de outra carteira que levava cerca de 13 ms com 1 instância levou cerca de 15 ms com a quente ao lado. O custo ficou na própria carteira quente, com vazão serial de 87 a 116 req/s e latência de centenas de milissegundos para 60 clientes. Não foram medidos os dois regimes em que o previsto é 503: chegada aberta acima da vazão serial (para a quente) e cinco ou mais carteiras quentes na mesma instância (para as outras).

### Latência

Com 1 cliente (sem fila), o p50 foi de 11,24 ms e o p99 de 15,61 ms, com a instância usando de 31% a 46% de um núcleo: um pedido sozinho passa a maior parte do tempo esperando o banco (**inferido**; a ida e volta é de 0,61 ms e, pela contagem de statements por pedido, feita no código e não repetida sobre a versão final, um pedido faz cerca de uma dezena delas), não executando CPU. Saturada, a instância gasta cerca de 1,6 ms de CPU por pedido (cerca de 107% ÷ 651 req/s, incluindo os workers de fundo e o log em `info`). Nos blocos saturados a latência é essencialmente a fila de clientes (`C ÷ X`, seção anterior) e não o custo do pedido.

### Conflitos de concorrência

Com trava pessimista, o conflito normal é **espera**, não erro; o relatório mostra as três formas:

- **Virou falha:** nenhuma. Zero 503 vistos pelos clientes, zero `transient_failures_total` (de qualquer motivo, inclusive `LOCK_TIMEOUT`, `DEADLOCK` e `POOL_EXHAUSTED`) em todas as repetições dos 13 blocos.
- **Virou espera:** a tabela da espera pela carteira, acima, que junta a fila da admissão e a trava. O contador `wallet_lock_contentions_total`, que sobe quando um pedido entra na fila da carteira, não é lido pelo relatório.
- **Deadlock no banco:** zero, por repetição (aproximado, porque o PostgreSQL publica o contador cerca de uma vez por segundo) e exato na conferência final do banco inteiro. Cada transação trava uma só carteira, regra dos casos de uso que evita ciclos de espera (ver ["Trava pessimista por carteira"](architecture/concurrency.md#trava-pessimista-por-carteira)); este resultado é consistente com isso, mas é uma ausência observada em uma execução, não uma prova.

Zero `LOCK_TIMEOUT` não deve ser lido como "nunca acontece": o pedido mais lento da execução levou 830 ms (a quente do bloco 5), nenhuma espera passou de 2,5 s, e o prazo de 5 s da fila da carteira só estoura com centenas de pedidos dela à frente numa instância (cerca de 580, a 116 por segundo; **inferido**). Numa execução mais longa, com mais clientes por carteira ou com chegadas sem teto, alguns na cauda seriam possíveis; o contrato da API trata o 503 como reenviável, e o oráculo do teste resolve os desfechos desconhecidos pela consulta da transação.

### Outbox lag

O **lag exato** é `published_at − occurred_at` de cada evento ocorrido na janela, lido no banco depois de o sistema ficar quieto (os dois instantes são gravados pelas instâncias, com o mesmo relógio). O relatório também mostra os gauges `outbox_pending_messages` e `outbox_oldest_pending_age_seconds` a cada segundo e o histograma `outbox_publish_lag_seconds`; o histograma conta mais eventos que o lag exato (os do aquecimento e dos pedidos que terminam depois da janela) e por isso o relatório diz "não comparável" e não mostra os quantis dele.

Lag p99 e tempo de esvaziamento (do fim da janela até não restar evento sem publicar), mediana das repetições (mínimo–máximo):

| Bloco                  | Eventos por repetição | Lag p99 (ms)        | Esvaziamento (ms)   | Pendentes (máximo das leituras de 1 s) |
| ---------------------- | --------------------- | ------------------- | ------------------- | -------------------------------------- |
| 1: distinct, 1 cliente | 1310 a 1390           | 514 (514–516)       | 338 (219–478)       | 84 a 90                                |
| 2: distinct, 1×32      | 10128 a 10728         | 18355 (17143–19211) | 18594 (17425–19473) | 10110 a 10648                          |
| 3: hot, 1×32           | 1794 a 1862           | 516 (515–517)       | 553 (440–605)       | 110 a 116                              |
| 4: hot-cold, 1×4       | 4322 a 4804           | 527 (515–801)       | 233 (227–282)       | 246 a 330                              |
| 5: hot-cold, 1×(4+60)  | 5122 a 5826           | 1011 (794–1111)     | 1247 (1030–1305)    | 496 a 730                              |
| 6: mixed, 1×32         | 7401 a 8063           | 10353 (10240–10420) | 10499 (10390–10582) | 6668 a 7053                            |
| 7: queue, 1            | 4000                  | 538 (531–550)       | 520 (351–530)       | 290 a 306                              |
| 8: distinct, 3×64      | 22856 a 23898         | 47049 (39956–48805) | 48096 (40869–49847) | 20718 a 22462                          |
| 9: hot, 3×64           | 1848 a 1854           | 507 (505–510)       | 1021 (972–1033)     | 102 a 120                              |
| 10: hot-cold, 3×4      | 5190 a 5222           | 513 (512–514)       | 309 (245–438)       | 292 a 356                              |
| 11: hot-cold, 3×(4+60) | 6528 a 6706           | 513 (512–516)       | 848 (789–1018)      | 378 a 428                              |
| 12: mixed, 3×64        | 12109 a 14076         | 9603 (7525–10332)   | 9900 (7692–10637)   | 5632 a 7644                            |
| 13: queue, 3           | 4000                  | 522 (463–529)       | 341 (334–345)       | 278 a 694                              |

A leitura, separando o que está medido do que não está:

- **Sem pressão, o lag é de cerca de meio segundo.** Com 1 cliente, no `hot` com 1 e com 3 instâncias, nas linhas de base do `hot-cold`, no `hot-cold` com 3 instâncias e na fila, o p99 fica entre 463 ms e 550 ms (medianas de 507 ms a 538 ms), com uma exceção, a repetição 3 do bloco 4 (801 ms), e o evento pendente mais antigo ficou em até 0,53 s nas leituras de 1 s. Isso é coerente com a pausa ociosa de 500 ms do publisher (**inferido**: o relatório mostra o número, não a causa).
- **Com alta escrita, o publisher não acompanha, e o lag passa a depender do tamanho da janela.** O relatório avisa que os pendentes cresceram do começo ao fim da janela nos blocos 2, 5, 6, 8, 10, 11 e 12. Nos blocos 5, 10 e 11 o crescimento é pequeno (até 730 pendentes no fim da janela, com lag p99 de 512 a 1111 ms); nos blocos 2, 6, 8 e 12 o publisher não acompanhou a escrita. Nesse regime, uma janela mais longa daria um lag maior; por isso os lags de 7,5 a 48,8 s **não são uma propriedade do sistema**, e sim o resultado de despejar 8 s de escrita máxima e medir quanto demora até esvaziar. É o pior caso, não o caso típico, e só se aplica a quem escreve sem parar acima do que o publisher publica.
- **Taxas, por conta a partir dos números do relatório** (eventos da janela ÷ 8 s, menos o crescimento dos pendentes): em `distinct` com 1 instância o publisher publicou cerca de 286 a 303 eventos/s durante a janela, e depois dela, com a instância livre das requisições, esvaziou os pendentes a cerca de 544 a 587 eventos/s. Que o publisher fique mais lento enquanto a instância atende pedidos é compatível com os dois dividirem uma thread de JavaScript (**inferido**).
- **Carteira quente com 1 instância (blocos 3 e 5):** o lag p99 ficou em 516 ms e 1011 ms. Na referência anterior, sem a admissão, foi de 6,3 s e 8,4 s, com o publisher dessa instância caindo para 84 a 88 e 27 a 29 eventos/s (ver a seção anterior).

**O limite do emulador.** O MiniStack reconstrói o cache de deduplicação das mensagens enviadas nos últimos 5 minutos a cada envio a uma fila FIFO. O custo de um envio cresce então com as mensagens enviadas há pouco: medido, um lote de 10 levou 2,6 ms numa fila nova, 28 ms depois de 20 mil mensagens enviadas e 110 ms depois de 40 mil (medição do emulador feita à parte e não guardada no repositório; a leitura do código dele confirma que o cache é reconstruído a cada envio). Isso é um limite do **emulador**, e por isso:

- O teste **recria a fila de eventos entre as repetições** de um grupo, quando toda a outbox já foi publicada, com o mesmo nome, os mesmos atributos e a mesma URL (a recriação levou de 12 ms a 73 ms por repetição na referência). Sem isso, a repetição seguinte começa com o cache da anterior ainda dentro dos 5 minutos: num teste à parte, não guardado no repositório, só com o bloco `distinct` de 3 instâncias, o lag p99 das repetições 2 e 3 subiu de 46–54 s para 200–219 s, e a execução de 165 s para 498 s. Nada consome a fila de eventos durante a carga; os eventos são conferidos evento a evento pela tabela `outbox_messages`.
- **Dentro de uma repetição de alta escrita, o lag ainda inclui o limite do emulador.** As linhas com mais de 5000 eventos na janela dizem "inclui o limite do emulador" no relatório; o limiar é aproximado (os blocos 10 e 11, com 5190 a 6706 eventos por repetição, passam dele com lag de meio segundo). O lag de 40 s a 49 s do `distinct` com 3 instâncias soma o publisher que não acompanha e esse custo do emulador, e o experimento não separa as duas partes (**inferido**); o `hot` com 3 instâncias, com poucos eventos, tem 507 ms. Os três publishers das instâncias dividem um único emulador.
- **Com o SQS real** (**inferido**, não medido): o envio a uma fila FIFO não teria esse custo que cresce com as mensagens recentes, então o lag em alta escrita seria menor que o medido aqui. O limite passaria a ser o do próprio publisher (lote de 10, uma passada por vez em cada instância) e as cotas de vazão da fila FIFO, que não foram consultadas nem medidas neste trabalho. Por isso o número de lag em alta escrita deste relatório não deve ser extrapolado para a AWS, para cima nem para baixo.

### O publisher em lote

Cada passada do publisher reivindica até 10 eventos, envia o lote ao SQS e marca todos como publicados num único statement (`UPDATE ... FROM (VALUES ...)`) em vez de um por evento: de 14 statements por passada cheia (contagem feita sobre o código anterior à mudança, **inferida**) para 5 (medido por um log de queries numa passada real). A referência já roda com essa mudança e não tem um "antes". O ganho foi medido à parte, em execuções `--quick` (1 repetição, janela de 4 s), duas de cada lado, numa máquina com outras suítes rodando: com 1 instância saturada, o esvaziamento caiu de 13,6 s para 8,7 s em média (cerca de 36%) e o lag p99 cerca de 37%; com 3 instâncias a diferença (2%) ficou dentro do ruído, porque as duas execuções "antes" diferem 40% entre si, e a causa de o ganho não aparecer ali não foi investigada. A vazão HTTP não mudou além do ruído. Esses números, de janela de 4 s, **não são comparáveis** com os da referência: o lag depende da janela.

### O que foi conferido

Depois de cada repetição o gerador espera o sistema ficar quieto (outbox publicada, nenhuma transação `PENDING` ou `PENDING_REFERENCE`, fila de entrada vazia) e confere o banco; uma conferência que não teve nenhum caso para olhar falha como "not exercised". A execução de referência passou em **todas**, em todas as repetições, e na conferência final do banco inteiro (1764 carteiras, 171131 transações encerradas, 335896 eventos na outbox, 5831 reversões processadas, 12000 mensagens da inbox):

- **Invariantes:** `saldo == ledger` em cada carteira; cadeia do ledger sem buraco (cada saldo anterior igual ao saldo posterior do lançamento anterior); a reconciliação da API concorda com o banco; um lançamento por transação aplicada e nenhum para as que não foram; nenhum débito duplicado; nenhum saldo negativo; nenhum deadlock; nenhuma referência revertida duas vezes.
- **Livro de partidas dobradas fechado:** nenhum lançamento sem contrapartida e soma zero por moeda, em cada repetição e no banco inteiro.
- **Oráculo do cliente:** o que o cliente viu contra o que o banco tem (mesmo `transactionId`, status e código de falha em cada resposta), o saldo final de cada carteira igual à soma do que o cliente mandou, nenhuma transação que o cliente não mandou, e os desfechos desconhecidos (503, erro de rede, pedido em voo no fim da janela) resolvidos pela consulta da transação. Um débito duplicado pelo servidor quebraria a soma mesmo com o ledger coerente consigo mesmo. As funções de conferência têm testes de unidade com os casos de falha. No `hot-cold`, o oráculo cobre as carteiras frias e a quente juntas, e cada população tem também as próprias conferências de janela (pedidos na janela e ao menos metade com o sucesso esperado).
- **`mixed`:** cada replay devolveu exatamente o original (mesmo `transactionId`, status e saldo, com `idempotentReplay: true`); toda chave reutilizada com outro valor deu 409 e não aplicou nada; em cada reembolso mandado duas vezes ao mesmo tempo, exatamente um aplicado e um rejeitado como já revertido (na primeira repetição do bloco 6, 191 casos, nenhum diferente disso).
- **Outbox evento a evento:** nenhuma linha sem publicar; cada transação encerrada tem exatamente os eventos dela, nenhum evento repetido, nenhum evento sem transação.
- **`queue`:** toda mensagem única aplicada uma vez (inbox e uma transação cada), nenhuma na DLQ, e `duplicate_deliveries_total` igual ao número de duplicatas mandadas (200 em cada repetição).

## Limitações e o que os números não dizem

- **Uma máquina só.** Gerador, instâncias, PostgreSQL e MiniStack disputam a mesma CPU, num Windows com Docker Desktop no meio: o PostgreSQL e o MiniStack passam pela virtualização e pelo encaminhamento de portas, o que soma ao tempo de ida e volta (0,61 ms). Não foi medido o efeito disso nem a diferença para Linux sem Docker Desktop.
- **A máquina não é dedicada** (ver "Ambiente"): é a de desenvolvimento, e a ocupação mudou entre os blocos (o host marcou de 11,7% a 65,5%). O experimento não separa o peso disso nos números, então os números absolutos valem para esta execução; não são uma capacidade do sistema.
- **O emulador não é o SQS.** O que ele sustenta, e o custo que ele tem por envio, não dizem nada da AWS. As conclusões sobre a fila e o outbox lag valem para o emulador.
- **Janelas curtas.** 8 s por repetição e 3 repetições não mostram efeitos de longo prazo: autovacuum, crescimento de índices, a outbox que nunca apaga linhas publicadas, a fila de eventos que o emulador acumula. O banco terminou a execução com 335896 linhas de outbox, mas isso não é uma execução de horas.
- **Carga simples.** Uma moeda, valores fixos, uma só carteira quente por bloco, e no máximo 64 clientes por execução (o limite do gerador no Windows). Nada de rede entre zonas, disco de produção, réplicas, nem a aplicação dentro de container (as instâncias são processos no host).
- **O laço fechado** não mede sobrecarga aberta (ver acima), e as caudas sob saturação são otimistas. No `hot-cold` isso tem um efeito concreto: a medição tem no máximo 60 pedidos simultâneos na carteira quente, e os regimes em que o previsto é 503 (chegada acima da vazão serial, para a quente; cinco ou mais carteiras quentes numa instância, para as outras) não foram medidos.
- **Percentis por repetição** com poucas amostras (655 a 694 pedidos no bloco 1, 632 a 850 na carteira quente do `hot-cold` e 924 a 927 no bloco 9) são ruidosos, e a variação entre repetições deve ser lida junto da mediana.
- **O resultado depende só da corretude.** O relatório não reprova por vazão baixa, e este texto não afirma que um número é bom ou ruim por uma meta: não há meta. Onde diz que um efeito é pequeno ou grande (as frias ao lado da carteira quente), é por comparação com a linha de base medida na mesma execução.

## O que mudaria o resultado

Sem implementar, o que se espera que mude o resultado:

- **Outbox:** um publisher com lote maior, mais de uma passada em paralelo por instância, ou o envio e a marcação sem dividir a thread principal com os pedidos reduziriam o lag em alta escrita; com o SQS real o limite do emulador some (**inferido**). Uma conexão própria para o publisher, fora do pool das requisições (como já são a do `/metrics` e a do readiness), o deixaria de fora quando várias carteiras quentes ocupam o pool (**inferido**).
- **Carteira quente:** menos trabalho dentro da transação que segura a trava (menos idas ao banco por pedido) é o único caminho para a vazão serial dela, porque a trava por carteira é a garantia de exatidão e não pode ser removida.
- **Várias carteiras quentes:** a admissão limita cada carteira a um quinto do pool, mas não o total que as carteiras com fila seguram juntas; um limite para esse total deixaria conexões para as outras carteiras mesmo com cinco ou mais quentes numa instância (**inferido**; não implementado).
- **Consumidores da fila com mais de um laço** e renovação de visibilidade, para a vazão da entrada pela fila, que ficou abaixo do que o emulador sustenta sozinho (medido sem a aplicação, em outra ocasião: cerca de 1 mil a 1,3 mil mensagens/s recebidas e excluídas).
