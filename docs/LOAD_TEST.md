# Teste de carga

Este documento é a análise escrita à mão do teste de carga: como rodar, em que ambiente a execução de referência foi feita, como cada número é medido, o que os números mostram e o que eles não mostram. O enunciado ([`CHALLENGE.md`](CHALLENGE.md), seção 14) pede o ambiente, a metodologia, a vazão, p50, p95 e p99, a taxa de erro, os conflitos de concorrência e o outbox lag, e diz que não há meta de RPS: a qualidade do experimento e a honestidade da análise pesam mais que o número bruto. É assim que este documento foi escrito.

A execução de referência está guardada, sem edição de conteúdo, em [`load-test/2026-11-27-reference.md`](load-test/2026-11-27-reference.md) (o relatório gerado, com todas as tabelas por repetição) e [`load-test/2026-11-27-reference.json`](load-test/2026-11-27-reference.json) (os mesmos dados, para comparar com outra execução). O Biome apenas reformatou as tabelas e o JSON. Os logs das instâncias (82 MB) não estão no repositório. O relatório fala em `report.json`: é o arquivo que aqui se chama `2026-11-27-reference.json`.

Onde está cada item pedido pelo enunciado:

| Item                           | Onde                                                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------------ |
| Ambiente                       | "Ambiente" abaixo; seção 2 do relatório                                                                |
| Metodologia                    | "Metodologia" abaixo; seção 3 do relatório                                                             |
| Vazão, p50, p95, p99, erro     | "Resultados" abaixo; seção 4 do relatório (resumo) e uma seção por bloco                               |
| Conflitos de concorrência      | "Conflitos de concorrência" abaixo; em cada bloco do relatório, as tabelas "Conflitos de concorrência" |
| Outbox lag                     | "Outbox lag" abaixo; em cada bloco do relatório, a tabela "Outbox"                                     |
| Corretude no fim de cada bloco | "O que foi conferido" abaixo; seção 6 do relatório                                                     |

Neste texto, **Medido** é o que está no relatório de referência ou numa medição citada com as condições dela. **Inferido** é conclusão tirada dos números que o experimento não isolou.

## Como rodar

Pré-requisitos: Bun, Docker, `bun install`, e o PostgreSQL e o MiniStack de pé nas portas padrão do Compose (`bun run infra:up`, que sobe só os dois; `POSTGRES_HOST_PORT` e `SQS_HOST_PORT` mudam as portas).

```bash
bun run infra:up
bun run test:load                    # plano padrão, cerca de 9 minutos
bun run test:load -- --quick         # 1 repetição de 4 s, cerca de 1,5 a 2 minutos
bun run test:load -- --scenarios distinct,hot --instances 3 --concurrency 64
bun run test:load -- --help          # todas as opções
```

- O comando sobe as próprias instâncias da aplicação (o `src/main.ts` real, como processos no host), cria um banco só para a execução e filas só para a execução, e apaga tudo no fim. O banco `wagering` e as filas `wager-*.fifo` do Compose não recebem nenhuma linha. Uma execução interrompida à força pode deixar um banco `wagering_test_*` e filas `it-*`, que podem ser apagados.
- **Duração.** O plano padrão levou 527 s (cerca de 9 minutos) na referência. O `--quick` levou 91 s numa execução do desenvolvimento, daí o "1,5 a 2 minutos".
- **Onde fica o relatório.** `load-results/<data>-<id>/` (ignorada pelo git): `report.md`, `report.json` e `instances/*.log` (o `stdout` e o `stderr` de cada instância). O caminho do `report.md` é a penúltima linha do console.
- **Código de saída.** 0 se todas as conferências de corretude passaram; 1 se alguma falhou ou se um bloco não rodou; 2 para argumento inválido. A execução nunca falha por ser lenta.
- **Não rode junto** com `test:integration` ou `test:processes`: três instâncias de 20 conexões mais o gerador chegam a cerca de 80 das 100 conexões do PostgreSQL, e as suítes disputariam CPU e a medição.
- **Para comparar duas execuções**, use as mesmas opções (e a mesma `--seed`), compare a mediana e o intervalo de cada bloco (`blocks[].throughput`, `p50`, `p95`, `p99` e `outboxLagP99` no JSON, cada um com `median`, `min` e `max`) e compare antes as tabelas de ambiente: uma diferença de CPU ocupada, de versão ou de tempo de ida e volta ao banco explica mais que uma mudança no código. Execuções de plano diferente (janela de 4 s contra 8 s, por exemplo) não são comparáveis no outbox lag, como mostra a seção "Outbox lag".
- **No CI**, cada pull request roda `bun run test:load -- --quick` e guarda `load-results/` como artefato `load-test-report`. O número do runner é de uma VM compartilhada e de outro sistema (Linux); não é referência e não entra nas tabelas abaixo.

