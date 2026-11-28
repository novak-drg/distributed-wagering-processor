# Teste de carga

Este documento é a análise escrita à mão do teste de carga: como rodar, em que ambiente a execução de referência foi feita, como cada número é medido, o que os números mostram e o que eles não mostram. O enunciado ([`CHALLENGE.md`](CHALLENGE.md), seção 14) pede o ambiente, a metodologia, a vazão, p50, p95 e p99, a taxa de erro, os conflitos de concorrência e o outbox lag, e diz que não há meta de RPS: a qualidade do experimento e a honestidade da análise pesam mais que o número bruto. É assim que este documento foi escrito.

A execução de referência está guardada, sem edição de conteúdo, em [`load-test/2026-11-28-reference.md`](load-test/2026-11-28-reference.md) (o relatório gerado, com todas as tabelas por repetição) e [`load-test/2026-11-28-reference.json`](load-test/2026-11-28-reference.json) (os mesmos dados, para comparar com outra execução). O Biome apenas reformatou as tabelas e o JSON. Os logs das instâncias (116 MB) não estão no repositório. O relatório fala em `report.json`: é o arquivo que aqui se chama `2026-11-28-reference.json`.

**A execução de referência mede o código atual.** Ela foi feita no commit `137605a`, com a árvore limpa; o que vem depois dele no histórico só muda este texto e os dois arquivos do relatório. Ela substitui a execução anterior (commit `e13f395`, que continua no histórico do git), que não tinha o cenário `hot-cold`. As duas não são comparáveis entre si: entre uma e outra mudou o código (entre outras coisas, um pedido novo lê a chave de idempotência antes de travar a carteira, e um reenvio de operação já decidida é respondido sem esperar a trava) e mudou a máquina (23 containers rodando na anterior, 6 nesta). Por exemplo, `distinct` com 1 instância e 32 clientes foi de 416 para 519 req/s, e a carteira quente com 1 instância de 94 para 116 req/s; o experimento não separa quanto disso é da máquina e quanto é do código, e por isso este texto não diz que o código ficou mais rápido.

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
bun run test:load                    # plano padrão, cerca de 10 minutos
bun run test:load -- --quick         # 1 repetição de 4 s por bloco, cerca de 2 minutos
bun run test:load -- --scenarios distinct,hot --instances 3 --concurrency 64
bun run test:load -- --scenarios hot-cold     # só a carteira quente ao lado das frias, com a linha de base
```

- O comando sobe as próprias instâncias da aplicação (o `src/main.ts` real, como processos no host), cria um banco só para a execução e filas só para a execução, e apaga tudo no fim. O banco `wagering` e as filas `wager-*.fifo` do Compose não recebem nenhuma linha. Uma execução interrompida à força pode deixar um banco `wagering_test_*` e filas `it-*`, que podem ser apagados.
- **Duração.** O plano padrão levou 617 s (cerca de 10 minutos) na referência. O `--quick` completo (os cinco cenários, uma e três instâncias) levou 105 s, numa execução logo depois da de referência, no mesmo código e na mesma máquina; com a máquina mais ocupada leva mais.
- **Onde fica o relatório.** `load-results/<data>-<id>/` (ignorada pelo git): `report.md`, `report.json` e `instances/*.log` (o `stdout` e o `stderr` de cada instância). O caminho do `report.md` é a penúltima linha do console.
- **Código de saída.** 0 se todas as conferências de corretude passaram; 1 se alguma falhou ou se um bloco não rodou; 2 para argumento inválido. A execução nunca falha por ser lenta.
- **Não rode junto** com `test:integration` ou `test:processes`: três instâncias de 20 conexões mais o gerador chegam a cerca de 80 das 100 conexões do PostgreSQL, e as suítes disputariam CPU e a medição.
- **Para comparar duas execuções**, use as mesmas opções (e a mesma `--seed`), compare a mediana e o intervalo de cada bloco (`blocks[].throughput`, `p50`, `p95`, `p99` e `outboxLagP99` no JSON, cada um com `median`, `min` e `max`; nos blocos `hot-cold` com carteira quente, `blocks[].hot` tem os mesmos campos para a quente) e compare antes as tabelas de ambiente: uma diferença de CPU ocupada, de versão ou de tempo de ida e volta ao banco explica mais que uma mudança no código. Execuções de plano diferente (janela de 4 s contra 8 s, por exemplo) não são comparáveis no outbox lag, como mostra a seção "Outbox lag".
- **No CI**, cada pull request roda `bun run test:load -- --quick` e guarda `load-results/` como artefato `load-test-report`. O número do runner é de uma VM compartilhada e de outro sistema (Linux); não é referência e não entra nas tabelas abaixo.

## Ambiente

Da seção 2 do relatório de referência (execução `99414fee`, commit `137605a`, árvore limpa).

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
| Ida e volta ao banco       | 0,70 ms (mediana de `SELECT 1` a partir do gerador)                                         |

O gerador de carga, as instâncias, o PostgreSQL e o MiniStack rodam **na mesma máquina** e disputam a mesma CPU. É a máquina de desenvolvimento, não uma máquina dedicada, e ela não estava parada: havia 6 containers rodando durante a medição, em sua maioria ociosos, nenhuma das suítes pesadas (integração, processos) rodava junto, mas testes avulsos de outros trabalhos podiam estar rodando, o que acrescenta ruído. O host marcou de 14,0% a 67,2% de CPU durante as janelas medidas. No bloco de 1 cliente, o host marcava de 14,0% a 21,8% da máquina (4,5 a 7,0 núcleos lógicos dos 32) enquanto o gerador usava de 2,6% a 2,7% de um núcleo e a instância de 33% a 39% de um núcleo: a maior parte dessa CPU não era da instância nem do gerador. **O relatório não separa** quanto vinha do PostgreSQL e do MiniStack do próprio teste, do Docker Desktop e do resto da máquina.

## Metodologia

A seção 3 do relatório descreve cada número com precisão. O resumo, com o porquê:

- **Ferramenta: um script em Bun**, sem k6. Nada a instalar (o Bun já é exigido pelo projeto), a mesma linguagem e o mesmo suporte de teste do projeto, e a conferência de corretude, que é metade do valor do experimento, roda no mesmo processo que gerou a carga. O gerador foi medido contra um servidor de eco: sustenta cerca de 51 mil req/s, muito acima do que a aplicação alcança, e usou de 1,9% a 26,9% de um núcleo durante as janelas medidas da referência, então não é o gargalo. Alternativa descartada: k6 em container, que não confere o banco sem um binário compilado com extensão.
- **Instâncias, banco e filas da própria execução**, não o Compose. A conferência vale para o banco inteiro (sem dado de outra execução) e a carga não suja o banco do Compose, cujas tabelas do ledger só crescem.
- **Laço fechado.** Cada cliente manda um pedido, espera a resposta e manda o próximo, sem pausa. A concorrência máxima é 64, o limite medido do gerador no Windows: com 96 ou 128 pedidos simultâneos ele esgota as portas efêmeras.
- **Cinco cenários**, cada um com a sua conferência de corretude:
  - `distinct`: carteiras distintas, nunca dois pedidos em voo na mesma carteira, `BET 1.00`. Mede a vazão sem disputa.
  - `hot`: todos os clientes numa só carteira, `BET 0.01`. Mede a disputa pela trava.
  - `hot-cold`: uma carteira quente ao lado de carteiras frias, nas mesmas instâncias e na mesma janela. 4 clientes usam carteiras só suas, como no `distinct`; os outros 60 mandam todos os pedidos a uma só carteira; todo pedido é um `BET 1.00`, e cada cliente vai sempre à mesma instância (o cliente `n` à instância `n` módulo o número de instâncias, como no `distinct` e no `hot`). Mede o que a fila de uma carteira faz com os pedidos das outras, que dividem com ela o pool de conexões da instância. O bloco de 4 clientes, sem a carteira quente, é a linha de base das frias: os mesmos 4 clientes, nas mesmas instâncias, logo antes. As frias e a quente são dois laços fechados que abrem e fecham a janela juntos, e o relatório mostra os números de cada uma separados.
  - `mixed`: 16 carteiras com saldo pequeno; 45% de `BET`, 15% de `WIN`, 10% de `REFUND` (um em cada quatro mandado duas vezes ao mesmo tempo), 20% de replay e 10% de conflito de chave de idempotência. Os desfechos 409 e 422 são esperados, não erros.
  - `queue`: 2000 mensagens pela fila de entrada, com 10% mandadas em duplicata.
- **Plano padrão:** 13 blocos (os 5 cenários com 1 instância e com 3, mais o `distinct` com 1 cliente e a linha de base do `hot-cold` em cada grupo), 3 repetições de 8 s de janela depois de 2 s de aquecimento, cada repetição com carteiras novas. Cada grupo de instâncias tem as próprias filas.
- **Regras da janela.** A **vazão** é a de pedidos concluídos dentro da janela ÷ duração da janela (um pedido do aquecimento que termina na janela conta). A **latência e a taxa de erro** valem para todo pedido iniciado na janela, inclusive os que ainda estavam em voo quando ela fechou: o gerador espera por eles, então uma falha lenta, como um 503 depois de 5 s de espera, entra na cauda e na taxa de erro em vez de sumir.
- **Percentis exatos** sobre todas as amostras de cada repetição (posto mais próximo: a amostra de posto `ceil(q × n)`), sem histograma. As tabelas-resumo mostram a mediana das repetições e, entre parênteses, o mínimo e o máximo; amostras de repetições diferentes nunca são misturadas. Os quantis tirados de histogramas (espera de trava) são só limites superiores por faixa, e o relatório os rotula assim.
- **Taxa de erro:** pedidos com status fora dos esperados do cenário ÷ pedidos da janela. Na carteira quente, o 503 conta como erro. No `hot-cold`, as frias e a quente têm cada uma a sua taxa de erro e os seus 503; as métricas do servidor (`transient_failures_total` por motivo, espera de trava, outbox) são por instância e somam as duas.

### O laço fechado e a _coordinated omission_

Num laço fechado, quando o sistema trava, os clientes travam junto e deixam de mandar pedidos. Um sistema real, com chegadas independentes das respostas, continuaria recebendo pedidos durante a travada, e a fila e a latência deles seriam maiores. O laço fechado não vê isso, o efeito conhecido como _coordinated omission_. As latências sob saturação são, portanto, **otimistas** em relação a um sistema aberto sob sobrecarga. O que elas medem é o tempo de serviço mais a fila dos outros clientes do próprio bloco: com `C` clientes e vazão `X`, a latência típica é cerca de `C ÷ X`. Confere nos dados (conta com a mediana da vazão): 32 ÷ 519 req/s = 62 ms contra p50 de 61,19 ms em `distinct` (1 instância); 32 ÷ 116 req/s = 276 ms contra 276,99 ms na carteira quente; 64 ÷ 1234 req/s = 52 ms contra 49,76 ms em `distinct` (3 instâncias); 60 ÷ 120 req/s = 502 ms contra 502,40 ms na carteira quente do `hot-cold` com 1 instância. O bloco de 1 cliente existe para mostrar a latência sem fila (p50 de 11,56 ms).

O laço fechado pesa mais no `hot-cold`: a fila que a carteira quente forma numa instância tem no máximo os clientes dela, 60, e por isso a medição mostra o efeito de 60 pedidos simultâneos numa carteira, não o de uma chegada sem teto. A seção "A carteira quente ao lado de carteiras frias" faz a conta do que mudaria.

Uma alternativa seria uma taxa de chegada fixa, que mede a latência corrigida, mas exige escolher uma taxa abaixo da capacidade de cada máquina, que não conhecemos de antemão, e acima de 64 pedidos em voo o gerador não a sustenta. Ficou descartada; o que ela mediria está nesta seção como limitação.

## Resultados

Execução de referência, plano padrão, resultado aprovado em 617 s. Mediana das 3 repetições e, entre parênteses, o mínimo e o máximo. Vazão em req/s (operações/s no `mixed`; mensagens/s na `queue`); latências em ms. Nos blocos 5 e 11 (`hot-cold` com a carteira quente), uma linha é das carteiras frias e outra da quente, medidas na mesma janela. Todos os blocos tiveram **taxa de erro 0,00%, zero 503, zero `LOCK_TIMEOUT` e zero deadlocks**, nas duas populações do `hot-cold` também.

| Bloco | Cenário                      | Instâncias | Clientes | Vazão            | p50    | p95     | p99                       |
| ----- | ---------------------------- | ---------- | -------- | ---------------- | ------ | ------- | ------------------------- |
| 1     | distinct                     | 1          | 1        | 85 (77–87)       | 11,56  | 13,65   | 15,85 (15,15–18,86)       |
| 2     | distinct                     | 1          | 32       | 519 (487–524)    | 61,19  | 81,51   | 88,14 (79,50–99,79)       |
| 3     | hot                          | 1          | 32       | 116 (111–116)    | 276,99 | 298,76  | 318,32 (314,95–355,67)    |
| 4     | hot-cold, frias sem a quente | 1          | 4        | 298 (287–304)    | 12,88  | 17,08   | 20,43 (19,99–23,29)       |
| 5     | hot-cold, frias com a quente | 1          | 4        | 12 (11–12)       | 350,00 | 374,02  | 412,75 (403,04–438,45)    |
| 5     | hot-cold, quente             | 1          | 60       | 120 (114–120)    | 502,40 | 547,03  | 578,67 (558,99–646,93)    |
| 6     | mixed                        | 1          | 32       | 594 (566–600)    | 51,19  | 95,27   | 127,59 (124,28–138,80)    |
| 7     | queue                        | 1          | n/d      | 238 (233–256)    | n/d    | n/d     | n/d                       |
| 8     | distinct                     | 3          | 64       | 1234 (1204–1300) | 49,76  | 67,06   | 75,40 (70,98–83,44)       |
| 9     | hot                          | 3          | 64       | 111 (110–113)    | 615,46 | 732,73  | 768,95 (751,44–780,17)    |
| 10    | hot-cold, frias sem a quente | 3          | 4        | 314 (311–320)    | 12,31  | 15,42   | 18,98 (17,62–19,45)       |
| 11    | hot-cold, frias com a quente | 3          | 4        | 105 (95–105)     | 33,08  | 89,63   | 178,61 (145,43–244,64)    |
| 11    | hot-cold, quente             | 3          | 60       | 115 (109–116)    | 57,34  | 1820,38 | 1996,69 (1858,18–2091,24) |
| 12    | mixed                        | 3          | 64       | 1305 (1257–1327) | 35,83  | 143,35  | 255,11 (253,74–260,17)    |
| 13    | queue                        | 3          | n/d      | 451 (394–538)    | n/d    | n/d     | n/d                       |

Na `queue` não há latência de pedido: o tempo até aplicar fica na seção do bloco (com 3 instâncias, a mediana por repetição ficou entre 1,92 s e 2,47 s e é sobretudo tempo em fila, porque a fila é despejada de uma vez). Cada repetição de um bloco HTTP tem de 617 pedidos (bloco 1) a 10403 (bloco 8) na janela, com uma exceção: as frias com a carteira quente numa instância têm só de 88 a 92 pedidos por repetição (4 clientes, cada pedido levando cerca de 350 ms), e o p99 delas é o máximo de cada repetição. No bloco 1 e na carteira quente com 3 instâncias (883 a 902 pedidos) o p99 também vem de poucas amostras e é ruidoso. A **variação entre repetições** é real nos blocos com disputa: o p99 da quente no `hot-cold` com 3 instâncias foi de 1,86 s a 2,09 s em repetições idênticas.

Não há ainda um número do CI (Linux) ao lado destes: quando houver, é de outro ambiente e não substitui a referência.

## Análise

### O que escala e o que não escala

**Carteiras distintas escalam com instâncias, menos que o proporcional.** Com 1 instância e 32 clientes, 519 req/s; com 3 instâncias e 64 clientes, 1234 req/s, cerca de 2,4 vezes (os dois blocos têm números de clientes diferentes; uma instância já está saturada com 32). A instância saturada usou de 103% a 107% de um núcleo (medido); como o JavaScript roda numa thread só e o excedente acima de 100% é de threads auxiliares, a thread principal é o provável limite (**inferido**, não foi medido por thread). Com 3 instâncias, cada uma ficou entre 101% e 121% e o host entre 61% e 67% da máquina. Que o ganho não seja 3 vezes é compatível com a disputa por CPU, PostgreSQL e MiniStack na mesma máquina (**inferido**; o experimento não isolou a causa). Pelos mesmos números, o `mixed` foi de 594 para 1305 operações/s (2,2 vezes) e a fila de 238 para 451 mensagens/s (1,9 vez); na fila a instância usou de 70% a 79% de um núcleo, então o que a limita não ficou isolado.

**A carteira quente não escala com instâncias, e isso é o projeto.** A exclusão mútua de uma carteira é a trava de linha do PostgreSQL (`SELECT ... FOR UPDATE`), não um lock global: o enunciado proíbe o lock global (restrição 6 da seção 5), e com carteiras distintas nada se bloqueia. Com todos os clientes numa carteira, a vazão ficou em 116 req/s com 1 instância e 111 req/s com 3. O tempo que uma transação fica com a trava aparece como o inverso da vazão: no máximo cerca de 8,6 a 9,1 ms por pedido (1 ÷ 116 a 1 ÷ 110). Esse é um limite superior, porque a vazão serial também inclui o repasse da trava de uma transação para a seguinte. Outra evidência de que o limite é a trava e não a CPU: na carteira quente as instâncias usaram de 34% a 38% de um núcleo (1 instância) e de 13% a 19% cada (3 instâncias), contra mais de 100% em `distinct`.

**Espera por trava**, medida na instância pelo histograma `wallet_lock_wait_seconds` (a medição inclui a espera na fila do laço de eventos da própria instância, e por isso `distinct` não é zero). A linha de base é o `distinct` com os mesmos clientes e instâncias, onde por construção não há disputa. Nos blocos `hot-cold` o histograma soma as frias e a quente:

| Bloco                    | Esperas por repetição | Média (ms)    | Acima de 50 ms | Acima de 500 ms | Acima de 2500 ms |
| ------------------------ | --------------------- | ------------- | -------------- | --------------- | ---------------- |
| 1: distinct, 1 cliente   | 617 a 692             | 0,85 a 0,99   | 0%             | 0%              | 0%               |
| 2: distinct, 1×32 (base) | 3898 a 4203           | 2,93 a 3,35   | 0%             | 0%              | 0%               |
| 3: hot, 1×32             | 920 a 957             | 161 a 168     | 98% a 99%      | 0%              | 0%               |
| 5: hot-cold, 1×(4+60)    | 1064 a 1112           | 142 a 149     | 87% a 88%      | 0%              | 0%               |
| 8: distinct, 3×64 (base) | 9576 a 10404          | 3,60 a 3,92   | 0%             | 0%              | 0%               |
| 9: hot, 3×64             | 944 a 963             | 520 a 532     | 92%            | 84% a 85%       | 0%               |
| 11: hot-cold, 3×(4+60)   | 1687 a 1829           | 282 a 311     | 24% a 26%      | 19% a 21%       | 0%               |
| 6: mixed, 1×32           | 3294 a 3497           | 14,84 a 15,83 | 5,3% a 6,7%    | 0%              | 0%               |
| 12: mixed, 3×64          | 7322 a 7749           | 39,23 a 41,66 | 24% a 26%      | 0% a 0,03%      | 0%               |

O que passa da linha de base é disputa pela trava: cerca de 162 ms de média na carteira quente com 1 instância, 520 a 532 ms com 3 instâncias. Com 3 instâncias os 64 clientes dobram a fila na mesma carteira, e nesta execução o p50 e o p99 cresceram quase na mesma proporção (de 277 para 615 ms e o p99 de 318 para 769 ms, 2,2 e 2,4 vezes), com máximo de 854 ms. Na execução anterior, em outras condições, o p99 tinha crescido 4,2 vezes, e no `hot-cold` com 3 instâncias a quente tem uma cauda muito mais longa (ver adiante): **a forma da cauda da carteira quente muda entre blocos e entre execuções**. O PostgreSQL não concede a trava de linha em ordem de chegada, o que alarga a cauda (**inferido** a partir do comportamento conhecido do PostgreSQL; este relatório não mede a ordem de concessão, e por que a forma da cauda muda entre blocos não foi investigado). Nenhuma espera encostou no `lock_timeout` de 5 s: não houve `LOCK_TIMEOUT`.

Ressalva: parte da espera de um pedido na carteira quente é pela **conexão do pool** (20 por instância, com 32 clientes numa instância 12 esperam por uma conexão), e nenhuma métrica separa as duas esperas. A latência do cliente soma as duas; `wallet_lock_wait_seconds` enxerga só a da trava. Na carteira quente com 1 instância, a espera de trava média foi de cerca de 162 ms e o p50 do cliente de 277 ms; a diferença é pool mais serviço, sem decomposição. O `hot-cold` mostra a espera pelo pool por outro caminho: um pedido de uma carteira fria não espera trava nenhuma, então o que ele leva a mais é fila de conexão.

### A carteira quente ao lado de carteiras frias

A seção 8 do enunciado pede que carteiras diferentes sejam processadas em paralelo. A trava garante isso no banco: uma carteira fria nunca espera a trava da quente. Mas cada instância tem **um** pool de 20 conexões, e um pedido que espera a trava da carteira quente segura uma conexão durante a espera. O `hot-cold` mede o que isso faz com as frias. Mediana das repetições (mínimo–máximo):

| Clientes                       | Instâncias | Número | Vazão (req/s) | p50 (ms)               | p95 (ms)                  | p99 (ms)                  | 503 |
| ------------------------------ | ---------- | ------ | ------------- | ---------------------- | ------------------------- | ------------------------- | --- |
| frias, sem a quente (bloco 4)  | 1          | 4      | 298 (287–304) | 12,88 (12,70–13,38)    | 17,08 (16,80–17,90)       | 20,43 (19,99–23,29)       | 0   |
| frias, com a quente (bloco 5)  | 1          | 4      | 12 (11–12)    | 350,00 (344,99–359,00) | 374,02 (373,15–430,68)    | 412,75 (403,04–438,45)    | 0   |
| quente (bloco 5)               | 1          | 60     | 120 (114–120) | 502,40 (500,73–517,94) | 547,03 (533,27–623,31)    | 578,67 (558,99–646,93)    | 0   |
| frias, sem a quente (bloco 10) | 3          | 4      | 314 (311–320) | 12,31 (12,16–12,44)    | 15,42 (15,11–15,72)       | 18,98 (17,62–19,45)       | 0   |
| frias, com a quente (bloco 11) | 3          | 4      | 105 (95–105)  | 33,08 (32,25–33,80)    | 89,63 (83,84–101,72)      | 178,61 (145,43–244,64)    | 0   |
| quente (bloco 11)              | 3          | 60     | 115 (109–116) | 57,34 (54,30–61,06)    | 1820,38 (1612,43–1884,11) | 1996,69 (1858,18–2091,24) | 0   |

Erros por código: nenhum, nas duas populações e nas 3 repetições de cada bloco. Zero 503 vistos pelos clientes e zero `transient_failures_total` de qualquer motivo, inclusive `LOCK_TIMEOUT` e `POOL_EXHAUSTED`. Todas as conferências de corretude passaram nos quatro blocos: saldo igual ao ledger, nenhum saldo negativo, nenhum débito duplicado, o saldo de cada carteira igual à soma do que o cliente mandou.

**Com 1 instância, a carteira quente deixou as frias cerca de 27 vezes mais lentas, sem erro nenhum.** O p50 das frias foi de 12,88 ms para 350,00 ms e o p99 de 20,43 ms para 412,75 ms (20 vezes). Isso é ruim e é o que o desenho produz: a trava é por carteira, mas o pool é por instância. Com 60 pedidos da quente e 4 das frias numa instância de 20 conexões, cerca de 44 esperam uma conexão, e a fila de espera do pool do `pg` atende por ordem de chegada (lido no código da biblioteca), sem saber de que carteira é cada pedido. Uma fria espera atrás de cerca de 43 pedidos, e a fila anda no ritmo em que as conexões se liberam, cerca de 131 por segundo (119,5 da quente e 11,5 das frias): 43 ÷ 131 ≈ 328 ms, mais cerca de 13 ms de serviço, perto dos 350 ms medidos (**inferido**: a espera pelo pool não tem métrica; é a conta com os números medidos). A quente, ao lado, manteve a vazão serial dela (120 req/s, contra 116 do bloco `hot`), e a vazão das frias caiu de 298 para 12 req/s porque, num laço fechado, ela é o número de clientes ÷ a latência (4 ÷ 0,350 s).

**A outbox da mesma instância também é uma fria.** Cada passada do publisher pega uma conexão do mesmo pool. Na mesma instância e na mesma execução, o publisher publicou de 577 a 619 eventos/s com as frias sozinhas (bloco 4, lag p99 de 520 ms) e de 27 a 29 eventos/s com a carteira quente ao lado (bloco 5), quando a escrita era de só 251 a 263 eventos/s: os pendentes subiram de cerca de 400 para cerca de 2300 durante a janela e o lag p99 foi a 8,4 s, sem o limite do emulador (de 2004 a 2100 eventos por repetição). Um lote de 10 a cada cerca de 0,35 s (a espera de uma fria) dá cerca de 29 eventos/s, se cada passada espera uma vez na fila do pool, como uma fria (**inferido**). A mesma conta, para o bloco `hot` com 1 instância (12 pedidos esperando conexão), dá cerca de 104 ms de espera e cerca de 97 eventos/s, contra 84 a 88 medidos: a mesma ordem de grandeza, um pouco acima. A hipótese de que a passada do publisher espera uma conexão atrás dos pedidos que aguardam a trava, que antes não tinha teste, passa a ter uma comparação controlada a favor dela, embora a espera do publisher pelo pool continue sem medição direta.

**Por que não houve 503, e quando haveria.** O regime de pool esgotado, com 503 para as frias, não foi medido: o gerador é de laço fechado, e com no máximo 64 pedidos em voo a fila do pool não chega perto de 5 s de espera. No laço fechado, a fila do pool de uma instância tem no máximo os clientes do bloco menos as 20 conexões, 44 pedidos, e um pedido de uma fria leva cerca de 350 ms, longe dos 5 s de espera que viram `POOL_EXHAUSTED`. Para uma fria esperar 5 s, precisaria haver à frente dela cerca de 5 s × 131 por segundo ≈ 655 pedidos numa instância, 10 vezes o que o gerador sustenta em voo (64). Uma chegada aberta acima da vazão serial da carteira (mais de cerca de 120 pedidos por segundo nela) não tem esse teto: a fila do pool cresce a cada segundo pelo excesso, até os pedidos do fim dela passarem de 5 s e saírem com 503 `POOL_EXHAUSTED`. Com o dobro da vazão serial chegando, a conta dá cerca de 5,5 s até lá (655 ÷ 120). Daí em diante, como o pool não distingue carteira, um pedido de uma carteira fria naquela instância esperaria perto de 5 s, e uma parte deles receberia 503 junto com a quente (**inferido**). O dinheiro continua certo nesse caso: um 503 não grava nada e é reenviável com a mesma chave. O teste de integração do executor de transações (`test/integration/database/transaction-runner-timeouts.test.ts`) prova o `POOL_EXHAUSTED` com o pool cheio; o teste de carga não o reproduz.

**Com 3 instâncias o efeito é menor, mas a cauda das frias ficou 9 vezes maior.** Os 60 clientes da quente se dividem em 20 por instância, exatamente o tamanho do pool: as conexões de cada instância ficam ocupadas por pedidos da quente esperando a trava, e uma fria espera a próxima conexão que se liberar na instância dela, em vez de uma fila de dezenas de pedidos: o p50 foi de 12,31 ms para 33,08 ms (2,7 vezes), o p95 de 15,42 ms para 89,63 ms (6 vezes) e o p99 de 18,98 ms para 178,61 ms (9 vezes), com máximo de 315 ms (medido; a causa é **inferida**). O que decide não é o número de instâncias, é quantos pedidos da carteira quente uma instância segura ao mesmo tempo contra as 20 conexões dela: espalhados por 3 instâncias, até 60 cabem nos pools sem fila; um balanceador que mande uma carteira sempre à mesma instância, ou uma carteira com mais pedidos simultâneos, volta ao caso de 1 instância (**inferido**). A quente desse bloco teve a cauda mais longa da execução: p50 de 57 ms, p99 de 2,00 s e máximo de 2,38 s, perto da metade do `lock_timeout`. No bloco `hot` com 64 clientes nas mesmas 3 instâncias, o p99 foi de 769 ms; por que a cauda é tão diferente entre os dois blocos, que diferem em 4 clientes a menos na quente e 4 frias dividindo as conexões, não foi investigado.

Uma execução `--quick` feita logo depois (1 repetição de 4 s, não guardada no repositório) deu o mesmo quadro: o p50 das frias foi de 12,73 ms para 354,13 ms com 1 instância e de 12,32 ms para 35,25 ms com 3, sem nenhum 503.

**Resumo honesto:** sob uma carteira quente, "carteiras diferentes em paralelo" vale no banco e não vale inteiro na instância. Ninguém perdeu dinheiro e nenhum pedido falhou nesta medição, mas um pedido de outra carteira que levaria 13 ms levou cerca de 350 ms com 1 instância, e a cauda dele cresceu 9 vezes com 3. Acima da vazão serial, com chegadas sem teto, o efeito previsto é 503 para as outras carteiras da mesma instância; esse regime não foi medido.

### Latência

Com 1 cliente (sem fila), o p50 foi de 11,56 ms e o p99 de 15,85 ms, com a instância usando de 33% a 39% de um núcleo: um pedido sozinho passa a maior parte do tempo esperando o banco (**inferido**; a ida e volta é de 0,70 ms e, pela contagem de statements por pedido, feita no código e não repetida sobre a versão final, um pedido faz cerca de uma dezena delas), não executando CPU. Saturada, a instância gasta cerca de 2,0 ms de CPU por pedido (cerca de 105% ÷ 519 req/s, incluindo os workers de fundo e o log em `info`). Nos blocos saturados a latência é essencialmente a fila de clientes (`C ÷ X`, seção anterior) e não o custo do pedido.

### Conflitos de concorrência

Com trava pessimista, o conflito normal é **espera**, não erro; o relatório mostra as três formas:

- **Virou falha:** nenhuma. Zero 503 vistos pelos clientes, zero `transient_failures_total` (de qualquer motivo, inclusive `LOCK_TIMEOUT`, `DEADLOCK` e `POOL_EXHAUSTED`) em todas as repetições dos 13 blocos.
- **Virou espera:** a tabela da espera por trava, acima; e, no `hot-cold`, a espera por conexão que as frias mostram na latência.
- **Deadlock no banco:** zero, por repetição (aproximado, porque o PostgreSQL publica o contador cerca de uma vez por segundo) e exato na conferência final do banco inteiro. A ordem fixa de travas do executor de transações evita ciclos; este resultado é consistente com isso, mas é uma ausência observada em uma execução, não uma prova.

Zero `LOCK_TIMEOUT` não deve ser lido como "nunca acontece": a cauda da carteira quente chegou a 2,38 s de latência no bloco 11, nenhuma espera de trava passou de 2,5 s nesta execução, e um pedido só estoura o limite de 5 s com centenas de transações à frente. Numa execução mais longa, com mais clientes por carteira ou com chegadas sem teto, alguns na cauda seriam possíveis; o contrato da API trata o 503 como reenviável, e o oráculo do teste resolve os desfechos desconhecidos pela consulta da transação.

### Outbox lag

O **lag exato** é `published_at − occurred_at` de cada evento ocorrido na janela, lido no banco depois de o sistema ficar quieto (os dois instantes são gravados pelas instâncias, com o mesmo relógio). O relatório também mostra os gauges `outbox_pending_messages` e `outbox_oldest_pending_age_seconds` a cada segundo e o histograma `outbox_publish_lag_seconds`; o histograma conta mais eventos que o lag exato (os do aquecimento e dos pedidos que terminam depois da janela) e por isso o relatório diz "não comparável" e não mostra os quantis dele.

Lag p99 e tempo de esvaziamento (do fim da janela até não restar evento sem publicar), mediana das repetições (mínimo–máximo):

| Bloco                  | Eventos por repetição | Lag p99 (ms)        | Esvaziamento (ms)   | Pendentes (máximo das leituras de 1 s) |
| ---------------------- | --------------------- | ------------------- | ------------------- | -------------------------------------- |
| 1: distinct, 1 cliente | 1234 a 1384           | 515 (514–517)       | 334 (230–389)       | 76 a 84                                |
| 2: distinct, 1×32      | 7790 a 8382           | 13267 (11563–13575) | 13473 (11672–13742) | 7918 a 8590                            |
| 3: hot, 1×32           | 1782 a 1856           | 6334 (6243–6520)    | 1543 (1528–1544)    | 1438 a 1472                            |
| 4: hot-cold, 1×4       | 4598 a 4870           | 520 (516–528)       | 344 (237–440)       | 250 a 332                              |
| 5: hot-cold, 1×(4+60)  | 2004 a 2100           | 8420 (8398–8508)    | 2374 (2331–2617)    | 2196 a 2382                            |
| 6: mixed, 1×32         | 6085 a 6468           | 7838 (7726–8451)    | 7919 (7851–8593)    | 5516 a 5759                            |
| 7: queue, 1            | 4000                  | 535 (534–535)       | 415 (323–487)       | 256 a 290                              |
| 8: distinct, 3×64      | 19246 a 20824         | 35059 (30472–38575) | 35888 (31136–39488) | 17326 a 18828                          |
| 9: hot, 3×64           | 1766 a 1804           | 497 (496–506)       | 630 (623–658)       | 50 a 106                               |
| 10: hot-cold, 3×4      | 4968 a 5116           | 512 (510–515)       | 362 (260–369)       | 228 a 302                              |
| 11: hot-cold, 3×(4+60) | 3252 a 3540           | 500 (485–522)       | 717 (584–719)       | 160 a 228                              |
| 12: mixed, 3×64        | 13382 a 14085         | 10530 (10071–10745) | 10881 (10436–11033) | 7312 a 7879                            |
| 13: queue, 3           | 4000                  | 535 (530–536)       | 428 (409–537)       | 420 a 712                              |

A leitura, separando o que está medido do que não está:

- **Sem pressão, o lag é de cerca de meio segundo.** Com 1 cliente, nas linhas de base do `hot-cold`, na fila, na carteira quente com 3 instâncias e no `hot-cold` com 3 instâncias, o p99 fica entre 485 ms e 536 ms (medianas de 497 ms a 535 ms) e o evento pendente mais antigo nunca passou de 0,5 s nas leituras de 1 s. Isso é coerente com a pausa ociosa de 500 ms do publisher (**inferido**: o relatório mostra o número, não a causa).
- **Com alta escrita, o publisher não acompanha, e o lag passa a depender do tamanho da janela.** O relatório avisa que os pendentes cresceram do começo ao fim da janela nos blocos 2, 3, 5, 6, 8, 10, 11, 12 e 13. Nos blocos 10, 11 e 13 o crescimento é pequeno (até 712 pendentes no fim da janela, com lag p99 de 500 a 535 ms); nos blocos 2, 3, 5, 6, 8 e 12 o publisher não acompanhou a escrita. Nesse regime, uma janela de 16 s daria um lag maior; por isso os lags de 6 a 39 s **não são uma propriedade do sistema**, e sim o resultado de despejar 8 s de escrita máxima e medir quanto demora até esvaziar. É o pior caso, não o caso típico, e só se aplica a quem escreve sem parar acima do que o publisher publica.
- **Taxas, por conta a partir dos números do relatório** (eventos da janela ÷ 8 s, menos o crescimento dos pendentes): em `distinct` com 1 instância o publisher publicou cerca de 213 a 234 eventos/s durante a janela, e depois dela, com a instância livre das requisições, esvaziou os pendentes a cerca de 618 a 678 eventos/s. Que o publisher fique mais lento enquanto a instância atende pedidos é compatível com os dois dividirem uma thread de JavaScript (**inferido**).
- **Carteira quente com 1 instância (blocos 3 e 5):** os pendentes crescem mesmo com uma produção baixa (cerca de 223 a 263 eventos/s), sem o limite do emulador, e a publicação cai para cerca de 87 eventos/s com 12 pedidos esperando conexão (bloco 3) e para cerca de 29 eventos/s com 44 (bloco 5). A causa provável é a passada do publisher esperar uma conexão do pool atrás dos pedidos que aguardam a trava, como mostra a comparação com a linha de base do bloco 4 na seção anterior (**inferido**, com comparação controlada). Com 3 instâncias (até 20 pedidos da quente por instância, sem fila no pool), isso não aparece: o lag p99 é de 497 ms no bloco 9 e 500 ms no bloco 11.

**O limite do emulador.** O MiniStack reconstrói o cache de deduplicação das mensagens enviadas nos últimos 5 minutos a cada envio a uma fila FIFO. O custo de um envio cresce então com as mensagens enviadas há pouco: medido, um lote de 10 levou 2,6 ms numa fila nova, 28 ms depois de 20 mil mensagens enviadas e 110 ms depois de 40 mil (medição do emulador feita à parte e não guardada no repositório; a leitura do código dele confirma que o cache é reconstruído a cada envio). Isso é um limite do **emulador**, e por isso:

- O teste **recria a fila de eventos entre as repetições** de um grupo, quando toda a outbox já foi publicada, com o mesmo nome, os mesmos atributos e a mesma URL (a recriação levou de 12 ms a 75 ms por repetição na referência). Sem isso, a repetição seguinte começa com o cache da anterior ainda dentro dos 5 minutos: num teste à parte, não guardado no repositório, só com o bloco `distinct` de 3 instâncias, o lag p99 das repetições 2 e 3 subiu de 46–54 s para 200–219 s, e a execução de 165 s para 498 s. Nada consome a fila de eventos durante a carga; os eventos são conferidos evento a evento pela tabela `outbox_messages`.
- **Dentro de uma repetição de alta escrita, o lag ainda inclui o limite do emulador.** As linhas com mais de 5000 eventos na janela dizem "inclui o limite do emulador" no relatório; o limiar é aproximado (as linhas de base do `hot-cold`, com 4598 a 4870 e 4968 a 5116 eventos por repetição, ficam perto dele e têm lag de meio segundo). É a razão de o `distinct` com 3 instâncias ter lag de 30 a 39 s, enquanto o `hot` com 3 instâncias, com poucos eventos, tem 497 ms. Os três publishers das instâncias dividem um único emulador.
- **Com o SQS real** (**inferido**, não medido): o envio a uma fila FIFO não teria esse custo que cresce com as mensagens recentes, então o lag em alta escrita seria menor que o medido aqui. O limite passaria a ser o do próprio publisher (lote de 10, uma passada por vez em cada instância) e as cotas de vazão da fila FIFO, que não foram consultadas nem medidas neste trabalho. Por isso o número de lag em alta escrita deste relatório não deve ser extrapolado para a AWS, para cima nem para baixo.

### O publisher em lote

Cada passada do publisher reivindica até 10 eventos, envia o lote ao SQS e marca todos como publicados. A passada marca o lote num único statement (`UPDATE ... FROM (VALUES ...)`) em vez de um por evento: de 14 statements por passada cheia (contagem feita sobre o código anterior à mudança, **inferida**) para 5 (medido por um log de queries numa passada real). O relatório de referência já roda com essa mudança, então ele não tem um "antes".

O ganho foi medido à parte, em execuções `--quick` (1 repetição, janela de 4 s), duas de cada lado, numa máquina com outras suítes rodando, antes e depois da mudança:

| Bloco, `distinct`    | Esvaziamento antes (ms)      | Esvaziamento depois (ms)  | Lag p99 antes (ms) | Lag p99 depois (ms) |
| -------------------- | ---------------------------- | ------------------------- | ------------------ | ------------------- |
| 1 instância, 32 cl.  | 15519 e 11690 (média 13,6 s) | 9264 e 8044 (média 8,7 s) | 15301 e 11480      | 9125 e 7871         |
| 3 instâncias, 64 cl. | 23131 e 32438                | 26813 e 27698             | 22764 e 31692      | 26345 e 27084       |

Com 1 instância saturada, o esvaziamento caiu cerca de 36% e o lag p99 cerca de 37%. Com 3 instâncias a diferença (2%) está dentro do ruído, porque as duas execuções "antes" diferem 40% entre si; a causa de o ganho não aparecer com 3 instâncias não foi investigada. A vazão HTTP não mudou além do ruído. Entre as duas execuções "antes" de 1 instância o esvaziamento variou 33%: um ganho só é firme com execuções repetidas. Os números deste parágrafo são de execuções `--quick` de 4 s e **não são comparáveis** com os do relatório de referência (janela de 8 s): como o lag depende da janela, a mesma máquina dá 8 a 9 s de esvaziamento numa e 12 a 14 s na outra.

### O que foi conferido

Depois de cada repetição o gerador espera o sistema ficar quieto (outbox publicada, nenhuma transação `PENDING` ou `PENDING_REFERENCE`, fila de entrada vazia) e confere o banco; uma conferência que não teve nenhum caso para olhar falha como "not exercised". A execução de referência passou em **todas**, em todas as repetições, e na conferência final do banco inteiro (1764 carteiras, 145465 transações encerradas, 285076 eventos na outbox, 5496 reversões processadas, 12000 mensagens da inbox):

- **Invariantes:** `saldo == ledger` em cada carteira; cadeia do ledger sem buraco (cada saldo anterior igual ao saldo posterior do lançamento anterior); a reconciliação da API concorda com o banco; um lançamento por transação aplicada e nenhum para as que não foram; nenhum débito duplicado; nenhum saldo negativo; nenhum deadlock; nenhuma referência revertida duas vezes.
- **Livro de partidas dobradas fechado:** nenhum lançamento sem contrapartida e soma zero por moeda, em cada repetição e no banco inteiro.
- **Oráculo do cliente:** o que o cliente viu contra o que o banco tem (mesmo `transactionId`, status e código de falha em cada resposta), o saldo final de cada carteira igual à soma do que o cliente mandou, nenhuma transação que o cliente não mandou, e os desfechos desconhecidos (503, erro de rede, pedido em voo no fim da janela) resolvidos pela consulta da transação. Um débito duplicado pelo servidor quebraria a soma mesmo com o ledger coerente consigo mesmo. As funções de conferência têm testes de unidade com os casos de falha. No `hot-cold`, o oráculo cobre as carteiras frias e a quente juntas, e cada população tem também as próprias conferências de janela (pedidos na janela e ao menos metade com o sucesso esperado).
- **`mixed`:** cada replay devolveu exatamente o original (mesmo `transactionId`, status e saldo, com `idempotentReplay: true`); toda chave reutilizada com outro valor deu 409 e não aplicou nada; em cada reembolso mandado duas vezes ao mesmo tempo, exatamente um aplicado e um rejeitado como já revertido (na primeira repetição do bloco 6, 155 casos, nenhum diferente disso).
- **Outbox evento a evento:** nenhuma linha sem publicar; cada transação encerrada tem exatamente os eventos dela, nenhum evento repetido, nenhum evento sem transação.
- **`queue`:** toda mensagem única aplicada uma vez (inbox e uma transação cada), nenhuma na DLQ, e `duplicate_deliveries_total` igual ao número de duplicatas mandadas (200 em cada repetição).

## Limitações e o que os números não dizem

- **Uma máquina só.** Gerador, instâncias, PostgreSQL e MiniStack disputam a mesma CPU, num Windows com Docker Desktop no meio: o PostgreSQL e o MiniStack passam pela virtualização e pelo encaminhamento de portas, o que soma ao tempo de ida e volta (0,70 ms). Não foi medido o efeito disso nem a diferença para Linux sem Docker Desktop.
- **A máquina não estava parada** (ver "Ambiente"): é a de desenvolvimento, e a ocupação mudou entre os blocos (o host marcou de 14,0% a 67,2%). O experimento não separa o peso disso nos números, então os números absolutos valem para esta execução; não são uma capacidade do sistema.
- **O emulador não é o SQS.** O que ele sustenta, e o custo que ele tem por envio, não dizem nada da AWS. As conclusões sobre a fila e o outbox lag valem para o emulador.
- **Janelas curtas.** 8 s por repetição e 3 repetições não mostram efeitos de longo prazo: autovacuum, crescimento de índices, a outbox que nunca apaga linhas publicadas, a fila de eventos que o emulador acumula. O banco terminou a execução com 285076 linhas de outbox, mas isso não é uma execução de horas.
- **Carga simples.** Uma moeda, valores fixos, e no máximo 64 clientes por execução (o limite do gerador no Windows). Nada de rede entre zonas, disco de produção, réplicas, nem a aplicação dentro de container (as instâncias são processos no host).
- **O laço fechado** não mede sobrecarga aberta (ver acima), e as caudas sob saturação são otimistas. No `hot-cold` isso tem um efeito concreto: a medição tem no máximo 60 pedidos simultâneos na carteira quente, e o regime com chegadas acima da vazão serial dela, em que o previsto é `POOL_EXHAUSTED` para as outras carteiras da instância, não foi medido.
- **Percentis por repetição** com poucas amostras (617 ou mais no bloco 1, 883 a 902 pedidos na carteira quente com 3 instâncias e de 88 a 92 pedidos por repetição nas frias com a carteira quente numa instância, onde o p99 é o máximo) são ruidosos, e a variação entre repetições deve ser lida junto da mediana.
- **O resultado depende só da corretude.** O relatório não reprova por vazão baixa, e este texto não afirma que um número é bom ou ruim por uma meta: não há meta. Onde diz que um efeito é ruim (as frias ao lado da carteira quente), é por comparação com a linha de base medida na mesma execução.

## O que mudaria o resultado

Sem implementar, o que se espera que mude o resultado:

- **Outbox:** um publisher com lote maior, mais de uma passada em paralelo por instância, ou o envio e a marcação sem dividir a thread principal com os pedidos reduziriam o lag em alta escrita; com o SQS real o limite do emulador some (**inferido**). Uma conexão própria para o publisher, fora do pool das requisições (como já é a do `/metrics`), tiraria a outbox da fila atrás da carteira quente (**inferido**).
- **Carteira quente:** menos trabalho dentro da transação que segura a trava (menos idas ao banco por pedido) é o único caminho para a vazão serial dela, porque a trava por carteira é a garantia de exatidão e não pode ser removida.
- **Carteiras frias ao lado da quente:** limitar quantos pedidos de uma mesma carteira uma instância deixa esperar a trava com conexão na mão (os demais esperando fora do pool, ou recusados na hora com 503) deixaria conexões livres para as outras carteiras; um pool maior só adia o ponto em que a fila do pool se forma, e cada conexão a mais conta contra as 100 do PostgreSQL. Nada disso foi implementado: o comportamento medido é o do código atual (**inferido**).
- **Consumidores da fila com mais de um laço** e renovação de visibilidade, para a vazão da entrada pela fila, que ficou abaixo do que o emulador sustenta sozinho (medido sem a aplicação, em outra ocasião: cerca de 1 mil a 1,3 mil mensagens/s recebidas e excluídas).
