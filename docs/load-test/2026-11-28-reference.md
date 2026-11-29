# Relatório do teste de carga

- **Execução:** `7fdf7403`
- **Início:** 2026-11-28T23:23:44.412Z
- **Fim:** 2026-11-28T23:34:51.722Z (duração: 667 s)
- **Código:** commit `a614334`, árvore limpa
- **Resultado:** ✓ aprovado

O resultado depende só da corretude (seção 6). Não há meta de vazão: um número baixo não reprova a execução.

## 1. Visão geral

Teste de carga da API de apostas contra instâncias, banco e filas criados só para esta execução e apagados no fim. Cada bloco roda um cenário numa quantidade de instâncias, com repetições; no fim de cada repetição o sistema é conferido contra o banco.

## 2. Ambiente

| Item                               | Valor                                                                                          |
| ---------------------------------- | ---------------------------------------------------------------------------------------------- |
| Sistema                            | win32 10.0.26300 (x64)                                                                         |
| CPU                                | AMD Ryzen 9 9950X3D 16-Core Processor, 32 núcleos lógicos                                      |
| Memória                            | 31,1 GiB                                                                                       |
| Bun                                | 1.4.4 (38afee6c8)                                                                              |
| Docker                             | 29.8.0, Docker Desktop, 32 CPUs, 9,7 GiB                                                       |
| Containers rodando na máquina      | 6                                                                                              |
| PostgreSQL                         | PostgreSQL 17.12 on x86_64-pc-linux-musl; max_connections 100                                  |
| MiniStack                          | 1.5.44                                                                                         |
| Bibliotecas                        | @nestjs/core 12.6.3, @mikro-orm/core 7.2.12, pg 8.23.1, @aws-sdk/client-sqs 3.1178.0           |
| Ida e volta ao banco               | 0,59 ms (mediana de `SELECT 1` a partir do gerador)                                            |
| Pool de conexões por instância     | 20 conexões; espera máxima por conexão 5000 ms                                                 |
| Transação                          | lock_timeout 5000 ms; statement_timeout 15000 ms; idle_in_transaction_session_timeout 30000 ms |
| Publisher da outbox                | lote de 10 eventos; pausa ociosa de 500 ms                                                     |
| Consumidor da fila                 | 10 laços de recebimento, uma mensagem por recebimento; espera longa de 5 s                     |
| Nível de log das instâncias        | info                                                                                           |
| Tentativas de entrega antes da DLQ | 10                                                                                             |

Gerador de carga, instâncias da aplicação, PostgreSQL e MiniStack rodam na mesma máquina e disputam a mesma CPU. As instâncias são processos no host, não containers. O MiniStack emula o SQS: o que ele sustenta não diz nada sobre a AWS. A CPU do host e de cada instância em cada repetição está na seção do bloco.

## 3. Metodologia

**Parâmetros desta execução**

- Cenários: distinct, hot, hot-cold, mixed, queue.
- Grupos de instâncias: 1, 3; cada grupo tem filas próprias, criadas ao subir e apagadas ao descer.
- Clientes por bloco HTTP: o do plano de cada bloco.
- Aquecimento: 2 s, sem medição. Janela medida: 8 s.
- Repetições por bloco: 3, cada uma com carteiras novas.
- Mensagens por repetição da fila: 2000.
- Semente do cenário misto: 1.
- Nível de log das instâncias: info.

**Como cada número é medido**

- **Modelo de carga: laço fechado.** Cada cliente manda um pedido, espera a resposta e manda o próximo, sem pausa. Sob saturação, a latência medida soma o tempo de serviço e a fila dos outros clientes. Um laço fechado não mede o que um sistema aberto, com chegadas independentes das respostas, sofreria acima da capacidade (_coordinated omission_): as latências sob saturação são, por isso, otimistas em relação a esse cenário. O bloco de 1 cliente, quando o plano o inclui, mostra a latência sem fila.
- **Vazão:** pedidos concluídos dentro da janela ÷ duração da janela, qualquer que seja o instante em que começaram (um pedido do aquecimento que termina na janela conta).
- **Latência, taxa de erro e desfechos:** todo pedido iniciado dentro da janela, com o desfecho dos que ainda estavam em voo quando ela fechou (o gerador espera por eles), de modo que uma falha lenta, como um 503 depois de 5 s de espera, entra na taxa de erro e na cauda.
- **`/metrics` das instâncias:** a primeira leitura é na abertura da janela e a segunda depois de o sistema ficar quieto, para contar o que os pedidos da janela causaram, inclusive o que foi publicado depois dela (e também o que pedidos do aquecimento causaram depois da abertura).
- **Percentis:** `performance.now()` do cliente, antes do `fetch` e depois de ler o corpo inteiro da resposta. Os percentis p50, p95 e p99 são exatos sobre todas as amostras de cada repetição, pelo método do posto mais próximo (a amostra de posto `ceil(q × n)`), sem histograma nem amostragem.
- **Entre repetições:** as tabelas-resumo mostram a mediana das repetições e, entre parênteses, o mínimo e o máximo. Amostras de repetições diferentes nunca são misturadas.
- **Transações SQL por segundo:** diferença de `xact_commit` de `pg_stat_database` do banco da execução na janela; o PostgreSQL publica os contadores de um processo ocupado cerca de uma vez por segundo, então o valor é aproximado.
- **Taxa de erro:** pedidos iniciados na janela com status fora dos esperados do cenário ÷ pedidos iniciados na janela. Na carteira quente o 503 (falha transitória, que o provedor deve reenviar) conta na taxa de erro; em todos os blocos ele aparece também separado.
- **Hot-cold:** os primeiros 4 clientes de um bloco usam carteiras só suas, como no `distinct` (nunca dois pedidos em voo na mesma carteira); os demais mandam todos os pedidos a uma só carteira, nas mesmas instâncias e na mesma janela (dois laços fechados que abrem e fecham juntos). Todo pedido é um `BET 1.00` novo. O bloco sem carteira quente, quando o plano o inclui, é a linha de base das frias: os mesmos clientes nas mesmas instâncias, logo antes. As frias e a quente aparecem separadas; no resumo, a linha "frias" de um bloco é a das carteiras frias e a linha "quente" a da carteira quente, e a taxa de erro de cada uma conta só os pedidos dela. As métricas do servidor (falhas transitórias por motivo, espera de trava, outbox) são por instância e somam as duas.
- **Mixed:** a vazão é de operações por segundo (um reembolso disputado são dois pedidos HTTP e conta como uma operação); a tabela do bloco mostra também os pedidos HTTP por segundo. As respostas por status são uma por operação (num par disputado, a que não é 200).
- **Conflitos de concorrência:** com trava pessimista, o conflito normal é espera, não erro. O relatório mostra três formas: conflito que virou falha (`transient_failures_total` por motivo, somado entre as instâncias, e os 503 do cliente); conflito que virou espera (`wallet_lock_wait_seconds`, espera por trava medida na instância (inclui fila do laço de eventos): contagem, média, fração acima de 5 ms, 50 ms, 500 ms e 2,5 s e quantis); e deadlocks no banco (`pg_stat_database.deadlocks`, aproximado por repetição e exato na conferência final). A espera por uma conexão do pool não aparece em nenhuma métrica: a latência do cliente a soma à espera pela trava. Em `distinct` não há disputa por construção: o que aparece lá é o piso do instrumento, que serve de linha de base para a carteira quente.
- **Outbox lag:** exato, pelo banco: `published_at − occurred_at` de cada evento ocorrido na janela, lido depois de o sistema ficar quieto (os dois instantes são gravados pelas instâncias, no mesmo relógio). O esvaziamento é contado do fim da janela (na fila, da última mensagem aplicada) até não restar evento sem publicar; no HTTP inclui o tempo até o último pedido em voo terminar. Os gauges `outbox_pending_messages` e `outbox_oldest_pending_age_seconds` são lidos do `/metrics` de uma instância a cada segundo (são globais: não se somam entre instâncias); o "máximo" é o das leituras, não o de todo instante. Quando os pendentes crescem do começo ao fim da janela, o bloco avisa que o publisher não acompanhou a escrita: nesse regime o lag depende da duração da janela.
- **Fila de eventos e o emulador:** a cada envio para uma fila FIFO, o MiniStack reconstrói o cache de deduplicação dos últimos 5 minutos (uma entrada por mensagem enviada, consumida ou não), então um envio fica mais lento a cada mensagem enviada há pouco à fila: um lote de 10 levou 2,6 ms numa fila nova, 28 ms depois de 20 mil enviadas e 110 ms depois de 40 mil. Por isso a execução recria a fila de eventos do grupo entre as repetições, quando toda a outbox já foi publicada, para que uma repetição não deixe a seguinte mais lenta; nada consome essa fila na execução, e os eventos são conferidos pela tabela `outbox_messages`. O tempo de cada recriação está na tabela da outbox do bloco. Dentro de uma repetição, com escrita alta, o lag da outbox continua limitado em parte pelo emulador: as linhas de lag de uma repetição com mais de 5000 eventos na janela dizem "inclui o limite do emulador".
- **Quantis de histograma são aproximados:** o histograma só guarda contagens por faixa (bucket); o quantil é o menor limite de faixa sob o qual cai a fração pedida, ou seja, um limite superior (`≤`). Vale para a espera de trava, o lag de publicação e o tempo de tratamento por mensagem. O lag de publicação pelo histograma só é mostrado quando conta os mesmos eventos do lag exato.
- **CPU:** do host (`os.cpus()`) e de cada instância (tempo de processador do processo: `Get-Process` no Windows, `/proc/<pid>/stat` no Linux) entre uma leitura no início e outra no fim da janela (na fila, antes do primeiro envio e depois da última mensagem aplicada), em % de um núcleo e % da máquina; a leitura no Windows abre um processo do PowerShell, que leva uma fração de segundo e entra na CPU do host.
- **Fila:** a vazão é mensagens aplicadas ÷ (último processamento na inbox − primeiro envio). O tempo até aplicar é `processed_at` da inbox menos o instante de envio do lote da mensagem; como a fila é despejada de uma vez, é sobretudo tempo em fila e não latência de tratamento. A "fração não aplicada" é a das mensagens sem transação `PROCESSED`. Retentativas de entrega (`queue_message_retries_total`) são informativas: registradas, não conferidas. O envio e a medição têm o teto do MiniStack, não o da aplicação.
- **Corretude:** depois de cada repetição o gerador espera o sistema ficar quieto, enquanto houver progresso (eventos publicados, mensagens consumidas ou transações aplicadas), e só desiste depois de 30 s sem progresso nenhum ou de 15 minutos; então confere o banco (seção 6). Um bloco HTTP também exige que ao menos metade dos pedidos iniciados na janela tenha o sucesso esperado para a operação, e todo bloco exige ao menos uma transação aplicada por repetição. Uma conferência que não teve nenhum caso para olhar falha como "not exercised". Qualquer conferência que falhe reprova a execução, mas a execução continua até o fim.

## 4. Resumo

Mediana das repetições e, entre parênteses, o mínimo e o máximo; um bloco com 1 repetição não tem dispersão e mostra só o valor.

| Bloco | Cenário          | Instâncias | Clientes | Repetições | Vazão (req/s; operações/s no mixed; msg/s na fila) | p50 (ms)               | p95 (ms)                | p99 (ms)                 | Taxa de erro (%; na fila, fração não aplicada) | 503 (total) | LOCK_TIMEOUT (total) | Deadlocks (total, aprox.) | Outbox lag p99 (ms)                               | Esvaziamento da outbox (ms) | Corretude |
| ----- | ---------------- | ---------- | -------- | ---------- | -------------------------------------------------- | ---------------------- | ----------------------- | ------------------------ | ---------------------------------------------- | ----------- | -------------------- | ------------------------- | ------------------------------------------------- | --------------------------- | --------- |
| 1     | distinct         | 1          | 1        | 3          | 87 (79–89)                                         | 11,17 (11,04–12,25)    | 13,39 (13,10–15,82)     | 15,46 (15,36–20,29)      | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 516 (513–518)                                     | 364 (224–523)               | ✓         |
| 2     | distinct         | 1          | 32       | 3          | 603 (600–627)                                      | 52,46 (51,09–53,24)    | 69,31 (66,45–70,89)     | 75,66 (71,74–79,87)      | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 15398 (15274–15728) (inclui o limite do emulador) | 15657 (15543–16032)         | ✓         |
| 3     | hot              | 1          | 32       | 3          | 118 (117–118)                                      | 269,89 (268,99–273,57) | 297,12 (291,27–299,74)  | 305,92 (304,84–326,39)   | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 515 (514–515)                                     | 511 (437–639)               | ✓         |
| 4     | hot-cold         | 1          | 4        | 3          | 302 (287–305)                                      | 12,74 (12,43–13,38)    | 17,25 (16,97–18,19)     | 22,31 (21,30–24,50)      | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 518 (516–520)                                     | 324 (266–328)               | ✓         |
| 5     | hot-cold: frias  | 1          | 4        | 3          | 269 (268–273)                                      | 14,04 (13,87–14,07)    | 19,61 (19,37–19,68)     | 25,71 (24,80–28,10)      | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 1280 (1219–1312) (inclui o limite do emulador)    | 1518 (1483–1551)            | ✓         |
| 5     | hot-cold: quente | 1          | 60       | 3          | 94 (93–95)                                         | 637,61 (630,71–639,23) | 674,78 (661,95–678,38)  | 690,13 (666,26–695,79)   | 0,00 (0,00–0,00)                               | 0           | —                    | —                         | —                                                 | —                           | —         |
| 6     | mixed            | 1          | 32       | 3          | 672 (660–705)                                      | 43,43 (41,79–44,97)    | 91,46 (87,09–95,02)     | 125,91 (115,77–129,52)   | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 9198 (8934–10238) (inclui o limite do emulador)   | 9340 (9057–10347)           | ✓         |
| 7     | queue            | 1          | —        | 3          | 263 (262–282)                                      | sem amostra            | sem amostra             | sem amostra              | 0,00 (0,00–0,00)                               | —           | 0                    | 0                         | 541 (537–572)                                     | 323 (285–323)               | ✓         |
| 8     | distinct         | 3          | 64       | 3          | 1471 (1386–1500)                                   | 42,87 (41,59–45,24)    | 55,90 (54,56–60,14)     | 64,56 (63,64–69,07)      | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 48231 (40703–53456) (inclui o limite do emulador) | 49367 (41740–54520)         | ✓         |
| 9     | hot              | 3          | 64       | 3          | 93 (79–103)                                        | 681,56 (580,60–773,56) | 969,27 (748,66–1077,95) | 1143,71 (778,76–1149,73) | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 512 (510–514)                                     | 1187 (1149–1220)            | ✓         |
| 10    | hot-cold         | 3          | 4        | 3          | 305 (227–309)                                      | 12,44 (11,87–15,49)    | 21,41 (18,11–28,88)     | 28,00 (22,80–45,39)      | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 513 (508–515)                                     | 452 (230–457)               | ✓         |
| 11    | hot-cold: frias  | 3          | 4        | 3          | 316 (299–318)                                      | 12,30 (12,27–13,00)    | 15,40 (15,30–16,52)     | 19,51 (18,97–21,69)      | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 515 (509–515) (inclui o limite do emulador)       | 744 (638–850)               | ✓         |
| 11    | hot-cold: quente | 3          | 60       | 3          | 108 (102–108)                                      | 560,76 (560,36–590,23) | 612,97 (603,89–662,19)  | 631,08 (619,25–682,54)   | 0,00 (0,00–0,00)                               | 0           | —                    | —                         | —                                                 | —                           | —         |
| 12    | mixed            | 3          | 64       | 3          | 1317 (1314–1320)                                   | 33,21 (32,99–33,40)    | 156,17 (150,98–157,26)  | 260,35 (256,62–264,20)   | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 11335 (11136–11390) (inclui o limite do emulador) | 11697 (11463–11705)         | ✓         |
| 13    | queue            | 3          | —        | 3          | 343 (319–400)                                      | sem amostra            | sem amostra             | sem amostra              | 0,00 (0,00–0,00)                               | —           | 0                    | 0                         | 573 (198–596)                                     | 334 (316–345)               | ✓         |