## Ambiente

Da seção 2 do relatório de referência (execução `a8300cb8`, commit `e13f395`, árvore limpa).

| Item                       | Valor                                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------- |
| Sistema                    | Windows 11 (10.0.26300), x64                                                                |
| CPU e memória              | AMD Ryzen 9 9950X3D, 16 núcleos e 32 lógicos; 31,1 GiB                                      |
| Bun                        | 1.4.4                                                                                       |
| Docker                     | 29.8.0, Docker Desktop, VM com 32 CPUs e 9,7 GiB                                            |
| PostgreSQL                 | 17.12 (Alpine, em container), `max_connections` 100                                         |
| MiniStack (emulador SQS)   | 1.5.44, em container                                                                        |
| Aplicação                  | processos do Bun no host, não containers; `LOG_LEVEL` `info`                                |
| Pool e tempos da transação | 20 conexões por instância (espera máxima 5 s); `lock_timeout` 5 s, `statement_timeout` 15 s |
| Publisher da outbox        | lote de 10 eventos, pausa ociosa de 500 ms                                                  |
| Consumidor da fila         | 10 mensagens por recebimento, espera longa de 5 s                                           |
| Ida e volta ao banco       | 0,73 ms (mediana de `SELECT 1` a partir do gerador)                                         |

O gerador de carga, as instâncias, o PostgreSQL e o MiniStack rodam **na mesma máquina** e disputam a mesma CPU. A máquina não estava parada: havia 23 containers rodando (outros projetos, em sua maioria ociosos, e um Supabase de outro projeto no ar), e o host marcou de 29,8% a 72,4% de CPU durante as janelas medidas. No bloco de 1 cliente, o host marcava de 33% a 35% da máquina enquanto o gerador usava de 1,7% a 3,7% de um núcleo e a instância de 35% a 45% de um núcleo: a maior parte dessa CPU não era do teste. **O relatório não separa** quanto vinha do PostgreSQL e do MiniStack do próprio teste, do Docker Desktop e do resto da máquina.

## Metodologia

A seção 3 do relatório descreve cada número com precisão. O resumo, com o porquê:

- **Ferramenta: um script em Bun**, sem k6. Nada a instalar (o Bun já é exigido pelo projeto), a mesma linguagem e o mesmo suporte de teste do projeto, e a conferência de corretude, que é metade do valor do experimento, roda no mesmo processo que gerou a carga. O gerador foi medido contra um servidor de eco: sustenta cerca de 51 mil req/s, muito acima do que a aplicação alcança, e usou de 1,7% a 25,6% de um núcleo durante as janelas medidas da referência, então não é o gargalo. Alternativa descartada: k6 em container, que não confere o banco sem um binário compilado com extensão.
- **Instâncias, banco e filas da própria execução**, não o Compose. A conferência vale para o banco inteiro (sem dado de outra execução) e a carga não suja o banco do avaliador, cujas tabelas do ledger só crescem.
- **Laço fechado.** Cada cliente manda um pedido, espera a resposta e manda o próximo, sem pausa. A concorrência máxima é 64, o limite medido do gerador no Windows: com 96 ou 128 pedidos simultâneos ele esgota as portas efêmeras.
- **Quatro cenários**, cada um com a sua conferência de corretude:
  - `distinct`: carteiras distintas, nunca dois pedidos em voo na mesma carteira, `BET 1.00`. Mede a vazão sem disputa.
  - `hot`: todos os clientes numa só carteira, `BET 0.01`. Mede a disputa pela trava.
  - `mixed`: 16 carteiras com saldo pequeno; 45% de `BET`, 15% de `WIN`, 10% de `REFUND` (um em cada quatro mandado duas vezes ao mesmo tempo), 20% de replay e 10% de conflito de chave de idempotência. Os desfechos 409 e 422 são esperados, não erros.
  - `queue`: 2000 mensagens pela fila de entrada, com 10% mandadas em duplicata.
- **Plano padrão:** 9 blocos (os 4 cenários com 1 instância, os 4 com 3, e `distinct` com 1 cliente), 3 repetições de 8 s de janela depois de 2 s de aquecimento, cada repetição com carteiras novas. Cada grupo de instâncias tem as próprias filas.
- **Regras da janela.** A **vazão** é a de pedidos concluídos dentro da janela ÷ duração da janela (um pedido do aquecimento que termina na janela conta). A **latência e a taxa de erro** valem para todo pedido iniciado na janela, inclusive os que ainda estavam em voo quando ela fechou: o gerador espera por eles, então uma falha lenta, como um 503 depois de 5 s de espera, entra na cauda e na taxa de erro em vez de sumir.
- **Percentis exatos** sobre todas as amostras de cada repetição (posto mais próximo: a amostra de posto `ceil(q × n)`), sem histograma. As tabelas-resumo mostram a mediana das repetições e, entre parênteses, o mínimo e o máximo; amostras de repetições diferentes nunca são misturadas. Os quantis tirados de histogramas (espera de trava) são só limites superiores por faixa, e o relatório os rotula assim.
- **Taxa de erro:** pedidos com status fora dos esperados do cenário ÷ pedidos da janela. Na carteira quente, o 503 conta como erro.

### O laço fechado e a _coordinated omission_

Num laço fechado, quando o sistema trava, os clientes travam junto e deixam de mandar pedidos. Um sistema real, com chegadas independentes das respostas, continuaria recebendo pedidos durante a travada, e a fila e a latência deles seriam maiores. O laço fechado não vê isso, o efeito conhecido como _coordinated omission_. As latências sob saturação são, portanto, **otimistas** em relação a um sistema aberto sob sobrecarga. O que elas medem é o tempo de serviço mais a fila dos outros clientes do próprio bloco: com `C` clientes e vazão `X`, a latência típica é cerca de `C ÷ X`. Confere nos dados (conta com a mediana da vazão): 32 ÷ 416 req/s = 77 ms contra p50 de 76,77 ms em `distinct` (1 instância); 32 ÷ 94 req/s = 340 ms contra 332,72 ms na carteira quente; 64 ÷ 1131 req/s = 57 ms contra 55,15 ms em `distinct` (3 instâncias). O bloco de 1 cliente existe para mostrar a latência sem fila (p50 de 14,10 ms).

Uma alternativa seria uma taxa de chegada fixa, que mede a latência corrigida, mas exige escolher uma taxa abaixo da capacidade de cada máquina, que não conhecemos de antemão. Ficou descartada; o que ela mediria está nesta seção como limitação.

## Resultados

Execução de referência, plano padrão, resultado aprovado em 527 s. Mediana das 3 repetições e, entre parênteses, o mínimo e o máximo. Vazão em req/s (operações/s no `mixed`; mensagens/s na `queue`); latências em ms. Todos os blocos tiveram **taxa de erro 0,00%, zero 503, zero `LOCK_TIMEOUT` e zero deadlocks**.

| Bloco | Cenário  | Instâncias | Clientes | Vazão            | p50    | p95     | p99                       |
| ----- | -------- | ---------- | -------- | ---------------- | ------ | ------- | ------------------------- |
| 1     | distinct | 1          | 1        | 69 (69–71)       | 14,10  | 17,25   | 19,49 (19,00–19,78)       |
| 2     | distinct | 1          | 32       | 416 (406–452)    | 76,77  | 93,53   | 108,48 (98,93–125,52)     |
| 3     | hot      | 1          | 32       | 94 (88–97)       | 332,72 | 400,41  | 407,37 (366,58–431,64)    |
| 4     | mixed    | 1          | 32       | 490 (468–535)    | 60,12  | 109,49  | 148,09 (142,59–201,23)    |
| 5     | queue    | 1          | n/d      | 218 (203–220)    | n/d    | n/d     | n/d                       |
| 6     | distinct | 3          | 64       | 1131 (1039–1150) | 55,15  | 74,10   | 87,41 (84,88–91,29)       |
| 7     | hot      | 3          | 64       | 90 (77–93)       | 661,07 | 1306,99 | 1707,88 (1525,41–1976,67) |
| 8     | mixed    | 3          | 64       | 992 (953–1039)   | 49,88  | 165,12  | 242,64 (236,99–304,09)    |
| 9     | queue    | 3          | n/d      | 372 (323–395)    | n/d    | n/d     | n/d                       |

Na `queue` não há latência de pedido: o tempo até aplicar fica na seção do bloco (com 3 instâncias, a mediana por repetição ficou entre 2,36 s e 2,96 s e é sobretudo tempo em fila, porque a fila é despejada de uma vez). Cada repetição de um bloco HTTP tem de 551 pedidos (bloco 1) a 9202 (bloco 6) na janela; no bloco 1 e na carteira quente com 3 instâncias (619 a 743 pedidos) o p99 vem de poucas amostras e é ruidoso. A **variação entre repetições** é real e grande nos blocos com disputa: o p99 da carteira quente com 3 instâncias foi de 1,53 s a 1,98 s em repetições idênticas.