Na fila, a vazão é de mensagens por segundo e não há latência de pedido nem 503: o tempo até aplicar fica na seção do bloco. As latências de blocos saturados incluem a fila dos clientes (laço fechado, seção 3).

No `hot-cold`, um bloco com carteira quente tem duas linhas: "frias" com os clientes das carteiras frias e "quente" com os da carteira quente, cada uma com os próprios pedidos e 503. `LOCK_TIMEOUT`, deadlocks, outbox e corretude são do bloco inteiro e ficam na linha "frias".

## 5. Blocos

### Bloco 1: carteiras distintas (distinct), 1 instância, 1 cliente

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 79            | 12,25    | 15,82    | 20,29    | 29,51       | 629                            | 629                  | 1             | 0,00 %       | 3,1                             | 90                        |
| 2         | 8,0        | 87            | 11,17    | 13,39    | 15,46    | 19,99       | 697                            | 697                  | 1             | 0,00 %       | 2,0                             | 114                       |
| 3         | 8,0        | 89            | 11,04    | 13,10    | 15,36    | 18,07       | 710                            | 710                  | 1             | 0,00 %       | 2,5                             | 102                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 69, último 76, mínimo 69, máximo 84.
- Repetição 2 (8 segundos): primeiro segundo 83, último 86, mínimo 83, máximo 91.
- Repetição 3 (8 segundos): primeiro segundo 89, último 93, mínimo 85, máximo 93.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 629                                               | nenhum           |
| 2         | 200 × 697                                               | nenhum           |
| 3         | 200 × 710                                               | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host         | load-instance-1 |
| --------- | ------------ | --------------- |
| 1         | 531,3 / 16,6 | 38,1 / 1,2      |
| 2         | 451,4 / 14,1 | 38,4 / 1,2      |
| 3         | 457,0 / 14,3 | 33,6 / 1,1      |

#### Conflitos de concorrência

Conflito que virou falha (`transient_failures_total`, da abertura da janela até a quietude depois dela):

| Repetição | 503 vistos pelo cliente | Falhas transitórias por motivo (servidor) | Deadlocks no banco (aprox.) |
| --------- | ----------------------- | ----------------------------------------- | --------------------------- |
| 1         | 0                       | nenhuma                                   | 0                           |
| 2         | 0                       | nenhuma                                   | 0                           |
| 3         | 0                       | nenhuma                                   | 0                           |

Conflito que virou espera: espera por trava medida na instância (inclui fila do laço de eventos) (`wallet_lock_wait_seconds`, da abertura da janela até a quietude depois dela; quantis pelas faixas do histograma, limites superiores):

| Repetição | Esperas de trava | Média (ms) | Acima de 5 ms | Acima de 50 ms | Acima de 500 ms | Acima de 2500 ms | p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | ---------------- | ---------- | ------------- | -------------- | --------------- | ---------------- | ---------------- | ---------------- | ---------------- |
| 1         | 629              | 0,99       | 0,16 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 2,5            |
| 2         | 697              | 0,87       | 0,00 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 2,5            |
| 3         | 710              | 0,85       | 0,14 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 1              | ≤ 2,5            |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 1260              | 263,00   | 492,00   | 518,00   | 525,00      | 224               | — (primeira do grupo)               | —          |
| 2         | 1394              | 274,00   | 490,00   | 513,00   | 524,00      | 364               | 14,5                                | —          |
| 3         | 1420              | 263,00   | 494,00   | 516,00   | 523,00      | 523               | 13,2                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 82                                        | 0,5                                                             |
| 2         | 82                                        | 0,4                                                             |
| 3         | 82                                        | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 1294                  | 1260                 | não comparável                     | não comparável   | não comparável   |
| 2         | 1436                  | 1394                 | não comparável                     | não comparável   | não comparável   |
| 3         | 1498                  | 1420                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 36 pendentes, mais antigo 0,3 s; 1 s → 16 pendentes, mais antigo 0,1 s; 2 s → 82 pendentes, mais antigo 0,5 s; 3 s → 54 pendentes, mais antigo 0,3 s; 4 s → 18 pendentes, mais antigo 0,1 s; 5 s → 74 pendentes, mais antigo 0,5 s; 6 s → 52 pendentes, mais antigo 0,3 s; 7 s → 20 pendentes, mais antigo 0,1 s; 8 s → 78 pendentes, mais antigo 0,5 s.
- Repetição 2 (9 leituras): 0 s → 50 pendentes, mais antigo 0,3 s; 1 s → 64 pendentes, mais antigo 0,4 s; 2 s → 34 pendentes, mais antigo 0,2 s; 3 s → 0 pendentes, mais antigo 0,0 s; 4 s → 72 pendentes, mais antigo 0,4 s; 5 s → 42 pendentes, mais antigo 0,2 s; 6 s → 8 pendentes, mais antigo 0,0 s; 7 s → 82 pendentes, mais antigo 0,4 s; 8 s → 46 pendentes, mais antigo 0,3 s.
- Repetição 3 (9 leituras): 0 s → 76 pendentes, mais antigo 0,4 s; 1 s → 38 pendentes, mais antigo 0,2 s; 2 s → 4 pendentes, mais antigo 0,0 s; 3 s → 76 pendentes, mais antigo 0,4 s; 4 s → 48 pendentes, mais antigo 0,3 s; 5 s → 14 pendentes, mais antigo 0,1 s; 6 s → 82 pendentes, mais antigo 0,5 s; 7 s → 48 pendentes, mais antigo 0,3 s; 8 s → 10 pendentes, mais antigo 0,1 s.

### Bloco 2: carteiras distintas (distinct), 1 instância, 32 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 627           | 51,09    | 66,45    | 71,74    | 78,44       | 5014                           | 5014                 | 32            | 0,00 %       | 9,6                             | 625                       |
| 2         | 8,0        | 600           | 52,46    | 70,89    | 79,87    | 94,45       | 4803                           | 4803                 | 32            | 0,00 %       | 6,2                             | 609                       |
| 3         | 8,0        | 603           | 53,24    | 69,31    | 75,66    | 90,79       | 4825                           | 4825                 | 32            | 0,00 %       | 13,3                            | 618                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 641, último 600, mínimo 592, máximo 657.
- Repetição 2 (8 segundos): primeiro segundo 555, último 594, mínimo 544, máximo 655.
- Repetição 3 (8 segundos): primeiro segundo 591, último 606, mínimo 576, máximo 624.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 5014                                              | nenhum           |
| 2         | 200 × 4803                                              | nenhum           |
| 3         | 200 × 4825                                              | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-1 |
| --------- | ------------- | --------------- |
| 1         | 1022,1 / 31,9 | 110,6 / 3,5     |
| 2         | 1065,6 / 33,3 | 108,8 / 3,4     |
| 3         | 1143,4 / 35,7 | 111,7 / 3,5     |

#### Conflitos de concorrência

Conflito que virou falha (`transient_failures_total`, da abertura da janela até a quietude depois dela):

| Repetição | 503 vistos pelo cliente | Falhas transitórias por motivo (servidor) | Deadlocks no banco (aprox.) |
| --------- | ----------------------- | ----------------------------------------- | --------------------------- |
| 1         | 0                       | nenhuma                                   | 0                           |
| 2         | 0                       | nenhuma                                   | 0                           |
| 3         | 0                       | nenhuma                                   | 0                           |

Conflito que virou espera: espera por trava medida na instância (inclui fila do laço de eventos) (`wallet_lock_wait_seconds`, da abertura da janela até a quietude depois dela; quantis pelas faixas do histograma, limites superiores):

| Repetição | Esperas de trava | Média (ms) | Acima de 5 ms | Acima de 50 ms | Acima de 500 ms | Acima de 2500 ms | p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | ---------------- | ---------- | ------------- | -------------- | --------------- | ---------------- | ---------------- | ---------------- | ---------------- |
| 1         | 5023             | 2,64       | 2,73 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 10             |
| 2         | 4810             | 2,69       | 4,68 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 10             |
| 3         | 4838             | 2,77       | 5,39 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 10             | ≤ 10             |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 10034             | 10237,00 | 14689,00 | 15274,00 | 15434,00    | 15543             | 12,0                                | inclui o limite do emulador |
| 2         | 9620              | 10574,00 | 15136,00 | 15728,00 | 15907,00    | 16032             | 34,4                                | inclui o limite do emulador |
| 3         | 9634              | 10575,00 | 14848,00 | 15398,00 | 15529,00    | 15657             | 38,0                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 2086 para 9816 na repetição 1; pendentes de 2198 para 9756 na repetição 2; pendentes de 2108 para 9636 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 9816                                      | 7,8                                                             |
| 2         | 9756                                      | 8,1                                                             |
| 3         | 9636                                      | 8,0                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 12168                 | 10034                | não comparável                     | não comparável   | não comparável   |
| 2         | 11856                 | 9620                 | não comparável                     | não comparável   | não comparável   |
| 3         | 11820                 | 9634                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 2086 pendentes, mais antigo 1,9 s; 1 s → 3062 pendentes, mais antigo 2,6 s; 2 s → 4018 pendentes, mais antigo 3,4 s; 3 s → 4974 pendentes, mais antigo 4,1 s; 4 s → 5952 pendentes, mais antigo 4,8 s; 5 s → 6950 pendentes, mais antigo 5,6 s; 6 s → 7894 pendentes, mais antigo 6,4 s; 7 s → 8874 pendentes, mais antigo 7,1 s; 8 s → 9816 pendentes, mais antigo 7,8 s.
- Repetição 2 (9 leituras): 0 s → 2198 pendentes, mais antigo 1,8 s; 1 s → 3030 pendentes, mais antigo 2,5 s; 2 s → 3976 pendentes, mais antigo 3,3 s; 3 s → 4970 pendentes, mais antigo 4,1 s; 4 s → 5834 pendentes, mais antigo 5,0 s; 5 s → 6810 pendentes, mais antigo 5,8 s; 6 s → 7854 pendentes, mais antigo 6,6 s; 7 s → 8804 pendentes, mais antigo 7,3 s; 8 s → 9756 pendentes, mais antigo 8,1 s.
- Repetição 3 (9 leituras): 0 s → 2108 pendentes, mais antigo 1,7 s; 1 s → 3018 pendentes, mais antigo 2,5 s; 2 s → 3968 pendentes, mais antigo 3,3 s; 3 s → 4914 pendentes, mais antigo 4,1 s; 4 s → 5842 pendentes, mais antigo 4,8 s; 5 s → 6846 pendentes, mais antigo 5,6 s; 6 s → 7730 pendentes, mais antigo 6,4 s; 7 s → 8678 pendentes, mais antigo 7,2 s; 8 s → 9636 pendentes, mais antigo 8,0 s.

### Bloco 3: carteira quente (hot), 1 instância, 32 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 118           | 269,89   | 291,27   | 304,84   | 329,73      | 945                            | 945                  | 32            | 0,00 %       | 4,9                             | 287                       |
| 2         | 8,0        | 118           | 268,99   | 299,74   | 326,39   | 327,97      | 942                            | 942                  | 32            | 0,00 %       | 3,7                             | 255                       |
| 3         | 8,0        | 117           | 273,57   | 297,12   | 305,92   | 310,76      | 934                            | 934                  | 32            | 0,00 %       | 4,5                             | 271                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 115, último 116, mínimo 115, máximo 122.
- Repetição 2 (8 segundos): primeiro segundo 112, último 118, mínimo 112, máximo 121.
- Repetição 3 (8 segundos): primeiro segundo 112, último 127, mínimo 112, máximo 127.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 945                                               | nenhum           |
| 2         | 200 × 942                                               | nenhum           |
| 3         | 200 × 934                                               | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host         | load-instance-1 |
| --------- | ------------ | --------------- |
| 1         | 596,8 / 18,6 | 45,3 / 1,4      |
| 2         | 514,6 / 16,1 | 46,7 / 1,5      |
| 3         | 538,9 / 16,8 | 40,8 / 1,3      |

#### Conflitos de concorrência

Conflito que virou falha (`transient_failures_total`, da abertura da janela até a quietude depois dela):

| Repetição | 503 vistos pelo cliente | Falhas transitórias por motivo (servidor) | Deadlocks no banco (aprox.) |
| --------- | ----------------------- | ----------------------------------------- | --------------------------- |
| 1         | 0                       | nenhuma                                   | 0                           |
| 2         | 0                       | nenhuma                                   | 0                           |
| 3         | 0                       | nenhuma                                   | 0                           |

Conflito que virou espera: espera por trava medida na instância (inclui fila do laço de eventos) (`wallet_lock_wait_seconds`, da abertura da janela até a quietude depois dela; quantis pelas faixas do histograma, limites superiores):