Não há ainda um número do CI (Linux) ao lado destes: quando houver, é de outro ambiente e não substitui a referência.

## Análise

### O que escala e o que não escala

**Carteiras distintas escalam com instâncias, menos que o proporcional.** Com 1 instância e 32 clientes, 416 req/s; com 3 instâncias e 64 clientes, 1131 req/s, cerca de 2,7 vezes (os dois blocos têm números de clientes diferentes; uma instância já está saturada com 32). A instância saturada usou de 104% a 106% de um núcleo (medido); como o JavaScript roda numa thread só e o excedente acima de 100% é de threads auxiliares, a thread principal é o provável limite (**inferido**, não foi medido por thread). Com 3 instâncias, cada uma ficou entre 91% e 115% e o host entre 70% e 72% da máquina. Que o ganho seja 2,7 e não 3 é compatível com a disputa por CPU, PostgreSQL e MiniStack na mesma máquina (**inferido**; o experimento não isolou a causa). Pelos mesmos números, o `mixed` foi de 490 para 992 operações/s (2,0 vezes) e a fila de 218 para 372 mensagens/s (1,7 vez); na fila a instância usou de 62% a 81% de um núcleo, então o que a limita não ficou isolado.

**A carteira quente não escala com instâncias, e isso é o projeto.** A exclusão mútua de uma carteira é a trava de linha do PostgreSQL (`SELECT ... FOR UPDATE`), não um lock global: o enunciado proíbe o lock global (restrição 6 da seção 5), e com carteiras distintas nada se bloqueia. Com todos os clientes numa carteira, a vazão ficou em 94 req/s com 1 instância e 90 req/s com 3. O tempo que uma transação fica com a trava aparece como o inverso da vazão: no máximo cerca de 10 a 13 ms por pedido (1 ÷ 97 a 1 ÷ 77). Esse é um limite superior, porque a vazão serial também inclui o repasse da trava de uma transação para a seguinte. Outra evidência de que o limite é a trava e não a CPU: na carteira quente as instâncias usaram de 36% a 41% de um núcleo (1 instância) e de 13% a 17% cada (3 instâncias), contra mais de 90% em `distinct`.

**Espera por trava**, medida na instância pelo histograma `wallet_lock_wait_seconds` (a medição inclui a espera na fila do laço de eventos da própria instância, e por isso `distinct` não é zero). A linha de base é o `distinct` com os mesmos clientes e instâncias, onde por construção não há disputa:

| Bloco                    | Esperas por repetição | Média (ms)    | Acima de 50 ms | Acima de 500 ms | Acima de 2500 ms                   |
| ------------------------ | --------------------- | ------------- | -------------- | --------------- | ---------------------------------- |
| 1: distinct, 1 cliente   | 551 a 565             | 1,20 a 1,31   | 0%             | 0%              | 0%                                 |
| 2: distinct, 1×32 (base) | 3248 a 3613           | 4,01 a 4,46   | 0%             | 0%              | 0%                                 |
| 3: hot, 1×32             | 728 a 802             | 194 a 214     | cerca de 99%   | 0%              | 0%                                 |
| 6: distinct, 3×64 (base) | 8251 a 9183           | 4,47 a 5,01   | 0%             | 0%              | 0%                                 |
| 7: hot, 3×64             | 679 a 803             | 640 a 767     | 88% a 96%      | 74% a 83%       | 0% na 1ª; 0,25% e 0,15% nas outras |
| 4: mixed, 1×32           | 3842 a 4399           | 15,15 a 17,24 | 5,4% a 7,3%    | 0%              | 0%                                 |
| 8: mixed, 3×64           | 7837 a 8533           | 37,38 a 41,13 | 23% a 26%      | 0%              | 0%                                 |

O que passa da linha de base é disputa pela trava: cerca de 190 a 210 ms de média na carteira quente com 1 instância, 640 a 770 ms com 3 instâncias. Com 3 instâncias os 64 clientes duplicam a fila na mesma carteira, então o p50 dobra (661 ms contra 333 ms), mas a **cauda cresce mais que isso**: o p99 foi de 407 ms para 1708 ms (4,2 vezes) e o máximo de uma repetição chegou a 2,57 s. O PostgreSQL não concede a trava de linha em ordem de chegada, o que alarga a cauda (**inferido** a partir do comportamento conhecido do PostgreSQL e de medições preliminares; este relatório não mede a ordem de concessão). Essa cauda não encostou no `lock_timeout` de 5 s: não houve `LOCK_TIMEOUT`.