| Repetição | Esperas de trava | Média (ms) | Acima de 5 ms | Acima de 50 ms | Acima de 500 ms | Acima de 2500 ms | p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | ---------------- | ---------- | ------------- | -------------- | --------------- | ---------------- | ---------------- | ---------------- | ---------------- |
| 1         | 1947             | 128,36     | 100,00 %      | 49,92 %        | 0,00 %          | 0,00 %           | ≤ 50             | ≤ 250            | ≤ 500            |
| 2         | 1941             | 128,75     | 100,00 %      | 50,08 %        | 0,00 %          | 0,00 %           | ≤ 100            | ≤ 500            | ≤ 500            |
| 3         | 1925             | 129,85     | 100,00 %      | 49,92 %        | 0,00 %          | 0,00 %           | ≤ 50             | ≤ 500            | ≤ 500            |

Linha de base, sem disputa por construção (bloco 2, `distinct` com 1 instância e 32 clientes): repetição 1: média 2,64 ms, p99 ≤ 10 ms; repetição 2: média 2,69 ms, p99 ≤ 10 ms; repetição 3: média 2,77 ms, p99 ≤ 10 ms. O que passa disso é disputa pela trava.

Neste bloco todos os clientes disputam uma carteira. Parte da espera de um pedido é pela conexão do pool, que nenhuma métrica separa: a latência do cliente soma as duas esperas, e `wallet_lock_wait_seconds` enxerga só a da trava.

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 1890              | 271,00   | 489,00   | 514,00   | 521,00      | 437               | 32,7                                | —          |
| 2         | 1884              | 263,00   | 489,00   | 515,00   | 537,00      | 639               | 14,0                                | —          |
| 3         | 1868              | 262,00   | 490,00   | 515,00   | 521,00      | 511               | 13,5                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 120                                       | 0,5                                                             |
| 2         | 108                                       | 0,4                                                             |
| 3         | 116                                       | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 2034                  | 1890                 | não comparável                     | não comparável   | não comparável   |
| 2         | 2020                  | 1884                 | não comparável                     | não comparável   | não comparável   |
| 3         | 2008                  | 1868                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 90 pendentes, mais antigo 0,4 s; 1 s → 74 pendentes, mais antigo 0,3 s; 2 s → 6 pendentes, mais antigo 0,0 s; 3 s → 92 pendentes, mais antigo 0,4 s; 4 s → 26 pendentes, mais antigo 0,1 s; 5 s → 112 pendentes, mais antigo 0,5 s; 6 s → 42 pendentes, mais antigo 0,2 s; 7 s → 120 pendentes, mais antigo 0,5 s; 8 s → 48 pendentes, mais antigo 0,2 s.
- Repetição 2 (9 leituras): 0 s → 72 pendentes, mais antigo 0,3 s; 1 s → 18 pendentes, mais antigo 0,1 s; 2 s → 108 pendentes, mais antigo 0,4 s; 3 s → 40 pendentes, mais antigo 0,2 s; 4 s → 76 pendentes, mais antigo 0,3 s; 5 s → 60 pendentes, mais antigo 0,3 s; 6 s → 36 pendentes, mais antigo 0,2 s; 7 s → 74 pendentes, mais antigo 0,3 s; 8 s → 34 pendentes, mais antigo 0,2 s.
- Repetição 3 (9 leituras): 0 s → 76 pendentes, mais antigo 0,4 s; 1 s → 24 pendentes, mais antigo 0,1 s; 2 s → 116 pendentes, mais antigo 0,5 s; 3 s → 54 pendentes, mais antigo 0,2 s; 4 s → 16 pendentes, mais antigo 0,1 s; 5 s → 84 pendentes, mais antigo 0,3 s; 6 s → 12 pendentes, mais antigo 0,1 s; 7 s → 102 pendentes, mais antigo 0,4 s; 8 s → 34 pendentes, mais antigo 0,1 s.

### Bloco 4: carteiras frias ao lado de uma quente (hot-cold), 1 instância, 4 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 287           | 13,38    | 18,19    | 21,30    | 31,61       | 2298                           | 2298                 | 4             | 0,00 %       | 6,2                             | 351                       |
| 2         | 8,0        | 305           | 12,43    | 16,97    | 24,50    | 38,82       | 2438                           | 2438                 | 4             | 0,00 %       | 6,3                             | 367                       |
| 3         | 8,0        | 302           | 12,74    | 17,25    | 22,31    | 35,77       | 2416                           | 2416                 | 4             | 0,00 %       | 3,3                             | 369                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 301, último 260, mínimo 259, máximo 325.
- Repetição 2 (8 segundos): primeiro segundo 303, último 300, mínimo 288, máximo 317.
- Repetição 3 (8 segundos): primeiro segundo 300, último 299, mínimo 273, máximo 335.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 2298                                              | nenhum           |
| 2         | 200 × 2438                                              | nenhum           |
| 3         | 200 × 2416                                              | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host         | load-instance-1 |
| --------- | ------------ | --------------- |
| 1         | 763,2 / 23,9 | 82,2 / 2,6      |
| 2         | 793,0 / 24,8 | 81,0 / 2,5      |
| 3         | 921,2 / 28,8 | 77,3 / 2,4      |

#### Conflitos de concorrência

Conflito que virou falha (`transient_failures_total`, da abertura da janela até a quietude depois dela):

| Repetição | 503 vistos pelo cliente | Falhas transitórias por motivo (servidor) | Deadlocks no banco (aprox.) |
| --------- | ----------------------- | ----------------------------------------- | --------------------------- |
| 1         | 0                       | nenhuma                                   | 0                           |
| 2         | 0                       | nenhuma                                   | 0                           |
| 3         | 0                       | nenhuma                                   | 0                           |

Conflito que virou espera: espera por trava medida na instância (inclui fila do laço de eventos) (`wallet_lock_wait_seconds`, da abertura da janela até a quietude depois dela; quantis pelas faixas do histograma, limites superiores):

| Repetição | Esperas de trava | Média (ms) | Acima de 5 ms | Acima de 50 ms | Acima de 500 ms | Acima de 2500 ms | p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | ---------------- | ---------- | ------------- | -------------- | --------------- | ---------------- | ---------------- | ---------------- | ---------------- |
| 1         | 2298             | 0,93       | 0,22 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 5              |
| 2         | 2438             | 0,94       | 0,21 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 5              |
| 3         | 2416             | 0,96       | 0,33 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 5              |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 4594              | 334,00   | 507,00   | 520,00   | 538,00      | 328               | 13,3                                | —          |
| 2         | 4872              | 310,00   | 503,00   | 518,00   | 531,00      | 266               | 20,1                                | —          |
| 3         | 4834              | 326,00   | 504,00   | 516,00   | 526,00      | 324               | 20,2                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 288                                       | 0,5                                                             |
| 2         | 310                                       | 0,5                                                             |
| 3         | 368                                       | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 4642                  | 4594                 | não comparável                     | não comparável   | não comparável   |
| 2         | 5018                  | 4872                 | não comparável                     | não comparável   | não comparável   |
| 3         | 4944                  | 4834                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 40 pendentes, mais antigo 0,1 s; 1 s → 130 pendentes, mais antigo 0,3 s; 2 s → 288 pendentes, mais antigo 0,5 s; 3 s → 24 pendentes, mais antigo 0,1 s; 4 s → 276 pendentes, mais antigo 0,5 s; 5 s → 126 pendentes, mais antigo 0,2 s; 6 s → 14 pendentes, mais antigo 0,0 s; 7 s → 256 pendentes, mais antigo 0,5 s; 8 s → 174 pendentes, mais antigo 0,3 s.
- Repetição 2 (9 leituras): 0 s → 136 pendentes, mais antigo 0,2 s; 1 s → 54 pendentes, mais antigo 0,1 s; 2 s → 230 pendentes, mais antigo 0,4 s; 3 s → 82 pendentes, mais antigo 0,1 s; 4 s → 224 pendentes, mais antigo 0,4 s; 5 s → 56 pendentes, mais antigo 0,1 s; 6 s → 310 pendentes, mais antigo 0,5 s; 7 s → 196 pendentes, mais antigo 0,3 s; 8 s → 160 pendentes, mais antigo 0,3 s.
- Repetição 3 (9 leituras): 0 s → 104 pendentes, mais antigo 0,2 s; 1 s → 66 pendentes, mais antigo 0,1 s; 2 s → 230 pendentes, mais antigo 0,4 s; 3 s → 40 pendentes, mais antigo 0,1 s; 4 s → 210 pendentes, mais antigo 0,4 s; 5 s → 84 pendentes, mais antigo 0,2 s; 6 s → 368 pendentes, mais antigo 0,5 s; 7 s → 228 pendentes, mais antigo 0,4 s; 8 s → 182 pendentes, mais antigo 0,3 s.

### Bloco 5: carteiras frias ao lado de uma quente (hot-cold), 1 instância, 64 clientes

#### Repetições (clientes das carteiras frias)

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 268           | 14,07    | 19,61    | 24,80    | 37,33       | 2146                           | 2146                 | 4             | 0,00 %       | 5,3                             | 503                       |
| 2         | 8,0        | 269           | 14,04    | 19,68    | 28,10    | 42,47       | 2150                           | 2150                 | 4             | 0,00 %       | 6,8                             | 497                       |
| 3         | 8,0        | 273           | 13,87    | 19,37    | 25,71    | 36,38       | 2184                           | 2184                 | 4             | 0,00 %       | 9,4                             | 519                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 260, último 266, mínimo 260, máximo 278.
- Repetição 2 (8 segundos): primeiro segundo 259, último 264, mínimo 256, máximo 286.
- Repetição 3 (8 segundos): primeiro segundo 261, último 269, mínimo 260, máximo 305.

#### Erros por status e código (clientes das carteiras frias)

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 2146                                              | nenhum           |
| 2         | 200 × 2150                                              | nenhum           |
| 3         | 200 × 2184                                              | nenhum           |

#### Carteiras frias com e sem a carteira quente

Mediana das repetições e, entre parênteses, o mínimo e o máximo. A linha de base são os mesmos clientes das frias, nas mesmas instâncias, sem a carteira quente. Num laço fechado a vazão das frias é o número de clientes delas ÷ a latência: ela cai porque cada pedido demora mais.

| Clientes                                     | Bloco | Número de clientes | Vazão (req/s) | p50 (ms)               | p95 (ms)               | p99 (ms)               | Taxa de erro (%) | 503 (total) |
| -------------------------------------------- | ----- | ------------------ | ------------- | ---------------------- | ---------------------- | ---------------------- | ---------------- | ----------- |
| frias, sem a carteira quente (linha de base) | 4     | 4                  | 302 (287–305) | 12,74 (12,43–13,38)    | 17,25 (16,97–18,19)    | 22,31 (21,30–24,50)    | 0,00 (0,00–0,00) | 0           |
| frias, com a carteira quente                 | 5     | 4                  | 269 (268–273) | 14,04 (13,87–14,07)    | 19,61 (19,37–19,68)    | 25,71 (24,80–28,10)    | 0,00 (0,00–0,00) | 0           |
| carteira quente                              | 5     | 60                 | 94 (93–95)    | 637,61 (630,71–639,23) | 674,78 (661,95–678,38) | 690,13 (666,26–695,79) | 0,00 (0,00–0,00) | 0           |

#### Clientes da carteira quente (60)

| Repetição | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | Respostas por status HTTP | Erros por código |
| --------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------- | ---------------- |
| 1         | 94            | 637,61   | 661,95   | 666,26   | 667,73      | 749                            | 749                  | 60            | 0,00 %       | 200 × 749                 | nenhum           |
| 2         | 93            | 639,23   | 678,38   | 690,13   | 699,61      | 746                            | 746                  | 60            | 0,00 %       | 200 × 746                 | nenhum           |
| 3         | 95            | 630,71   | 674,78   | 695,79   | 699,02      | 763                            | 763                  | 60            | 0,00 %       | 200 × 763                 | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host         | load-instance-1 |
| --------- | ------------ | --------------- |
| 1         | 966,7 / 30,2 | 96,0 / 3,0      |
| 2         | 904,7 / 28,3 | 97,5 / 3,0      |
| 3         | 823,9 / 25,7 | 92,9 / 2,9      |

#### Conflitos de concorrência

Conflito que virou falha (`transient_failures_total`, da abertura da janela até a quietude depois dela):

| Repetição | 503 vistos pelo cliente | Falhas transitórias por motivo (servidor) | Deadlocks no banco (aprox.) |
| --------- | ----------------------- | ----------------------------------------- | --------------------------- |
| 1         | 0                       | nenhuma                                   | 0                           |
| 2         | 0                       | nenhuma                                   | 0                           |
| 3         | 0                       | nenhuma                                   | 0                           |

Conflito que virou espera: espera por trava medida na instância (inclui fila do laço de eventos) (`wallet_lock_wait_seconds`, da abertura da janela até a quietude depois dela; quantis pelas faixas do histograma, limites superiores):

| Repetição | Esperas de trava | Média (ms) | Acima de 5 ms | Acima de 50 ms | Acima de 500 ms | Acima de 2500 ms | p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | ---------------- | ---------- | ------------- | -------------- | --------------- | ---------------- | ---------------- | ---------------- | ---------------- |
| 1         | 3755             | 133,22     | 43,33 %       | 21,52 %        | 21,38 %         | 0,00 %           | ≤ 2,5            | ≤ 1000           | ≤ 1000           |
| 2         | 3752             | 133,75     | 43,20 %       | 21,51 %        | 21,32 %         | 0,00 %           | ≤ 2,5            | ≤ 1000           | ≤ 1000           |
| 3         | 3821             | 131,01     | 43,13 %       | 21,41 %        | 21,33 %         | 0,00 %           | ≤ 2,5            | ≤ 1000           | ≤ 1000           |