Ressalva: parte da espera de um pedido na carteira quente é pela **conexão do pool** (20 por instância, com 32 clientes numa instância 12 esperam por uma conexão), e nenhuma métrica separa as duas esperas. A latência do cliente soma as duas; `wallet_lock_wait_seconds` enxerga só a da trava. Na carteira quente com 1 instância, a espera de trava média foi de cerca de 200 ms e o p50 do cliente de 333 ms; a diferença é pool mais serviço, sem decomposição.

### Latência

Com 1 cliente (sem fila), o p50 foi de 14,10 ms e o p99 de 19,49 ms, com a instância usando de 35% a 45% de um núcleo: um pedido sozinho passa a maior parte do tempo esperando o banco (**inferido**; a ida e volta é de 0,73 ms e, pela contagem feita no código numa versão anterior, um pedido faz cerca de uma dezena delas), não executando CPU. Saturada, a instância gasta cerca de 2,5 ms de CPU por pedido (105% ÷ 416 req/s, incluindo os workers de fundo e o log em `info`). Nos blocos saturados a latência é essencialmente a fila de clientes (`C ÷ X`, seção anterior) e não o custo do pedido.

### Conflitos de concorrência

Com trava pessimista, o conflito normal é **espera**, não erro; o relatório mostra as três formas:

- **Virou falha:** nenhuma. Zero 503 vistos pelos clientes, zero `transient_failures_total` (de qualquer motivo, inclusive `LOCK_TIMEOUT`, `DEADLOCK` e `POOL_EXHAUSTED`) em todas as repetições dos 9 blocos.
- **Virou espera:** a tabela da seção anterior.
- **Deadlock no banco:** zero, por repetição (aproximado, porque o PostgreSQL publica o contador cerca de uma vez por segundo) e exato na conferência final do banco inteiro. A ordem fixa de travas do executor de transações evita ciclos; este resultado é consistente com isso, mas é uma ausência observada em uma execução, não uma prova.

Zero `LOCK_TIMEOUT` não deve ser lido como "nunca acontece": a cauda da carteira quente chegou a 2,6 s de latência, e um pedido só estoura o limite de 5 s com centenas de transações à frente. Numa execução mais longa ou com mais clientes por carteira, alguns na cauda seriam possíveis; o contrato da API trata o 503 como reenviável, e o oráculo do teste resolve os desfechos desconhecidos pela consulta da transação.

### Outbox lag

O **lag exato** é `published_at − occurred_at` de cada evento ocorrido na janela, lido no banco depois de o sistema ficar quieto (os dois instantes são gravados pelas instâncias, com o mesmo relógio). O relatório também mostra os gauges `outbox_pending_messages` e `outbox_oldest_pending_age_seconds` a cada segundo e o histograma `outbox_publish_lag_seconds`; o histograma conta mais eventos que o lag exato (os do aquecimento e dos pedidos que terminam depois da janela) e por isso o relatório diz "não comparável" e não mostra os quantis dele.

Lag p99 e tempo de esvaziamento (do fim da janela até não restar evento sem publicar), mediana das repetições (mínimo–máximo):

| Bloco                  | Eventos por repetição | Lag p99 (ms)        | Esvaziamento (ms)   | Pendentes (máximo das leituras de 1 s) |
| ---------------------- | --------------------- | ------------------- | ------------------- | -------------------------------------- |
| 1: distinct, 1 cliente | 1100 a 1130           | 519 (518–523)       | 340 (330–510)       | 66 a 68 (máx.)                         |
| 2: distinct, 1×32      | 6498 a 7212           | 13376 (11858–13387) | 13579 (12039–13690) | 6616 a 6974                            |
| 3: hot, 1×32           | 1402 a 1550           | 6348 (6253–6376)    | 1528 (1472–1579)    | 1072 a 1236                            |
| 4: mixed, 1×32         | 5088 a 5776           | 8654 (7125–8736)    | 8827 (7227–8873)    | 4440 a 5095                            |
| 5: queue, 1            | 4000                  | 545 (544–561)       | 439 (373–507)       | 270 a 292 (máx.)                       |
| 6: distinct, 3×64      | 16630 a 18390         | 50237 (39860–51806) | 51458 (40662–53068) | 15452 a 17116                          |
| 7: hot, 3×64           | 1238 a 1486           | 499 (484–516)       | 1143 (804–1159)     | 60 a 72 (máx.)                         |
| 8: mixed, 3×64         | 10144 a 11051         | 10875 (7696–10889)  | 11275 (8054–11318)  | 4619 a 5951                            |
| 9: queue, 3            | 4000                  | 539 (518–557)       | 432 (421–449)       | 408 a 602 (máx.)                       |

A leitura, separando o que está medido do que não está:

- **Sem pressão, o lag é de cerca de meio segundo.** Com 1 cliente, na fila e na carteira quente com 3 instâncias, o p99 fica entre 484 ms e 561 ms e o evento pendente mais antigo nunca passou de 0,6 s nas leituras de 1 s. Isso é coerente com a pausa ociosa de 500 ms do publisher (**inferido**: o relatório mostra o número, não a causa).
- **Com alta escrita, o publisher não acompanha, e o lag passa a depender do tamanho da janela.** Nos blocos 2, 3, 4, 6 e 8 os pendentes crescem do começo ao fim da janela (o relatório avisa em cada um). Nesse regime, uma janela de 16 s daria um lag maior; por isso os lags de 6 a 50 s **não são uma propriedade do sistema**, e sim o resultado de despejar 8 s de escrita máxima e medir quanto demora até esvaziar. É o pior caso, não o caso típico, e só se aplica a quem escreve sem parar acima do que o publisher publica.
- **Taxas, por conta a partir dos números do relatório** (eventos da janela ÷ 8 s, menos o crescimento dos pendentes): em `distinct` com 1 instância o publisher publicou cerca de 170 a 195 eventos/s durante a janela, e depois dela, com a instância livre das requisições, esvaziou os pendentes a cerca de 500 a 550 eventos/s. Que o publisher fique mais lento enquanto a instância atende pedidos é compatível com os dois dividirem uma thread de JavaScript (**inferido**).
- **Carteira quente com 1 instância:** os pendentes cresceram mesmo com uma produção baixa (cerca de 175 a 195 eventos/s, e uma publicação de cerca de 70 eventos/s pela mesma conta), e o relatório **não** a marca como limitada pelo emulador, porque tem só de 1400 a 1550 eventos. Hipótese, **não testada**: com 32 clientes e 20 conexões por instância, a passada do publisher espera uma conexão atrás dos pedidos que aguardam a trava. Com 3 instâncias (21 clientes por instância, abaixo do pool) isso não aparece: o p99 é de 499 ms.

**O limite do emulador.** O MiniStack reconstrói o cache de deduplicação das mensagens enviadas nos últimos 5 minutos a cada envio a uma fila FIFO. O custo de um envio cresce então com as mensagens enviadas há pouco: medido, um lote de 10 levou 2,6 ms numa fila nova, 28 ms depois de 20 mil mensagens enviadas e 110 ms depois de 40 mil (medição do emulador feita durante o desenvolvimento; a leitura do código dele confirma que o cache é reconstruído a cada envio). Isso é um limite do **emulador**, e por isso:

- O teste **recria a fila de eventos entre as repetições** de um grupo, quando toda a outbox já foi publicada, com o mesmo nome, os mesmos atributos e a mesma URL (a recriação levou de 15 ms a 70 ms por repetição na referência). Sem isso, a repetição seguinte começa com o cache da anterior ainda dentro dos 5 minutos: num teste feito durante o desenvolvimento, só com o bloco `distinct` de 3 instâncias, o lag p99 das repetições 2 e 3 subiu de 46–54 s para 200–219 s, e a execução de 165 s para 498 s. Nada consome a fila de eventos durante a carga; os eventos são conferidos evento a evento pela tabela `outbox_messages`.
- **Dentro de uma repetição de alta escrita, o lag ainda inclui o limite do emulador.** As linhas com mais de 5000 eventos na janela dizem "inclui o limite do emulador" no relatório; o limiar é aproximado. É a razão de o `distinct` com 3 instâncias ter lag de 40 a 52 s, enquanto o `hot` com 3 instâncias, com poucos eventos, tem 0,5 s. Os três publishers das instâncias dividem um único emulador.
- **Com o SQS real** (**inferido**, não medido): o envio a uma fila FIFO não teria esse custo que cresce com as mensagens recentes, então o lag em alta escrita seria menor que o medido aqui. O limite passaria a ser o do próprio publisher (lote de 10, uma passada por vez em cada instância) e as cotas de vazão da fila FIFO, que não foram consultadas nem medidas neste trabalho. Por isso o número de lag em alta escrita deste relatório não deve ser extrapolado para a AWS, para cima nem para baixo.