Neste bloco as falhas transitórias por motivo e a espera de trava somam as carteiras frias e a quente: as métricas são por instância, não por carteira. Uma carteira fria nunca tem dois pedidos em voo, então um 503 de uma fria não vem de espera pela trava dela: vem do pool (`POOL_EXHAUSTED`) ou do banco. A espera por uma conexão do pool não aparece em nenhuma métrica: está só na latência do cliente.

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 5796              | 553,00   | 1176,00  | 1219,00  | 1257,00     | 1483              | 20,9                                | inclui o limite do emulador |
| 2         | 5786              | 554,00   | 1284,00  | 1312,00  | 1321,00     | 1518              | 23,3                                | inclui o limite do emulador |
| 3         | 5894              | 577,00   | 1225,00  | 1280,00  | 1303,00     | 1551              | 24,0                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 258 para 758 na repetição 1; pendentes de 208 para 790 na repetição 2; pendentes de 232 para 792 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 758                                       | 1,1                                                             |
| 2         | 790                                       | 1,1                                                             |
| 3         | 792                                       | 1,1                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 6162                  | 5796                 | não comparável                     | não comparável   | não comparável   |
| 2         | 6112                  | 5786                 | não comparável                     | não comparável   | não comparável   |
| 3         | 6240                  | 5894                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 258 pendentes, mais antigo 0,4 s; 1 s → 82 pendentes, mais antigo 0,1 s; 2 s → 400 pendentes, mais antigo 0,5 s; 3 s → 360 pendentes, mais antigo 0,5 s; 4 s → 380 pendentes, mais antigo 0,5 s; 5 s → 424 pendentes, mais antigo 0,6 s; 6 s → 472 pendentes, mais antigo 0,7 s; 7 s → 606 pendentes, mais antigo 0,8 s; 8 s → 758 pendentes, mais antigo 1,1 s.
- Repetição 2 (9 leituras): 0 s → 208 pendentes, mais antigo 0,3 s; 1 s → 40 pendentes, mais antigo 0,1 s; 2 s → 404 pendentes, mais antigo 0,5 s; 3 s → 360 pendentes, mais antigo 0,5 s; 4 s → 374 pendentes, mais antigo 0,5 s; 5 s → 404 pendentes, mais antigo 0,6 s; 6 s → 482 pendentes, mais antigo 0,7 s; 7 s → 628 pendentes, mais antigo 0,9 s; 8 s → 790 pendentes, mais antigo 1,1 s.
- Repetição 3 (9 leituras): 0 s → 232 pendentes, mais antigo 0,3 s; 1 s → 56 pendentes, mais antigo 0,1 s; 2 s → 430 pendentes, mais antigo 0,5 s; 3 s → 380 pendentes, mais antigo 0,5 s; 4 s → 390 pendentes, mais antigo 0,6 s; 5 s → 436 pendentes, mais antigo 0,6 s; 6 s → 490 pendentes, mais antigo 0,7 s; 7 s → 638 pendentes, mais antigo 0,9 s; 8 s → 792 pendentes, mais antigo 1,1 s.

### Bloco 6: mistura com replays, conflitos e reversão (mixed), 1 instância, 32 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (operações/s; um par disputado conta como uma operação) | Pedidos HTTP/s | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------------------------------------------------------- | -------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 672                                                           | 690            | 43,43    | 91,46    | 129,52   | 216,68      | 5378                           | 5378                 | 32            | 0,00 %       | 12,9                            | 786                       |
| 2         | 8,0        | 705                                                           | 723            | 41,79    | 87,09    | 115,77   | 163,89      | 5640                           | 5640                 | 32            | 0,00 %       | 9,2                             | 834                       |
| 3         | 8,0        | 660                                                           | 677            | 44,97    | 95,02    | 125,91   | 235,69      | 5280                           | 5280                 | 32            | 0,00 %       | 11,7                            | 779                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 714, último 668, mínimo 602, máximo 714.
- Repetição 2 (8 segundos): primeiro segundo 784, último 685, mínimo 653, máximo 784.
- Repetição 3 (8 segundos): primeiro segundo 704, último 621, mínimo 621, máximo 704.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código                                                                           |
| --------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 1         | 200 × 4185; 409 × 521; 422 × 672                        | IDEMPOTENCY_KEY_CONFLICT × 521; INSUFFICIENT_FUNDS × 501; REFERENCE_ALREADY_REVERSED × 171 |
| 2         | 200 × 4323; 409 × 561; 422 × 756                        | IDEMPOTENCY_KEY_CONFLICT × 561; INSUFFICIENT_FUNDS × 576; REFERENCE_ALREADY_REVERSED × 180 |
| 3         | 200 × 4094; 409 × 518; 422 × 668                        | IDEMPOTENCY_KEY_CONFLICT × 518; INSUFFICIENT_FUNDS × 501; REFERENCE_ALREADY_REVERSED × 167 |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-1 |
| --------- | ------------- | --------------- |
| 1         | 1046,8 / 32,7 | 106,5 / 3,3     |
| 2         | 1032,0 / 32,3 | 105,6 / 3,3     |
| 3         | 1016,1 / 31,8 | 105,0 / 3,3     |

#### Conflitos de concorrência

Conflito que virou falha (`transient_failures_total`, da abertura da janela até a quietude depois dela):

| Repetição | 503 vistos pelo cliente | Falhas transitórias por motivo (servidor) | Deadlocks no banco (aprox.) |
| --------- | ----------------------- | ----------------------------------------- | --------------------------- |
| 1         | 0                       | nenhuma                                   | 0                           |
| 2         | 0                       | nenhuma                                   | 0                           |
| 3         | 0                       | nenhuma                                   | 0                           |

Conflito que virou espera: espera por trava medida na instância (inclui fila do laço de eventos) (`wallet_lock_wait_seconds`, da abertura da janela até a quietude depois dela; quantis pelas faixas do histograma, limites superiores):

| Repetição | Esperas de trava | Média (ms) | Acima de 5 ms | Acima de 50 ms | Acima de 500 ms | Acima de 2500 ms | p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | ---------------- | ---------- | ------------- | -------------- | --------------- | ---------------- | ---------------- | ---------------- | ---------------- |
| 1         | 4143             | 11,87      | 52,45 %       | 1,35 %         | 0,00 %          | 0,00 %           | ≤ 10             | ≤ 50             | ≤ 100            |
| 2         | 4355             | 11,18      | 52,03 %       | 0,71 %         | 0,00 %          | 0,00 %           | ≤ 10             | ≤ 50             | ≤ 50             |
| 3         | 4068             | 12,06      | 52,68 %       | 1,52 %         | 0,00 %          | 0,00 %           | ≤ 10             | ≤ 50             | ≤ 100            |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 7306              | 7522,00  | 8968,00  | 9198,00  | 9272,00     | 9340              | 25,3                                | inclui o limite do emulador |
| 2         | 7586              | 7921,00  | 9982,00  | 10238,00 | 10291,00    | 10347             | 26,6                                | inclui o limite do emulador |
| 3         | 7137              | 7395,00  | 8780,00  | 8934,00  | 8985,00     | 9057              | 28,5                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 1381 para 6422 na repetição 1; pendentes de 1519 para 6780 na repetição 2; pendentes de 1390 para 6316 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 6422                                      | 7,1                                                             |
| 2         | 6780                                      | 7,3                                                             |
| 3         | 6316                                      | 7,2                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 8730                  | 7306                 | não comparável                     | não comparável   | não comparável   |
| 2         | 9147                  | 7586                 | não comparável                     | não comparável   | não comparável   |
| 3         | 8567                  | 7137                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 1381 pendentes, mais antigo 1,4 s; 1 s → 2064 pendentes, mais antigo 2,1 s; 2 s → 2720 pendentes, mais antigo 2,8 s; 3 s → 3359 pendentes, mais antigo 3,5 s; 4 s → 3951 pendentes, mais antigo 4,2 s; 5 s → 4556 pendentes, mais antigo 5,0 s; 6 s → 5170 pendentes, mais antigo 5,7 s; 7 s → 5742 pendentes, mais antigo 6,4 s; 8 s → 6422 pendentes, mais antigo 7,1 s.
- Repetição 2 (9 leituras): 0 s → 1519 pendentes, mais antigo 1,4 s; 1 s → 2297 pendentes, mais antigo 2,1 s; 2 s → 2926 pendentes, mais antigo 2,9 s; 3 s → 3556 pendentes, mais antigo 3,6 s; 4 s → 4145 pendentes, mais antigo 4,3 s; 5 s → 4817 pendentes, mais antigo 5,1 s; 6 s → 5471 pendentes, mais antigo 5,8 s; 7 s → 6131 pendentes, mais antigo 6,5 s; 8 s → 6780 pendentes, mais antigo 7,3 s.
- Repetição 3 (9 leituras): 0 s → 1390 pendentes, mais antigo 1,5 s; 1 s → 2080 pendentes, mais antigo 2,2 s; 2 s → 2690 pendentes, mais antigo 2,9 s; 3 s → 3305 pendentes, mais antigo 3,6 s; 4 s → 3859 pendentes, mais antigo 4,3 s; 5 s → 4435 pendentes, mais antigo 5,0 s; 6 s → 5071 pendentes, mais antigo 5,7 s; 7 s → 5703 pendentes, mais antigo 6,4 s; 8 s → 6316 pendentes, mais antigo 7,2 s.

### Bloco 7: entrada pela fila (queue), 1 instância

#### Repetições

| Repetição | Duração (s) | Vazão (msg/s) | Fração não aplicada | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ----------- | ------------- | ------------------- | ------------------------------- | ------------------------- |
| 1         | 7,1         | 282           | 0,00 %              | 6,4                             | 348                       |
| 2         | 7,6         | 263           | 0,00 %              | 5,3                             | 328                       |
| 3         | 7,6         | 262           | 0,00 %              | 4,3                             | 314                       |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host         | load-instance-1 |
| --------- | ------------ | --------------- |
| 1         | 953,6 / 29,8 | 108,1 / 3,4     |
| 2         | 895,5 / 28,0 | 91,6 / 2,9      |
| 3         | 840,0 / 26,3 | 88,5 / 2,8      |

#### Conflitos de concorrência

Conflito que virou falha (`transient_failures_total`, da abertura da janela até a quietude depois dela):

| Repetição | 503 vistos pelo cliente | Falhas transitórias por motivo (servidor) | Deadlocks no banco (aprox.) |
| --------- | ----------------------- | ----------------------------------------- | --------------------------- |
| 1         | —                       | nenhuma                                   | 0                           |
| 2         | —                       | nenhuma                                   | 0                           |
| 3         | —                       | nenhuma                                   | 0                           |

Conflito que virou espera: espera por trava medida na instância (inclui fila do laço de eventos) (`wallet_lock_wait_seconds`, da abertura da janela até a quietude depois dela; quantis pelas faixas do histograma, limites superiores):

| Repetição | Esperas de trava | Média (ms) | Acima de 5 ms | Acima de 50 ms | Acima de 500 ms | Acima de 2500 ms | p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | ---------------- | ---------- | ------------- | -------------- | --------------- | ---------------- | ---------------- | ---------------- | ---------------- |
| 1         | 2000             | 1,57       | 2,15 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 10             |
| 2         | 2000             | 1,49       | 1,85 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 10             |
| 3         | 2000             | 1,44       | 1,60 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 2,5            | ≤ 10             |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai da última mensagem aplicada até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 4000              | 401,00   | 529,00   | 541,00   | 548,00      | 323               | 26,4                                | —          |
| 2         | 4000              | 364,00   | 522,00   | 537,00   | 574,00      | 323               | 17,1                                | —          |
| 3         | 4000              | 330,00   | 500,00   | 572,00   | 619,00      | 285               | 15,9                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 330                                       | 0,5                                                             |
| 2         | 296                                       | 0,5                                                             |
| 3         | 316                                       | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |
| 2         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |
| 3         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo, do primeiro envio até a quietude):