### O publisher em lote

Cada passada do publisher reivindica até 10 eventos, envia o lote ao SQS e marca todos como publicados. A passada marca o lote num único statement (`UPDATE ... FROM (VALUES ...)`) em vez de um por evento: de 14 statements por passada cheia (contagem feita sobre o código antigo, **inferida**) para 5 (medido por um log de queries numa passada real). O relatório de referência já roda com essa mudança, então ele não tem um "antes".

O ganho foi medido à parte, em execuções `--quick` (1 repetição, janela de 4 s), duas de cada lado, numa máquina com outras suítes rodando, antes e depois da mudança:

| Bloco, `distinct`    | Esvaziamento antes (ms)      | Esvaziamento depois (ms)  | Lag p99 antes (ms) | Lag p99 depois (ms) |
| -------------------- | ---------------------------- | ------------------------- | ------------------ | ------------------- |
| 1 instância, 32 cl.  | 15519 e 11690 (média 13,6 s) | 9264 e 8044 (média 8,7 s) | 15301 e 11480      | 9125 e 7871         |
| 3 instâncias, 64 cl. | 23131 e 32438                | 26813 e 27698             | 22764 e 31692      | 26345 e 27084       |

Com 1 instância saturada, o esvaziamento caiu cerca de 36% e o lag p99 cerca de 37%. Com 3 instâncias a diferença (2%) está dentro do ruído, porque as duas execuções "antes" diferem 40% entre si; a causa de o ganho não aparecer com 3 instâncias não foi investigada. A vazão HTTP não mudou além do ruído. Entre as duas execuções "antes" de 1 instância o esvaziamento variou 33%: um ganho só é firme com execuções repetidas. Os números deste parágrafo são de execuções `--quick` de 4 s e **não são comparáveis** com os do relatório de referência (janela de 8 s): como o lag depende da janela, a mesma máquina dá 8 a 9 s de esvaziamento numa e 12 a 14 s na outra.

### O que foi conferido

Depois de cada repetição o gerador espera o sistema ficar quieto (outbox publicada, nenhuma transação `PENDING` ou `PENDING_REFERENCE`, fila de entrada vazia) e confere o banco; uma conferência que não teve nenhum caso para olhar falha como "not exercised". A execução de referência passou em **todas**, em todas as repetições, e na conferência final do banco inteiro (1566 carteiras, 99610 transações encerradas, 194734 eventos na outbox, 4359 reversões processadas, 12000 mensagens da inbox):

- **Invariantes:** `saldo == ledger` em cada carteira; cadeia do ledger sem buraco (cada saldo anterior igual ao saldo posterior do lançamento anterior); a reconciliação da API concorda com o banco; um lançamento por transação aplicada e nenhum para as que não foram; nenhum débito duplicado; nenhum saldo negativo; nenhum deadlock; nenhuma referência revertida duas vezes.
- **Livro de partidas dobradas fechado:** nenhum lançamento sem contrapartida e soma zero por moeda, em cada repetição e no banco inteiro.
- **Oráculo do cliente:** o que o cliente viu contra o que o banco tem (mesmo `transactionId`, status e código de falha em cada resposta), o saldo final de cada carteira igual à soma do que o cliente mandou, nenhuma transação que o cliente não mandou, e os desfechos desconhecidos (503, erro de rede, pedido em voo no fim da janela) resolvidos pela consulta da transação. Um débito duplicado pelo servidor quebraria a soma mesmo com o ledger coerente consigo mesmo. As funções de conferência têm testes de unidade com os casos de falha.
- **`mixed`:** cada replay devolveu exatamente o original (mesmo `transactionId`, status e saldo, com `idempotentReplay: true`); toda chave reutilizada com outro valor deu 409 e não aplicou nada; em cada reembolso mandado duas vezes ao mesmo tempo, exatamente um aplicado e um rejeitado como já revertido (na primeira repetição do bloco 4, 124 casos, nenhum diferente disso).
- **Outbox evento a evento:** nenhuma linha sem publicar; cada transação encerrada tem exatamente os eventos dela, nenhum evento repetido, nenhum evento sem transação.
- **`queue`:** toda mensagem única aplicada uma vez (inbox e uma transação cada), nenhuma na DLQ, e `duplicate_deliveries_total` igual ao número de duplicatas mandadas (200 em cada repetição).

## Limitações e o que os números não dizem