- Repetição 1 (8 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 108 pendentes, mais antigo 0,2 s; 2 s → 38 pendentes, mais antigo 0,1 s; 3 s → 330 pendentes, mais antigo 0,5 s; 4 s → 280 pendentes, mais antigo 0,5 s; 5 s → 250 pendentes, mais antigo 0,4 s; 6 s → 226 pendentes, mais antigo 0,4 s; 7 s → 230 pendentes, mais antigo 0,4 s.
- Repetição 2 (9 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 88 pendentes, mais antigo 0,5 s; 2 s → 28 pendentes, mais antigo 0,1 s; 3 s → 296 pendentes, mais antigo 0,5 s; 4 s → 238 pendentes, mais antigo 0,4 s; 5 s → 204 pendentes, mais antigo 0,4 s; 6 s → 188 pendentes, mais antigo 0,3 s; 7 s → 196 pendentes, mais antigo 0,4 s; 8 s → 92 pendentes, mais antigo 0,3 s.
- Repetição 3 (9 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 78 pendentes, mais antigo 0,5 s; 2 s → 48 pendentes, mais antigo 0,1 s; 3 s → 316 pendentes, mais antigo 0,5 s; 4 s → 246 pendentes, mais antigo 0,4 s; 5 s → 220 pendentes, mais antigo 0,3 s; 6 s → 190 pendentes, mais antigo 0,3 s; 7 s → 182 pendentes, mais antigo 0,3 s; 8 s → 92 pendentes, mais antigo 0,3 s.

#### Fila

| Repetição | Mensagens enviadas | Duplicatas enviadas | Entregas duplicadas vistas (`duplicate_deliveries_total`) | Mensagens na DLQ | Retentativas (informativo) | Envio (ms) | Do último envio à última aplicada (ms) |
| --------- | ------------------ | ------------------- | --------------------------------------------------------- | ---------------- | -------------------------- | ---------- | -------------------------------------- |
| 1         | 2000               | 200                 | 200                                                       | 0                | 0                          | 529        | 6561                                   |
| 2         | 2000               | 200                 | 200                                                       | 0                | 0                          | 1068       | 6526                                   |
| 3         | 2000               | 200                 | 200                                                       | 0                | 0                          | 1500       | 6125                                   |

As retentativas de entrega são informativas: registradas, não conferidas. O tempo até aplicar (relógio do host: instante de `processed_at` da inbox menos o envio do lote) é sobretudo tempo em fila, porque a fila é despejada de uma vez. O tratamento por mensagem vem do histograma `queue_message_handling_seconds` e é aproximado pelas faixas.

| Repetição | Mensagens com tempo | Tempo até aplicar p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Tratamento por mensagem, média (ms) | p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | ------------------- | -------------------------- | -------- | -------- | ----------- | ----------------------------------- | ---------------- | ---------------- | ---------------- |
| 1         | 2000                | 3583,00                    | 6302,00  | 6551,00  | 6604,00     | 26,72                               | ≤ 50             | ≤ 50             | ≤ 50             |
| 2         | 2000                | 3821,00                    | 6321,00  | 6521,00  | 6580,00     | 27,54                               | ≤ 50             | ≤ 50             | ≤ 100            |
| 3         | 2000                | 3872,00                    | 5960,00  | 6143,00  | 6192,00     | 27,15                               | ≤ 50             | ≤ 100            | ≤ 100            |

### Bloco 8: carteiras distintas (distinct), 3 instâncias, 64 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 1386          | 45,24    | 60,14    | 69,07    | 92,19       | 11086                          | 11086                | 64            | 0,00 %       | 15,0                            | 1470                      |
| 2         | 8,0        | 1500          | 41,59    | 55,90    | 64,56    | 80,35       | 12002                          | 12002                | 64            | 0,00 %       | 23,6                            | 1566                      |
| 3         | 8,0        | 1471          | 42,87    | 54,56    | 63,64    | 86,86       | 11768                          | 11768                | 64            | 0,00 %       | 22,3                            | 1525                      |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 1274, último 1330, mínimo 1274, máximo 1485.
- Repetição 2 (8 segundos): primeiro segundo 1474, último 1555, mínimo 1422, máximo 1565.
- Repetição 3 (8 segundos): primeiro segundo 1429, último 1525, mínimo 1429, máximo 1525.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 11086                                             | nenhum           |
| 2         | 200 × 12002                                             | nenhum           |
| 3         | 200 × 11768                                             | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------- | --------------- | --------------- | --------------- |
| 1         | 2156,2 / 67,4 | 123,1 / 3,8     | 122,3 / 3,8     | 125,1 / 3,9     |
| 2         | 2113,5 / 66,0 | 109,2 / 3,4     | 111,8 / 3,5     | 106,8 / 3,3     |
| 3         | 2154,0 / 67,3 | 108,3 / 3,4     | 108,1 / 3,4     | 103,8 / 3,2     |

#### Conflitos de concorrência

Conflito que virou falha (`transient_failures_total`, da abertura da janela até a quietude depois dela):

| Repetição | 503 vistos pelo cliente | Falhas transitórias por motivo (servidor) | Deadlocks no banco (aprox.) |
| --------- | ----------------------- | ----------------------------------------- | --------------------------- |
| 1         | 0                       | nenhuma                                   | 0                           |
| 2         | 0                       | nenhuma                                   | 0                           |
| 3         | 0                       | nenhuma                                   | 0                           |

Conflito que virou espera: espera por trava medida na instância (inclui fila do laço de eventos) (`wallet_lock_wait_seconds`, da abertura da janela até a quietude depois dela; quantis pelas faixas do histograma, limites superiores):

| Repetição | Esperas de trava | Média (ms) | Acima de 5 ms | Acima de 50 ms | Acima de 500 ms | Acima de 2500 ms | p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | ---------------- | ---------- | ------------- | -------------- | --------------- | ---------------- | ---------------- | ---------------- | ---------------- |
| 1         | 11037            | 3,32       | 6,58 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 5              | ≤ 10             | ≤ 10             |
| 2         | 11994            | 3,02       | 5,96 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 5              | ≤ 10             | ≤ 10             |
| 3         | 11765            | 3,08       | 4,98 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 5              | ≤ 5              | ≤ 10             |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 22174             | 15389,00 | 37577,00 | 40703,00 | 41506,00    | 41740             | — (primeira do grupo)               | inclui o limite do emulador |
| 2         | 23990             | 18786,00 | 49769,00 | 53456,00 | 54297,00    | 54520             | 63,0                                | inclui o limite do emulador |
| 3         | 23528             | 17810,00 | 44707,00 | 48231,00 | 49110,00    | 49367             | 67,8                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 3626 para 20138 na repetição 1; pendentes de 4444 para 22662 na repetição 2; pendentes de 4310 para 21974 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 20138                                     | 7,2                                                             |
| 2         | 22662                                     | 7,6                                                             |
| 3         | 21974                                     | 7,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 25794                 | 22174                | não comparável                     | não comparável   | não comparável   |
| 2         | 28522                 | 23990                | não comparável                     | não comparável   | não comparável   |
| 3         | 27930                 | 23528                | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 3626 pendentes, mais antigo 1,5 s; 1 s → 5268 pendentes, mais antigo 2,1 s; 2 s → 7116 pendentes, mais antigo 2,8 s; 3 s → 9116 pendentes, mais antigo 3,5 s; 4 s → 11298 pendentes, mais antigo 4,2 s; 5 s → 13518 pendentes, mais antigo 4,9 s; 6 s → 15772 pendentes, mais antigo 5,6 s; 7 s → 17946 pendentes, mais antigo 6,4 s; 8 s → 20138 pendentes, mais antigo 7,2 s.
- Repetição 2 (9 leituras): 0 s → 4444 pendentes, mais antigo 1,6 s; 1 s → 6466 pendentes, mais antigo 2,3 s; 2 s → 8674 pendentes, mais antigo 3,0 s; 3 s → 10934 pendentes, mais antigo 3,7 s; 4 s → 13156 pendentes, mais antigo 4,4 s; 5 s → 15350 pendentes, mais antigo 5,2 s; 6 s → 17708 pendentes, mais antigo 6,0 s; 7 s → 20120 pendentes, mais antigo 6,8 s; 8 s → 22662 pendentes, mais antigo 7,6 s.
- Repetição 3 (9 leituras): 0 s → 4310 pendentes, mais antigo 1,5 s; 1 s → 6296 pendentes, mais antigo 2,3 s; 2 s → 8438 pendentes, mais antigo 3,0 s; 3 s → 10610 pendentes, mais antigo 3,7 s; 4 s → 12792 pendentes, mais antigo 4,4 s; 5 s → 14918 pendentes, mais antigo 5,2 s; 6 s → 17200 pendentes, mais antigo 5,9 s; 7 s → 19526 pendentes, mais antigo 6,7 s; 8 s → 21974 pendentes, mais antigo 7,5 s.

### Bloco 9: carteira quente (hot), 3 instâncias, 64 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 93            | 681,56   | 748,66   | 778,76   | 801,87      | 747                            | 747                  | 64            | 0,00 %       | 3,5                             | 226                       |
| 2         | 8,0        | 103           | 580,60   | 969,27   | 1149,73  | 1245,86     | 822                            | 822                  | 64            | 0,00 %       | 2,9                             | 254                       |
| 3         | 8,0        | 79            | 773,56   | 1077,95  | 1143,71  | 1202,05     | 628                            | 628                  | 64            | 0,00 %       | 1,9                             | 195                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 85, último 92, mínimo 85, máximo 96.
- Repetição 2 (8 segundos): primeiro segundo 93, último 70, mínimo 70, máximo 115.
- Repetição 3 (8 segundos): primeiro segundo 83, último 66, mínimo 62, máximo 89.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 747                                               | nenhum           |
| 2         | 200 × 822                                               | nenhum           |
| 3         | 200 × 628                                               | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host         | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------ | --------------- | --------------- | --------------- |
| 1         | 426,8 / 13,3 | 13,3 / 0,4      | 14,9 / 0,5      | 17,3 / 0,5      |
| 2         | 575,0 / 18,0 | 15,8 / 0,5      | 15,0 / 0,5      | 16,8 / 0,5      |
| 3         | 562,4 / 17,6 | 15,6 / 0,5      | 18,4 / 0,6      | 17,2 / 0,5      |

#### Conflitos de concorrência

Conflito que virou falha (`transient_failures_total`, da abertura da janela até a quietude depois dela):

| Repetição | 503 vistos pelo cliente | Falhas transitórias por motivo (servidor) | Deadlocks no banco (aprox.) |
| --------- | ----------------------- | ----------------------------------------- | --------------------------- |
| 1         | 0                       | nenhuma                                   | 0                           |
| 2         | 0                       | nenhuma                                   | 0                           |
| 3         | 0                       | nenhuma                                   | 0                           |

Conflito que virou espera: espera por trava medida na instância (inclui fila do laço de eventos) (`wallet_lock_wait_seconds`, da abertura da janela até a quietude depois dela; quantis pelas faixas do histograma, limites superiores):

| Repetição | Esperas de trava | Média (ms) | Acima de 5 ms | Acima de 50 ms | Acima de 500 ms | Acima de 2500 ms | p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | ---------------- | ---------- | ------------- | -------------- | --------------- | ---------------- | ---------------- | ---------------- | ---------------- |
| 1         | 1597             | 333,36     | 100,00 %      | 99,37 %        | 46,59 %         | 0,00 %           | ≤ 250            | ≤ 1000           | ≤ 1000           |
| 2         | 1757             | 310,56     | 100,00 %      | 99,77 %        | 18,61 %         | 0,00 %           | ≤ 500            | ≤ 1000           | ≤ 1000           |
| 3         | 1367             | 398,28     | 100,00 %      | 99,05 %        | 49,60 %         | 0,00 %           | ≤ 500            | ≤ 1000           | ≤ 1000           |

Linha de base, sem disputa por construção (bloco 8, `distinct` com 3 instâncias e 64 clientes): repetição 1: média 3,32 ms, p99 ≤ 10 ms; repetição 2: média 3,02 ms, p99 ≤ 10 ms; repetição 3: média 3,08 ms, p99 ≤ 10 ms. O que passa disso é disputa pela trava.

Neste bloco todos os clientes disputam uma carteira. Parte da espera de um pedido é pela conexão do pool, que nenhuma métrica separa: a latência do cliente soma as duas esperas, e `wallet_lock_wait_seconds` enxerga só a da trava.

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 1494              | 259,00   | 492,00   | 514,00   | 519,00      | 1220              | 65,2                                | —          |
| 2         | 1644              | 263,00   | 487,00   | 512,00   | 516,00      | 1187              | 12,2                                | —          |
| 3         | 1254              | 259,00   | 485,00   | 510,00   | 519,00      | 1149              | 12,9                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 98                                        | 0,5                                                             |
| 2         | 106                                       | 0,5                                                             |
| 3         | 84                                        | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 1646                  | 1494                 | não comparável                     | não comparável   | não comparável   |
| 2         | 1800                  | 1644                 | não comparável                     | não comparável   | não comparável   |
| 3         | 1428                  | 1254                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 24 pendentes, mais antigo 0,1 s; 1 s → 6 pendentes, mais antigo 0,0 s; 2 s → 98 pendentes, mais antigo 0,5 s; 3 s → 78 pendentes, mais antigo 0,4 s; 4 s → 54 pendentes, mais antigo 0,3 s; 5 s → 36 pendentes, mais antigo 0,2 s; 6 s → 20 pendentes, mais antigo 0,1 s; 7 s → 2 pendentes, mais antigo 0,0 s; 8 s → 82 pendentes, mais antigo 0,5 s.
- Repetição 2 (9 leituras): 0 s → 28 pendentes, mais antigo 0,1 s; 1 s → 10 pendentes, mais antigo 0,1 s; 2 s → 78 pendentes, mais antigo 0,4 s; 3 s → 106 pendentes, mais antigo 0,4 s; 4 s → 82 pendentes, mais antigo 0,4 s; 5 s → 62 pendentes, mais antigo 0,3 s; 6 s → 40 pendentes, mais antigo 0,2 s; 7 s → 8 pendentes, mais antigo 0,1 s; 8 s → 66 pendentes, mais antigo 0,5 s.
- Repetição 3 (9 leituras): 0 s → 44 pendentes, mais antigo 0,2 s; 1 s → 22 pendentes, mais antigo 0,1 s; 2 s → 6 pendentes, mais antigo 0,1 s; 3 s → 84 pendentes, mais antigo 0,5 s; 4 s → 36 pendentes, mais antigo 0,4 s; 5 s → 58 pendentes, mais antigo 0,3 s; 6 s → 22 pendentes, mais antigo 0,2 s; 7 s → 10 pendentes, mais antigo 0,1 s; 8 s → 78 pendentes, mais antigo 0,5 s.

### Bloco 10: carteiras frias ao lado de uma quente (hot-cold), 3 instâncias, 4 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 309           | 11,87    | 21,41    | 28,00    | 48,18       | 2469                           | 2469                 | 4             | 0,00 %       | 6,0                             | 383                       |
| 2         | 8,0        | 227           | 15,49    | 28,88    | 45,39    | 85,17       | 1814                           | 1814                 | 4             | 0,00 %       | 3,3                             | 284                       |
| 3         | 8,0        | 305           | 12,44    | 18,11    | 22,80    | 33,27       | 2441                           | 2441                 | 4             | 0,00 %       | 3,7                             | 362                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 244, último 234, mínimo 234, máximo 339.
- Repetição 2 (8 segundos): primeiro segundo 216, último 267, mínimo 133, máximo 274.
- Repetição 3 (8 segundos): primeiro segundo 272, último 326, mínimo 261, máximo 348.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 2469                                              | nenhum           |
| 2         | 200 × 1814                                              | nenhum           |
| 3         | 200 × 2441                                              | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host         | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------ | --------------- | --------------- | --------------- |
| 1         | 803,5 / 25,1 | 46,0 / 1,4      | 31,9 / 1,0      | 30,0 / 0,9      |
| 2         | 692,1 / 21,6 | 35,8 / 1,1      | 20,7 / 0,6      | 19,9 / 0,6      |
| 3         | 779,8 / 24,4 | 44,9 / 1,4      | 30,8 / 1,0      | 23,7 / 0,7      |

#### Conflitos de concorrência

Conflito que virou falha (`transient_failures_total`, da abertura da janela até a quietude depois dela):

| Repetição | 503 vistos pelo cliente | Falhas transitórias por motivo (servidor) | Deadlocks no banco (aprox.) |
| --------- | ----------------------- | ----------------------------------------- | --------------------------- |
| 1         | 0                       | nenhuma                                   | 0                           |
| 2         | 0                       | nenhuma                                   | 0                           |
| 3         | 0                       | nenhuma                                   | 0                           |

Conflito que virou espera: espera por trava medida na instância (inclui fila do laço de eventos) (`wallet_lock_wait_seconds`, da abertura da janela até a quietude depois dela; quantis pelas faixas do histograma, limites superiores):

| Repetição | Esperas de trava | Média (ms) | Acima de 5 ms | Acima de 50 ms | Acima de 500 ms | Acima de 2500 ms | p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | ---------------- | ---------- | ------------- | -------------- | --------------- | ---------------- | ---------------- | ---------------- | ---------------- |
| 1         | 2467             | 0,89       | 0,12 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 2,5            |
| 2         | 1813             | 0,87       | 0,00 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 2,5            |
| 3         | 2439             | 0,89       | 0,08 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 2,5            |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 4936              | 275,00   | 494,00   | 513,00   | 526,00      | 452               | 11,4                                | —          |
| 2         | 3626              | 281,00   | 495,00   | 515,00   | 531,00      | 457               | 20,8                                | —          |
| 3         | 4882              | 272,00   | 487,00   | 508,00   | 521,00      | 230               | 15,7                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 342                                       | 0,5                                                             |
| 2         | 208                                       | 0,5                                                             |
| 3         | 354                                       | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 5056                  | 4936                 | não comparável                     | não comparável   | não comparável   |
| 2         | 3778                  | 3626                 | não comparável                     | não comparável   | não comparável   |
| 3         | 4916                  | 4882                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 170 pendentes, mais antigo 0,3 s; 1 s → 226 pendentes, mais antigo 0,4 s; 2 s → 42 pendentes, mais antigo 0,1 s; 3 s → 280 pendentes, mais antigo 0,4 s; 4 s → 4 pendentes, mais antigo 0,0 s; 5 s → 166 pendentes, mais antigo 0,3 s; 6 s → 342 pendentes, mais antigo 0,5 s; 7 s → 120 pendentes, mais antigo 0,2 s; 8 s → 38 pendentes, mais antigo 0,1 s.
- Repetição 2 (9 leituras): 0 s → 152 pendentes, mais antigo 0,4 s; 1 s → 84 pendentes, mais antigo 0,2 s; 2 s → 208 pendentes, mais antigo 0,5 s; 3 s → 72 pendentes, mais antigo 0,1 s; 4 s → 140 pendentes, mais antigo 0,4 s; 5 s → 46 pendentes, mais antigo 0,1 s; 6 s → 204 pendentes, mais antigo 0,4 s; 7 s → 120 pendentes, mais antigo 0,2 s; 8 s → 88 pendentes, mais antigo 0,2 s.
- Repetição 3 (9 leituras): 0 s → 28 pendentes, mais antigo 0,1 s; 1 s → 226 pendentes, mais antigo 0,4 s; 2 s → 28 pendentes, mais antigo 0,1 s; 3 s → 200 pendentes, mais antigo 0,4 s; 4 s → 30 pendentes, mais antigo 0,1 s; 5 s → 174 pendentes, mais antigo 0,3 s; 6 s → 354 pendentes, mais antigo 0,5 s; 7 s → 110 pendentes, mais antigo 0,2 s; 8 s → 40 pendentes, mais antigo 0,1 s.

### Bloco 11: carteiras frias ao lado de uma quente (hot-cold), 3 instâncias, 64 clientes

#### Repetições (clientes das carteiras frias)

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 299           | 13,00    | 16,52    | 21,69    | 37,33       | 2388                           | 2388                 | 4             | 0,00 %       | 5,9                             | 609                       |
| 2         | 8,0        | 316           | 12,30    | 15,40    | 19,51    | 31,55       | 2530                           | 2530                 | 4             | 0,00 %       | 7,8                             | 643                       |
| 3         | 8,0        | 318           | 12,27    | 15,30    | 18,97    | 34,64       | 2540                           | 2540                 | 4             | 0,00 %       | 7,4                             | 654                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 312, último 269, mínimo 269, máximo 312.
- Repetição 2 (8 segundos): primeiro segundo 320, último 317, mínimo 307, máximo 327.
- Repetição 3 (8 segundos): primeiro segundo 327, último 311, mínimo 311, máximo 327.

#### Erros por status e código (clientes das carteiras frias)

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 2388                                              | nenhum           |
| 2         | 200 × 2530                                              | nenhum           |
| 3         | 200 × 2540                                              | nenhum           |

#### Carteiras frias com e sem a carteira quente

Mediana das repetições e, entre parênteses, o mínimo e o máximo. A linha de base são os mesmos clientes das frias, nas mesmas instâncias, sem a carteira quente. Num laço fechado a vazão das frias é o número de clientes delas ÷ a latência: ela cai porque cada pedido demora mais.

| Clientes                                     | Bloco | Número de clientes | Vazão (req/s) | p50 (ms)               | p95 (ms)               | p99 (ms)               | Taxa de erro (%) | 503 (total) |
| -------------------------------------------- | ----- | ------------------ | ------------- | ---------------------- | ---------------------- | ---------------------- | ---------------- | ----------- |
| frias, sem a carteira quente (linha de base) | 10    | 4                  | 305 (227–309) | 12,44 (11,87–15,49)    | 21,41 (18,11–28,88)    | 28,00 (22,80–45,39)    | 0,00 (0,00–0,00) | 0           |
| frias, com a carteira quente                 | 11    | 4                  | 316 (299–318) | 12,30 (12,27–13,00)    | 15,40 (15,30–16,52)    | 19,51 (18,97–21,69)    | 0,00 (0,00–0,00) | 0           |
| carteira quente                              | 11    | 60                 | 108 (102–108) | 560,76 (560,36–590,23) | 612,97 (603,89–662,19) | 631,08 (619,25–682,54) | 0,00 (0,00–0,00) | 0           |

#### Clientes da carteira quente (60)

| Repetição | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | Respostas por status HTTP | Erros por código |
| --------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------- | ---------------- |
| 1         | 102           | 590,23   | 662,19   | 682,54   | 701,28      | 813                            | 813                  | 60            | 0,00 %       | 200 × 813                 | nenhum           |
| 2         | 108           | 560,36   | 612,97   | 631,08   | 654,64      | 861                            | 861                  | 60            | 0,00 %       | 200 × 861                 | nenhum           |
| 3         | 108           | 560,76   | 603,89   | 619,25   | 641,84      | 863                            | 863                  | 60            | 0,00 %       | 200 × 863                 | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------- | --------------- | --------------- | --------------- |
| 1         | 1182,9 / 37,0 | 58,5 / 1,8      | 44,5 / 1,4      | 40,8 / 1,3      |
| 2         | 943,3 / 29,5  | 61,9 / 1,9      | 38,9 / 1,2      | 41,4 / 1,3      |
| 3         | 969,5 / 30,3  | 63,8 / 2,0      | 39,7 / 1,2      | 43,0 / 1,3      |

#### Conflitos de concorrência

Conflito que virou falha (`transient_failures_total`, da abertura da janela até a quietude depois dela):

| Repetição | 503 vistos pelo cliente | Falhas transitórias por motivo (servidor) | Deadlocks no banco (aprox.) |
| --------- | ----------------------- | ----------------------------------------- | --------------------------- |
| 1         | 0                       | nenhuma                                   | 0                           |
| 2         | 0                       | nenhuma                                   | 0                           |
| 3         | 0                       | nenhuma                                   | 0                           |

Conflito que virou espera: espera por trava medida na instância (inclui fila do laço de eventos) (`wallet_lock_wait_seconds`, da abertura da janela até a quietude depois dela; quantis pelas faixas do histograma, limites superiores):

| Repetição | Esperas de trava | Média (ms) | Acima de 5 ms | Acima de 50 ms | Acima de 500 ms | Acima de 2500 ms | p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | ---------------- | ---------- | ------------- | -------------- | --------------- | ---------------- | ---------------- | ---------------- | ---------------- |
| 1         | 4115             | 120,86     | 42,11 %       | 40,95 %        | 3,65 %          | 0,00 %           | ≤ 2,5            | ≤ 500            | ≤ 1000           |
| 2         | 4353             | 113,64     | 41,99 %       | 40,89 %        | 0,39 %          | 0,00 %           | ≤ 2,5            | ≤ 500            | ≤ 500            |
| 3         | 4367             | 113,32     | 41,91 %       | 40,65 %        | 0,16 %          | 0,00 %           | ≤ 2,5            | ≤ 500            | ≤ 500            |

Neste bloco as falhas transitórias por motivo e a espera de trava somam as carteiras frias e a quente: as métricas são por instância, não por carteira. Uma carteira fria nunca tem dois pedidos em voo, então um 503 de uma fria não vem de espera pela trava dela: vem do pool (`POOL_EXHAUSTED`) ou do banco. A espera por uma conexão do pool não aparece em nenhuma métrica: está só na latência do cliente.

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 6402              | 250,00   | 491,00   | 515,00   | 530,00      | 744               | 21,1                                | inclui o limite do emulador |
| 2         | 6778              | 263,00   | 492,00   | 515,00   | 525,00      | 850               | 31,0                                | inclui o limite do emulador |
| 3         | 6804              | 192,00   | 478,00   | 509,00   | 524,00      | 638               | 25,8                                | inclui o limite do emulador |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 390                                       | 0,5                                                             |
| 2         | 358                                       | 0,4                                                             |
| 3         | 378                                       | 0,4                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 6610                  | 6402                 | não comparável                     | não comparável   | não comparável   |
| 2         | 6986                  | 6778                 | não comparável                     | não comparável   | não comparável   |
| 3         | 6966                  | 6804                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 82 pendentes, mais antigo 0,1 s; 1 s → 318 pendentes, mais antigo 0,4 s; 2 s → 296 pendentes, mais antigo 0,4 s; 3 s → 156 pendentes, mais antigo 0,2 s; 4 s → 118 pendentes, mais antigo 0,2 s; 5 s → 210 pendentes, mais antigo 0,3 s; 6 s → 144 pendentes, mais antigo 0,2 s; 7 s → 390 pendentes, mais antigo 0,5 s; 8 s → 96 pendentes, mais antigo 0,1 s.
- Repetição 2 (9 leituras): 0 s → 78 pendentes, mais antigo 0,1 s; 1 s → 304 pendentes, mais antigo 0,4 s; 2 s → 332 pendentes, mais antigo 0,4 s; 3 s → 226 pendentes, mais antigo 0,3 s; 4 s → 270 pendentes, mais antigo 0,3 s; 5 s → 358 pendentes, mais antigo 0,4 s; 6 s → 94 pendentes, mais antigo 0,1 s; 7 s → 338 pendentes, mais antigo 0,4 s; 8 s → 210 pendentes, mais antigo 0,3 s.
- Repetição 3 (9 leituras): 0 s → 78 pendentes, mais antigo 0,1 s; 1 s → 198 pendentes, mais antigo 0,2 s; 2 s → 360 pendentes, mais antigo 0,4 s; 3 s → 378 pendentes, mais antigo 0,4 s; 4 s → 294 pendentes, mais antigo 0,4 s; 5 s → 350 pendentes, mais antigo 0,4 s; 6 s → 100 pendentes, mais antigo 0,1 s; 7 s → 130 pendentes, mais antigo 0,2 s; 8 s → 40 pendentes, mais antigo 0,1 s.

### Bloco 12: mistura com replays, conflitos e reversão (mixed), 3 instâncias, 64 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (operações/s; um par disputado conta como uma operação) | Pedidos HTTP/s | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------------------------------------------------------- | -------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 1317                                                          | 1352           | 33,40    | 150,98   | 264,20   | 477,78      | 10535                          | 10535                | 64            | 0,00 %       | 19,5                            | 1576                      |
| 2         | 8,0        | 1320                                                          | 1356           | 33,21    | 156,17   | 256,62   | 451,69      | 10560                          | 10560                | 64            | 0,00 %       | 18,2                            | 1598                      |
| 3         | 8,0        | 1314                                                          | 1349           | 32,99    | 157,26   | 260,35   | 537,40      | 10514                          | 10514                | 64            | 0,00 %       | 21,1                            | 1561                      |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 1340, último 1324, mínimo 1267, máximo 1343.
- Repetição 2 (8 segundos): primeiro segundo 1338, último 1324, mínimo 1268, máximo 1360.
- Repetição 3 (8 segundos): primeiro segundo 1374, último 1331, mínimo 1233, máximo 1374.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código                                                                             |
| --------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 1         | 200 × 7910; 409 × 1050; 422 × 1575                      | IDEMPOTENCY_KEY_CONFLICT × 1050; INSUFFICIENT_FUNDS × 1208; REFERENCE_ALREADY_REVERSED × 367 |
| 2         | 200 × 7904; 409 × 1067; 422 × 1589                      | IDEMPOTENCY_KEY_CONFLICT × 1067; INSUFFICIENT_FUNDS × 1234; REFERENCE_ALREADY_REVERSED × 355 |
| 3         | 200 × 7846; 409 × 1047; 422 × 1621                      | IDEMPOTENCY_KEY_CONFLICT × 1047; INSUFFICIENT_FUNDS × 1271; REFERENCE_ALREADY_REVERSED × 350 |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------- | --------------- | --------------- | --------------- |
| 1         | 1742,0 / 54,4 | 96,5 / 3,0      | 103,0 / 3,2     | 94,1 / 2,9      |
| 2         | 1803,1 / 56,3 | 94,3 / 2,9      | 91,4 / 2,9      | 93,4 / 2,9      |
| 3         | 1812,8 / 56,6 | 95,3 / 3,0      | 100,4 / 3,1     | 92,2 / 2,9      |

#### Conflitos de concorrência

Conflito que virou falha (`transient_failures_total`, da abertura da janela até a quietude depois dela):

| Repetição | 503 vistos pelo cliente | Falhas transitórias por motivo (servidor) | Deadlocks no banco (aprox.) |
| --------- | ----------------------- | ----------------------------------------- | --------------------------- |
| 1         | 0                       | nenhuma                                   | 0                           |
| 2         | 0                       | nenhuma                                   | 0                           |
| 3         | 0                       | nenhuma                                   | 0                           |

Conflito que virou espera: espera por trava medida na instância (inclui fila do laço de eventos) (`wallet_lock_wait_seconds`, da abertura da janela até a quietude depois dela; quantis pelas faixas do histograma, limites superiores):

| Repetição | Esperas de trava | Média (ms) | Acima de 5 ms | Acima de 50 ms | Acima de 500 ms | Acima de 2500 ms | p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | ---------------- | ---------- | ------------- | -------------- | --------------- | ---------------- | ---------------- | ---------------- | ---------------- |
| 1         | 8105             | 39,15      | 80,44 %       | 25,50 %        | 0,00 %          | 0,00 %           | ≤ 25             | ≤ 250            | ≤ 250            |
| 2         | 8104             | 39,02      | 80,16 %       | 24,74 %        | 0,00 %          | 0,00 %           | ≤ 25             | ≤ 250            | ≤ 250            |
| 3         | 8059             | 39,65      | 79,76 %       | 25,25 %        | 0,00 %          | 0,00 %           | ≤ 25             | ≤ 250            | ≤ 250            |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 14030             | 4869,00  | 10743,00 | 11390,00 | 11535,00    | 11697             | 25,4                                | inclui o limite do emulador |
| 2         | 14049             | 4898,00  | 10622,00 | 11335,00 | 11516,00    | 11705             | 43,8                                | inclui o limite do emulador |
| 3         | 13941             | 5099,00  | 10452,00 | 11136,00 | 11293,00    | 11463             | 43,5                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 1075 para 7947 na repetição 1; pendentes de 848 para 7819 na repetição 2; pendentes de 897 para 8112 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 7947                                      | 4,5                                                             |
| 2         | 7819                                      | 4,5                                                             |
| 3         | 8112                                      | 4,6                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 15181                 | 14030                | não comparável                     | não comparável   | não comparável   |
| 2         | 14955                 | 14049                | não comparável                     | não comparável   | não comparável   |
| 3         | 14926                 | 13941                | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 1075 pendentes, mais antigo 0,6 s; 1 s → 1586 pendentes, mais antigo 0,9 s; 2 s → 2096 pendentes, mais antigo 1,2 s; 3 s → 2917 pendentes, mais antigo 1,7 s; 4 s → 3780 pendentes, mais antigo 2,2 s; 5 s → 4700 pendentes, mais antigo 2,7 s; 6 s → 5746 pendentes, mais antigo 3,3 s; 7 s → 6829 pendentes, mais antigo 3,9 s; 8 s → 7947 pendentes, mais antigo 4,5 s.
- Repetição 2 (9 leituras): 0 s → 848 pendentes, mais antigo 0,5 s; 1 s → 1325 pendentes, mais antigo 0,8 s; 2 s → 1952 pendentes, mais antigo 1,1 s; 3 s → 2709 pendentes, mais antigo 1,6 s; 4 s → 3634 pendentes, mais antigo 2,1 s; 5 s → 4568 pendentes, mais antigo 2,6 s; 6 s → 5587 pendentes, mais antigo 3,2 s; 7 s → 6673 pendentes, mais antigo 3,9 s; 8 s → 7819 pendentes, mais antigo 4,5 s.
- Repetição 3 (9 leituras): 0 s → 897 pendentes, mais antigo 0,5 s; 1 s → 1339 pendentes, mais antigo 0,8 s; 2 s → 1936 pendentes, mais antigo 1,2 s; 3 s → 2715 pendentes, mais antigo 1,6 s; 4 s → 3644 pendentes, mais antigo 2,1 s; 5 s → 4569 pendentes, mais antigo 2,7 s; 6 s → 5691 pendentes, mais antigo 3,3 s; 7 s → 6912 pendentes, mais antigo 4,0 s; 8 s → 8112 pendentes, mais antigo 4,6 s.

### Bloco 13: entrada pela fila (queue), 3 instâncias

#### Repetições

| Repetição | Duração (s) | Vazão (msg/s) | Fração não aplicada | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ----------- | ------------- | ------------------- | ------------------------------- | ------------------------- |
| 1         | 5,0         | 400           | 0,00 %              | 7,4                             | 433                       |
| 2         | 5,8         | 343           | 0,00 %              | 3,4                             | 413                       |
| 3         | 6,3         | 319           | 0,00 %              | 5,4                             | 370                       |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------- | --------------- | --------------- | --------------- |
| 1         | 1188,5 / 37,1 | 66,1 / 2,1      | 66,4 / 2,1      | 68,1 / 2,1      |
| 2         | 1049,8 / 32,8 | 52,8 / 1,6      | 56,1 / 1,8      | 52,0 / 1,6      |
| 3         | 1093,2 / 34,2 | 50,0 / 1,6      | 49,3 / 1,5      | 47,9 / 1,5      |

#### Conflitos de concorrência

Conflito que virou falha (`transient_failures_total`, da abertura da janela até a quietude depois dela):

| Repetição | 503 vistos pelo cliente | Falhas transitórias por motivo (servidor) | Deadlocks no banco (aprox.) |
| --------- | ----------------------- | ----------------------------------------- | --------------------------- |
| 1         | —                       | nenhuma                                   | 0                           |
| 2         | —                       | nenhuma                                   | 0                           |
| 3         | —                       | nenhuma                                   | 0                           |

Conflito que virou espera: espera por trava medida na instância (inclui fila do laço de eventos) (`wallet_lock_wait_seconds`, da abertura da janela até a quietude depois dela; quantis pelas faixas do histograma, limites superiores):

| Repetição | Esperas de trava | Média (ms) | Acima de 5 ms | Acima de 50 ms | Acima de 500 ms | Acima de 2500 ms | p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | ---------------- | ---------- | ------------- | -------------- | --------------- | ---------------- | ---------------- | ---------------- | ---------------- |
| 1         | 2000             | 1,14       | 0,45 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 5              |
| 2         | 2000             | 1,12       | 0,35 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 5              |
| 3         | 2000             | 1,10       | 0,15 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 5              |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai da última mensagem aplicada até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 4000              | 142,00   | 191,00   | 198,00   | 211,00      | 345               | 42,7                                | —          |
| 2         | 4000              | 156,00   | 533,00   | 573,00   | 605,00      | 316               | 16,6                                | —          |
| 3         | 4000              | 124,00   | 560,00   | 596,00   | 622,00      | 334               | 17,1                                | —          |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 100 para 126 na repetição 1. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 126                                       | 0,2                                                             |
| 2         | 226                                       | 0,5                                                             |
| 3         | 204                                       | 0,6                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |
| 2         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |
| 3         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo, do primeiro envio até a quietude):

- Repetição 1 (6 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 76 pendentes, mais antigo 0,2 s; 2 s → 118 pendentes, mais antigo 0,1 s; 3 s → 88 pendentes, mais antigo 0,1 s; 4 s → 122 pendentes, mais antigo 0,1 s; 5 s → 126 pendentes, mais antigo 0,2 s.
- Repetição 2 (7 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 226 pendentes, mais antigo 0,5 s; 2 s → 170 pendentes, mais antigo 0,3 s; 3 s → 88 pendentes, mais antigo 0,1 s; 4 s → 96 pendentes, mais antigo 0,1 s; 5 s → 124 pendentes, mais antigo 0,2 s; 6 s → 72 pendentes, mais antigo 0,1 s.
- Repetição 3 (7 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 204 pendentes, mais antigo 0,6 s; 2 s → 162 pendentes, mais antigo 0,5 s; 3 s → 86 pendentes, mais antigo 0,1 s; 4 s → 80 pendentes, mais antigo 0,1 s; 5 s → 98 pendentes, mais antigo 0,1 s; 6 s → 40 pendentes, mais antigo 0,1 s.

#### Fila

| Repetição | Mensagens enviadas | Duplicatas enviadas | Entregas duplicadas vistas (`duplicate_deliveries_total`) | Mensagens na DLQ | Retentativas (informativo) | Envio (ms) | Do último envio à última aplicada (ms) |
| --------- | ------------------ | ------------------- | --------------------------------------------------------- | ---------------- | -------------------------- | ---------- | -------------------------------------- |
| 1         | 2000               | 200                 | 200                                                       | 0                | 0                          | 920        | 4085                                   |
| 2         | 2000               | 200                 | 200                                                       | 0                | 0                          | 1533       | 4299                                   |
| 3         | 2000               | 200                 | 200                                                       | 0                | 0                          | 2226       | 4051                                   |

As retentativas de entrega são informativas: registradas, não conferidas. O tempo até aplicar (relógio do host: instante de `processed_at` da inbox menos o envio do lote) é sobretudo tempo em fila, porque a fila é despejada de uma vez. O tratamento por mensagem vem do histograma `queue_message_handling_seconds` e é aproximado pelas faixas.

| Repetição | Mensagens com tempo | Tempo até aplicar p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Tratamento por mensagem, média (ms) | p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | ------------------- | -------------------------- | -------- | -------- | ----------- | ----------------------------------- | ---------------- | ---------------- | ---------------- |
| 1         | 2000                | 2441,00                    | 3988,00  | 4106,00  | 4139,00     | 41,79                               | ≤ 50             | ≤ 100            | ≤ 100            |
| 2         | 2000                | 2852,00                    | 4260,00  | 4355,00  | 4381,00     | 46,55                               | ≤ 50             | ≤ 100            | ≤ 100            |
| 3         | 2000                | 3124,00                    | 4108,00  | 4147,00  | 4159,00     | 49,55                               | ≤ 50             | ≤ 250            | ≤ 250            |

## 6. Corretude

✓ a conferência passou; ✗ falhou; — não rodou nessa repetição (o bloco não chegou lá). O detalhe traz só contagens e ids de carteira, nunca valores; "not exercised" quer dizer que a conferência não teve nenhum caso para olhar, e isso é falha.

Nenhuma falha.

### Bloco 1: carteiras distintas (distinct), 1 instância, 1 cliente

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                    |
| ---------------------------------------- | ------ | ------ | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| requests in the window                   | ✓      | ✓      | ✓      | 629 started in the window (latency and outcomes), 629 finished in it (throughput), 1 in flight at its end, 752 sent                                               |
| requests answered as expected            | ✓      | ✓      | ✓      | 629 of 629 requests started in the window had the success their operation expects; at least 50% required                                                          |
| instances running                        | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                             |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                   |
| balance equals ledger                    | ✓      | ✓      | ✓      | 4 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 4 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                | ✓      | ✓      | ✓      | 4 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 756 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                         |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                        |
| outbox published                         | ✓      | ✓      | ✓      | 1512 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once            | ✓      | ✓      | ✓      | 1512 events for 756 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                       |
| at least one transaction applied         | ✓      | ✓      | ✓      | 752 transactions PROCESSED on 4 wallets                                                                                                                           |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                         |
| answers as their operation expects       | ✓      | ✓      | ✓      | 752 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database               | ✓      | ✓      | ✓      | 752 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 752 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 4 wallets, 0 differ                                                                                                                                               |
| instance metrics read                    | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                 |

### Bloco 2: carteiras distintas (distinct), 1 instância, 32 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                      |
| ---------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| requests in the window                   | ✓      | ✓      | ✓      | 5014 started in the window (latency and outcomes), 5014 finished in it (throughput), 32 in flight at its end, 6176 sent                                             |
| requests answered as expected            | ✓      | ✓      | ✓      | 5014 of 5014 requests started in the window had the success their operation expects; at least 50% required                                                          |
| instances running                        | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                               |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                     |
| balance equals ledger                    | ✓      | ✓      | ✓      | 128 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 128 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                | ✓      | ✓      | ✓      | 128 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 6304 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                  |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                  |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                           |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                          |
| outbox published                         | ✓      | ✓      | ✓      | 17640 outbox rows, 0 unpublished                                                                                                                                    |
| outbox holds every event once            | ✓      | ✓      | ✓      | 12608 events for 6304 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                         |
| at least one transaction applied         | ✓      | ✓      | ✓      | 6176 transactions PROCESSED on 128 wallets                                                                                                                          |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                           |
| answers as their operation expects       | ✓      | ✓      | ✓      | 6176 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                   |
| answers match the database               | ✓      | ✓      | ✓      | 6176 answers compared, 0 differ                                                                                                                                     |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 6176 stored, 0 not sent                                                                                                                                             |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 128 wallets, 0 differ                                                                                                                                               |
| instance metrics read                    | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                   |

### Bloco 3: carteira quente (hot), 1 instância, 32 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ---------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                   | ✓      | ✓      | ✓      | 945 started in the window (latency and outcomes), 945 finished in it (throughput), 32 in flight at its end, 1224 sent                                              |
| requests answered as expected            | ✓      | ✓      | ✓      | 945 of 945 requests started in the window had the success their operation expects; at least 50% required                                                           |
| instances running                        | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                              |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                    | ✓      | ✓      | ✓      | 1 wallets, 0 differ                                                                                                                                                |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 1 wallets, 0 broken                                                                                                                                                |
| reconciliation consistent                | ✓      | ✓      | ✓      | 1 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                        |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 1225 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                         | ✓      | ✓      | ✓      | 44956 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once            | ✓      | ✓      | ✓      | 2450 events for 1225 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied         | ✓      | ✓      | ✓      | 1224 transactions PROCESSED on 1 wallets                                                                                                                           |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers as their operation expects       | ✓      | ✓      | ✓      | 1224 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database               | ✓      | ✓      | ✓      | 1224 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 1224 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 1 wallets, 0 differ                                                                                                                                                |
| instance metrics read                    | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 4: carteiras frias ao lado de uma quente (hot-cold), 1 instância, 4 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ---------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                   | ✓      | ✓      | ✓      | 2298 started in the window (latency and outcomes), 2298 finished in it (throughput), 4 in flight at its end, 2912 sent                                             |
| requests answered as expected            | ✓      | ✓      | ✓      | 2298 of 2298 requests started in the window had the success their operation expects; at least 50% required                                                         |
| instances running                        | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                              |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                    | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 16 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                | ✓      | ✓      | ✓      | 16 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 2928 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                         | ✓      | ✓      | ✓      | 55640 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once            | ✓      | ✓      | ✓      | 5856 events for 2928 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied         | ✓      | ✓      | ✓      | 2912 transactions PROCESSED on 16 wallets                                                                                                                          |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers as their operation expects       | ✓      | ✓      | ✓      | 2912 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database               | ✓      | ✓      | ✓      | 2912 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 2912 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                               |
| instance metrics read                    | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 5: carteiras frias ao lado de uma quente (hot-cold), 1 instância, 64 clientes

| Conferência                                | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ------------------------------------------ | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                     | ✓      | ✓      | ✓      | 2146 started in the window (latency and outcomes), 2146 finished in it (throughput), 4 in flight at its end, 2684 sent                                             |
| requests answered as expected              | ✓      | ✓      | ✓      | 2146 of 2146 requests started in the window had the success their operation expects; at least 50% required                                                         |
| requests in the window (hot wallet)        | ✓      | ✓      | ✓      | 749 started in the window (latency and outcomes), 749 finished in it (throughput), 60 in flight at its end, 994 sent                                               |
| requests answered as expected (hot wallet) | ✓      | ✓      | ✓      | 749 of 749 requests started in the window had the success their operation expects; at least 50% required                                                           |
| instances running                          | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                              |
| quiet after the load                       | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                      | ✓      | ✓      | ✓      | 17 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                      | ✓      | ✓      | ✓      | 17 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                  | ✓      | ✓      | ✓      | 17 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction   | ✓      | ✓      | ✓      | 3695 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                        | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                        | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced                | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                           | ✓      | ✓      | ✓      | 75248 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once              | ✓      | ✓      | ✓      | 7390 events for 3695 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                                | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied           | ✓      | ✓      | ✓      | 3678 transactions PROCESSED on 17 wallets                                                                                                                          |
| unknown outcomes resolved                  | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers as their operation expects         | ✓      | ✓      | ✓      | 3678 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database                 | ✓      | ✓      | ✓      | 3678 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send     | ✓      | ✓      | ✓      | 3678 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums           | ✓      | ✓      | ✓      | 17 wallets, 0 differ                                                                                                                                               |
| instance metrics read                      | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 6: mistura com replays, conflitos e reversão (mixed), 1 instância, 32 clientes

| Conferência                                          | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ---------------------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                               | ✓      | ✓      | ✓      | 5378 started in the window (latency and outcomes), 5378 finished in it (throughput), 32 in flight at its end, 6726 sent                                            |
| requests answered as expected                        | ✓      | ✓      | ✓      | 5378 of 5378 requests started in the window had the success their operation expects; at least 50% required                                                         |
| instances running                                    | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                              |
| quiet after the load                                 | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                                | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                                | ✓      | ✓      | ✓      | 16 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                            | ✓      | ✓      | ✓      | 16 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction             | ✓      | ✓      | ✓      | 4948 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                                  | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                                  | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced                          | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                                     | ✓      | ✓      | ✓      | 99424 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once                        | ✓      | ✓      | ✓      | 9270 events for 4948 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                                          | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied                     | ✓      | ✓      | ✓      | 4306 transactions PROCESSED on 16 wallets                                                                                                                          |
| unknown outcomes resolved                            | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers match the database                           | ✓      | ✓      | ✓      | 4932 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send               | ✓      | ✓      | ✓      | 4932 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums                     | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                               |
| answers as their operation expects                   | ✓      | ✓      | ✓      | 4576 new transactions settled, 0 unlike their kind expects; 0 first answers marked as replays                                                                      |
| replays return the original                          | ✓      | ✓      | ✓      | 1320 replays compared, 0 differ, 0 without an answer                                                                                                               |
| key conflicts applied nothing                        | ✓      | ✓      | ✓      | 652 conflicts, 0 not answered 409 IDEMPOTENCY_KEY_CONFLICT, 0 without an answer; 0 keys no longer holding the original transaction                                 |
| contested refunds: one applied, one already reversed | ✓      | ✓      | ✓      | 178 refunds sent twice at once: 178 with one applied and one rejected as already reversed, 0 otherwise, 0 with a request never stored, 0 unresolved                |
| no reference reversed twice                          | ✓      | ✓      | ✓      | 655 processed reversals, 0 references reversed more than once                                                                                                      |
| instance metrics read                                | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 7: entrada pela fila (queue), 1 instância

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ---------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| messages sent and applied                | ✓      | ✓      | ✓      | 2000 messages and 200 duplicates sent in 223 batches, 2000 applied                                                                                                 |
| instances running                        | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                              |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                    | ✓      | ✓      | ✓      | 50 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 50 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                | ✓      | ✓      | ✓      | 50 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 2050 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                         | ✓      | ✓      | ✓      | 122388 outbox rows, 0 unpublished                                                                                                                                  |
| outbox holds every event once            | ✓      | ✓      | ✓      | 4100 events for 2050 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied         | ✓      | ✓      | ✓      | 2000 transactions PROCESSED on 50 wallets                                                                                                                          |
| every message applied once               | ✓      | ✓      | ✓      | 2000 messages: 0 not processed in the inbox, 0 without exactly one transaction, 0 not PROCESSED                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 2000 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 50 wallets, 0 differ                                                                                                                                               |
| no message dead-lettered                 | ✓      | ✓      | ✓      | 0 more in the dead-letter queue than before the repetition, 0 in it; queue_messages_dead_lettered_total grew by 0                                                  |
| duplicate deliveries counted             | ✓      | ✓      | ✓      | 200 duplicates sent, 200 counted by duplicate_deliveries_total                                                                                                     |
| instance metrics read                    | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 8 gauge readings, 0 missing                                                                  |

### Bloco 8: carteiras distintas (distinct), 3 instâncias, 64 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                       |
| ---------------------------------------- | ------ | ------ | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| requests in the window                   | ✓      | ✓      | ✓      | 11086 started in the window (latency and outcomes), 11086 finished in it (throughput), 64 in flight at its end, 13371 sent                                           |
| requests answered as expected            | ✓      | ✓      | ✓      | 11086 of 11086 requests started in the window had the success their operation expects; at least 50% required                                                         |
| instances running                        | ✓      | ✓      | ✓      | 3 instances, 0 exited                                                                                                                                                |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                      |
| balance equals ledger                    | ✓      | ✓      | ✓      | 256 wallets, 0 differ                                                                                                                                                |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 256 wallets, 0 broken                                                                                                                                                |
| reconciliation consistent                | ✓      | ✓      | ✓      | 256 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                        |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 13627 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                  |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                   |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                            |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                           |
| outbox published                         | ✓      | ✓      | ✓      | 157842 outbox rows, 0 unpublished                                                                                                                                    |
| outbox holds every event once            | ✓      | ✓      | ✓      | 27254 events for 13627 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                          |
| at least one transaction applied         | ✓      | ✓      | ✓      | 13371 transactions PROCESSED on 256 wallets                                                                                                                          |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                            |
| answers as their operation expects       | ✓      | ✓      | ✓      | 13371 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                   |
| answers match the database               | ✓      | ✓      | ✓      | 13371 answers compared, 0 differ                                                                                                                                     |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 13371 stored, 0 not sent                                                                                                                                             |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 256 wallets, 0 differ                                                                                                                                                |
| instance metrics read                    | ✓      | ✓      | ✓      | 3 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                    |

### Bloco 9: carteira quente (hot), 3 instâncias, 64 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                    |
| ---------------------------------------- | ------ | ------ | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| requests in the window                   | ✓      | ✓      | ✓      | 747 started in the window (latency and outcomes), 747 finished in it (throughput), 64 in flight at its end, 974 sent                                              |
| requests answered as expected            | ✓      | ✓      | ✓      | 747 of 747 requests started in the window had the success their operation expects; at least 50% required                                                          |
| instances running                        | ✓      | ✓      | ✓      | 3 instances, 0 exited                                                                                                                                             |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                   |
| balance equals ledger                    | ✓      | ✓      | ✓      | 1 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 1 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                | ✓      | ✓      | ✓      | 1 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 975 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                         |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                        |
| outbox published                         | ✓      | ✓      | ✓      | 219884 outbox rows, 0 unpublished                                                                                                                                 |
| outbox holds every event once            | ✓      | ✓      | ✓      | 1950 events for 975 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                       |
| at least one transaction applied         | ✓      | ✓      | ✓      | 974 transactions PROCESSED on 1 wallets                                                                                                                           |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                         |
| answers as their operation expects       | ✓      | ✓      | ✓      | 974 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database               | ✓      | ✓      | ✓      | 974 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 974 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 1 wallets, 0 differ                                                                                                                                               |
| instance metrics read                    | ✓      | ✓      | ✓      | 3 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                 |

### Bloco 10: carteiras frias ao lado de uma quente (hot-cold), 3 instâncias, 4 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ---------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                   | ✓      | ✓      | ✓      | 2469 started in the window (latency and outcomes), 2469 finished in it (throughput), 4 in flight at its end, 2861 sent                                             |
| requests answered as expected            | ✓      | ✓      | ✓      | 2469 of 2469 requests started in the window had the success their operation expects; at least 50% required                                                         |
| instances running                        | ✓      | ✓      | ✓      | 3 instances, 0 exited                                                                                                                                              |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                    | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 16 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                | ✓      | ✓      | ✓      | 16 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 2877 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                         | ✓      | ✓      | ✓      | 229420 outbox rows, 0 unpublished                                                                                                                                  |
| outbox holds every event once            | ✓      | ✓      | ✓      | 5754 events for 2877 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied         | ✓      | ✓      | ✓      | 2861 transactions PROCESSED on 16 wallets                                                                                                                          |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers as their operation expects       | ✓      | ✓      | ✓      | 2861 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database               | ✓      | ✓      | ✓      | 2861 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 2861 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                               |
| instance metrics read                    | ✓      | ✓      | ✓      | 3 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 11: carteiras frias ao lado de uma quente (hot-cold), 3 instâncias, 64 clientes

| Conferência                                | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ------------------------------------------ | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                     | ✓      | ✓      | ✓      | 2388 started in the window (latency and outcomes), 2388 finished in it (throughput), 4 in flight at its end, 3009 sent                                             |
| requests answered as expected              | ✓      | ✓      | ✓      | 2388 of 2388 requests started in the window had the success their operation expects; at least 50% required                                                         |
| requests in the window (hot wallet)        | ✓      | ✓      | ✓      | 813 started in the window (latency and outcomes), 813 finished in it (throughput), 60 in flight at its end, 1080 sent                                              |
| requests answered as expected (hot wallet) | ✓      | ✓      | ✓      | 813 of 813 requests started in the window had the success their operation expects; at least 50% required                                                           |
| instances running                          | ✓      | ✓      | ✓      | 3 instances, 0 exited                                                                                                                                              |
| quiet after the load                       | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                      | ✓      | ✓      | ✓      | 17 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                      | ✓      | ✓      | ✓      | 17 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                  | ✓      | ✓      | ✓      | 17 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction   | ✓      | ✓      | ✓      | 4106 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                        | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                        | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced                | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                           | ✓      | ✓      | ✓      | 248202 outbox rows, 0 unpublished                                                                                                                                  |
| outbox holds every event once              | ✓      | ✓      | ✓      | 8212 events for 4106 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                                | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied           | ✓      | ✓      | ✓      | 4089 transactions PROCESSED on 17 wallets                                                                                                                          |
| unknown outcomes resolved                  | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers as their operation expects         | ✓      | ✓      | ✓      | 4089 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database                 | ✓      | ✓      | ✓      | 4089 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send     | ✓      | ✓      | ✓      | 4089 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums           | ✓      | ✓      | ✓      | 17 wallets, 0 differ                                                                                                                                               |
| instance metrics read                      | ✓      | ✓      | ✓      | 3 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 12: mistura com replays, conflitos e reversão (mixed), 3 instâncias, 64 clientes

| Conferência                                          | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                      |
| ---------------------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| requests in the window                               | ✓      | ✓      | ✓      | 10535 started in the window (latency and outcomes), 10535 finished in it (throughput), 64 in flight at its end, 13091 sent                                          |
| requests answered as expected                        | ✓      | ✓      | ✓      | 10535 of 10535 requests started in the window had the success their operation expects; at least 50% required                                                        |
| instances running                                    | ✓      | ✓      | ✓      | 3 instances, 0 exited                                                                                                                                               |
| quiet after the load                                 | ✓      | ✓      | ✓      |                                                                                                                                                                     |
| balance equals ledger                                | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                                |
| ledger chain unbroken                                | ✓      | ✓      | ✓      | 16 wallets, 0 broken                                                                                                                                                |
| reconciliation consistent                            | ✓      | ✓      | ✓      | 16 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                        |
| one ledger entry per applied transaction             | ✓      | ✓      | ✓      | 9557 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                  |
| no duplicated debit                                  | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                  |
| no negative balance                                  | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                           |
| double-entry books balanced                          | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                          |
| outbox published                                     | ✓      | ✓      | ✓      | 283179 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once                        | ✓      | ✓      | ✓      | 17661 events for 9557 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                                          | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                         |
| at least one transaction applied                     | ✓      | ✓      | ✓      | 8088 transactions PROCESSED on 16 wallets                                                                                                                           |
| unknown outcomes resolved                            | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                           |
| answers match the database                           | ✓      | ✓      | ✓      | 9541 answers compared, 0 differ                                                                                                                                     |
| no transaction the client did not send               | ✓      | ✓      | ✓      | 9541 stored, 0 not sent                                                                                                                                             |
| balances equal the client's sums                     | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                                |
| answers as their operation expects                   | ✓      | ✓      | ✓      | 8841 new transactions settled, 0 unlike their kind expects; 0 first answers marked as replays                                                                       |
| replays return the original                          | ✓      | ✓      | ✓      | 2611 replays compared, 0 differ, 0 without an answer                                                                                                                |
| key conflicts applied nothing                        | ✓      | ✓      | ✓      | 1289 conflicts, 0 not answered 409 IDEMPOTENCY_KEY_CONFLICT, 0 without an answer; 0 keys no longer holding the original transaction                                 |
| contested refunds: one applied, one already reversed | ✓      | ✓      | ✓      | 350 refunds sent twice at once: 350 with one applied and one rejected as already reversed, 0 otherwise, 0 with a request never stored, 0 unresolved                 |
| no reference reversed twice                          | ✓      | ✓      | ✓      | 1298 processed reversals, 0 references reversed more than once                                                                                                      |
| instance metrics read                                | ✓      | ✓      | ✓      | 3 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                   |

### Bloco 13: entrada pela fila (queue), 3 instâncias

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ---------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| messages sent and applied                | ✓      | ✓      | ✓      | 2000 messages and 200 duplicates sent in 223 batches, 2000 applied                                                                                                 |
| instances running                        | ✓      | ✓      | ✓      | 3 instances, 0 exited                                                                                                                                              |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                    | ✓      | ✓      | ✓      | 50 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 50 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                | ✓      | ✓      | ✓      | 50 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 2050 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                         | ✓      | ✓      | ✓      | 322680 outbox rows, 0 unpublished                                                                                                                                  |
| outbox holds every event once            | ✓      | ✓      | ✓      | 4100 events for 2050 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied         | ✓      | ✓      | ✓      | 2000 transactions PROCESSED on 50 wallets                                                                                                                          |
| every message applied once               | ✓      | ✓      | ✓      | 2000 messages: 0 not processed in the inbox, 0 without exactly one transaction, 0 not PROCESSED                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 2000 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 50 wallets, 0 differ                                                                                                                                               |
| no message dead-lettered                 | ✓      | ✓      | ✓      | 0 more in the dead-letter queue than before the repetition, 0 in it; queue_messages_dead_lettered_total grew by 0                                                  |
| duplicate deliveries counted             | ✓      | ✓      | ✓      | 200 duplicates sent, 200 counted by duplicate_deliveries_total                                                                                                     |
| instance metrics read                    | ✓      | ✓      | ✓      | 3 instances scraped when the interval opened and once quiet after it; 6 gauge readings, 0 missing                                                                  |

### Conferências finais (banco inteiro)

| Conferência                              | Resultado | Detalhe                                                                                                                                                                |
| ---------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| quiet after the group of 1 instances     | ✓         |                                                                                                                                                                        |
| quiet after the group of 3 instances     | ✓         |                                                                                                                                                                        |
| balance equals ledger                    | ✓         | 1764 wallets, 0 differ                                                                                                                                                 |
| ledger chain unbroken                    | ✓         | 1764 wallets, 0 broken                                                                                                                                                 |
| one ledger entry per applied transaction | ✓         | 168635 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                   |
| no duplicated debit                      | ✓         | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                     |
| no negative balance                      | ✓         | 0 wallets went below zero                                                                                                                                              |
| double-entry books balanced              | ✓         | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                             |
| outbox published                         | ✓         | 330880 outbox rows, 0 unpublished                                                                                                                                      |
| outbox holds every event once            | ✓         | 330880 events for 168635 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓         | 0 deadlocks                                                                                                                                                            |
| no reference reversed twice              | ✓         | 5924 processed reversals, 0 references reversed more than once                                                                                                         |
| nothing left pending                     | ✓         | 0 transactions PENDING or PENDING_REFERENCE                                                                                                                            |
| inbox processed                          | ✓         | 12000 inbox messages, 0 not processed                                                                                                                                  |