- **Uma máquina só.** Gerador, instâncias, PostgreSQL e MiniStack disputam a mesma CPU, num Windows com Docker Desktop no meio: o PostgreSQL e o MiniStack passam pela virtualização e pelo encaminhamento de portas, o que soma ao tempo de ida e volta (0,73 ms). Não foi medido o efeito disso nem a diferença para Linux sem Docker Desktop.
- **A máquina não estava parada** (ver "Ambiente"), e a ocupação mudou entre os blocos (o host marcou de 29,8% a 72,4%). O mesmo bloco `distinct` com 1 instância e 32 clientes, em execuções `--quick` do desenvolvimento (versões próximas do código, janela de 4 s, outros momentos, não guardadas no repositório), deu de 555 a 686 req/s, contra 416 na referência. Essas execuções diferem da referência também no plano e no código, então a diferença (até 1,6 vez) só indica o peso do estado da máquina, sem medi-lo. Os números absolutos valem para esta execução; não são uma capacidade do sistema.
- **O emulador não é o SQS.** O que ele sustenta, e o custo que ele tem por envio, não dizem nada da AWS. As conclusões sobre a fila e o outbox lag valem para o emulador.
- **Diferença para as medições preliminares.** Antes de existir o teste, foi medida a aplicação da época, que ainda não tinha mensageria, métricas nem partidas dobradas. Os números dela são maiores:

  | Bloco          | Medição preliminar       | Referência               |
  | -------------- | ------------------------ | ------------------------ |
  | distinct, 1×1  | 109 req/s, p50 9,01 ms   | 69 req/s, p50 14,10 ms   |
  | distinct, 1×32 | 819 req/s, p50 38,69 ms  | 416 req/s, p50 76,77 ms  |
  | distinct, 3×64 | 1938 req/s, p50 32,30 ms | 1131 req/s, p50 55,15 ms |
  | hot, 1×32      | 130 req/s, p50 233 ms    | 94 req/s, p50 333 ms     |
  | hot, 3×64      | 125 req/s, p50 386 ms    | 90 req/s, p50 661 ms     |

  A medição preliminar não é comparável com a referência: era outra versão do código (sem mensageria, sem métricas, sem partidas dobradas, que acrescentam trabalho a cada transação) e outro momento da máquina (a ida e volta ao banco era de 0,56 ms, contra 0,73 ms agora). A queda é de 1,4 a 2 vezes, e ela **não foi decomposta**: a versão antiga não foi rodada de novo na máquina de hoje, então não se sabe quanto vem do código novo e quanto da máquina. O tempo de trava da carteira quente passou de 7 a 8 ms (preliminar) para 10 a 13 ms por transação; que isso seja trabalho a mais por transação é **inferido**.
- **Janelas curtas.** 8 s por repetição e 3 repetições não mostram efeitos de longo prazo: autovacuum, crescimento de índices, a outbox que nunca apaga linhas publicadas, a fila de eventos que o emulador acumula. O banco terminou a execução com 194734 linhas de outbox, mas isso não é uma execução de horas.
- **Carga simples.** Uma moeda, valores fixos, e no máximo 64 clientes por execução (o limite do gerador no Windows). Nada de rede entre zonas, disco de produção, réplicas, nem a aplicação dentro de container (as instâncias são processos no host).
- **O laço fechado** não mede sobrecarga aberta (ver acima), e as caudas sob saturação são otimistas.
- **Percentis por repetição** com poucas amostras (cerca de 550 no bloco 1 e de 619 a 743 na carteira quente com 3 instâncias) são ruidosos, e a variação entre repetições deve ser lida junto da mediana.
- **O resultado depende só da corretude.** O relatório não reprova por vazão baixa, e este texto não afirma que um número é bom ou ruim: não há meta.

## O que mudaria o resultado

Sem implementar, o que se espera que mude o resultado:

- **Outbox:** um publisher com lote maior, mais de uma passada em paralelo por instância, ou o envio e a marcação sem dividir a thread principal com os pedidos reduziriam o lag em alta escrita; com o SQS real o limite do emulador some (**inferido**).
- **Carteira quente:** menos trabalho dentro da transação que segura a trava (menos idas ao banco por pedido) é o único caminho, porque a trava por carteira é a garantia de exatidão e não pode ser removida.
- **Pool maior por instância**, para a espera por conexão da carteira quente com muitos clientes por instância (a hipótese acima, **não testada**).
- **Consumidores da fila com mais de um laço** e renovação de visibilidade, para a vazão da entrada pela fila, que ficou abaixo do que o emulador sustenta sozinho (medido sem a aplicação, em outra ocasião: cerca de 1 mil a 1,3 mil mensagens/s recebidas e excluídas).
