# Relatório do teste de carga

- **Execução:** `a8300cb8`
- **Início:** 2026-11-27T15:53:16.233Z
- **Fim:** 2026-11-27T16:02:03.720Z (duração: 527 s)
- **Código:** commit `e13f395`, árvore limpa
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
| Containers rodando na máquina      | 23                                                                                             |
| PostgreSQL                         | PostgreSQL 17.12 on x86_64-pc-linux-musl; max_connections 100                                  |
| MiniStack                          | 1.5.44                                                                                         |
| Bibliotecas                        | @nestjs/core 12.6.3, @mikro-orm/core 7.2.12, pg 8.23.1, @aws-sdk/client-sqs 3.1178.0           |
| Ida e volta ao banco               | 0,73 ms (mediana de `SELECT 1` a partir do gerador)                                            |
| Pool de conexões por instância     | 20 conexões; espera máxima por conexão 5000 ms                                                 |
| Transação                          | lock_timeout 5000 ms; statement_timeout 15000 ms; idle_in_transaction_session_timeout 30000 ms |
| Publisher da outbox                | lote de 10 eventos; pausa ociosa de 500 ms                                                     |
| Consumidor da fila                 | 10 mensagens por recebimento; espera longa de 5 s                                              |
| Nível de log das instâncias        | info                                                                                           |
| Tentativas de entrega antes da DLQ | 10                                                                                             |

Gerador de carga, instâncias da aplicação, PostgreSQL e MiniStack rodam na mesma máquina e disputam a mesma CPU. As instâncias são processos no host, não containers. O MiniStack emula o SQS: o que ele sustenta não diz nada sobre a AWS. A CPU do host e de cada instância em cada repetição está na seção do bloco.

## 3. Metodologia

**Parâmetros desta execução**

- Cenários: distinct, hot, mixed, queue.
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

| Bloco | Cenário  | Instâncias | Clientes | Repetições | Vazão (req/s; operações/s no mixed; msg/s na fila) | p50 (ms)               | p95 (ms)                  | p99 (ms)                  | Taxa de erro (%; na fila, fração não aplicada) | 503 (total) | LOCK_TIMEOUT (total) | Deadlocks (total, aprox.) | Outbox lag p99 (ms)                               | Esvaziamento da outbox (ms) | Corretude |
| ----- | -------- | ---------- | -------- | ---------- | -------------------------------------------------- | ---------------------- | ------------------------- | ------------------------- | ---------------------------------------------- | ----------- | -------------------- | ------------------------- | ------------------------------------------------- | --------------------------- | --------- |
| 1     | distinct | 1          | 1        | 3          | 69 (69–71)                                         | 14,10 (13,80–14,23)    | 17,25 (16,83–17,29)       | 19,49 (19,00–19,78)       | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 519 (518–523)                                     | 340 (330–510)               | ✓         |
| 2     | distinct | 1          | 32       | 3          | 416 (406–452)                                      | 76,77 (69,39–77,90)    | 93,53 (89,87–102,74)      | 108,48 (98,93–125,52)     | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 13376 (11858–13387) (inclui o limite do emulador) | 13579 (12039–13690)         | ✓         |
| 3     | hot      | 1          | 32       | 3          | 94 (88–97)                                         | 332,72 (328,52–367,31) | 400,41 (360,53–417,62)    | 407,37 (366,58–431,64)    | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 6348 (6253–6376)                                  | 1528 (1472–1579)            | ✓         |
| 4     | mixed    | 1          | 32       | 3          | 490 (468–535)                                      | 60,12 (51,99–63,32)    | 109,49 (109,24–110,68)    | 148,09 (142,59–201,23)    | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 8654 (7125–8736) (inclui o limite do emulador)    | 8827 (7227–8873)            | ✓         |
| 5     | queue    | 1          | —        | 3          | 218 (203–220)                                      | sem amostra            | sem amostra               | sem amostra               | 0,00 (0,00–0,00)                               | —           | 0                    | 0                         | 545 (544–561)                                     | 439 (373–507)               | ✓         |
| 6     | distinct | 3          | 64       | 3          | 1131 (1039–1150)                                   | 55,15 (54,37–59,91)    | 74,10 (70,50–79,60)       | 87,41 (84,88–91,29)       | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 50237 (39860–51806) (inclui o limite do emulador) | 51458 (40662–53068)         | ✓         |
| 7     | hot      | 3          | 64       | 3          | 90 (77–93)                                         | 661,07 (631,77–843,73) | 1306,99 (1237,53–1494,05) | 1707,88 (1525,41–1976,67) | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 499 (484–516)                                     | 1143 (804–1159)             | ✓         |
| 8     | mixed    | 3          | 64       | 3          | 992 (953–1039)                                     | 49,88 (47,55–50,39)    | 165,12 (162,18–179,21)    | 242,64 (236,99–304,09)    | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 10875 (7696–10889) (inclui o limite do emulador)  | 11275 (8054–11318)          | ✓         |
| 9     | queue    | 3          | —        | 3          | 372 (323–395)                                      | sem amostra            | sem amostra               | sem amostra               | 0,00 (0,00–0,00)                               | —           | 0                    | 0                         | 539 (518–557)                                     | 432 (421–449)               | ✓         |

Na fila, a vazão é de mensagens por segundo e não há latência de pedido nem 503: o tempo até aplicar fica na seção do bloco. As latências de blocos saturados incluem a fila dos clientes (laço fechado, seção 3).

## 5. Blocos

### Bloco 1: carteiras distintas (distinct), 1 instância, 1 cliente

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 69            | 14,23    | 17,25    | 19,78    | 35,64       | 551                            | 551                  | 1             | 0,00 %       | 3,7                             | 78                        |
| 2         | 8,0        | 69            | 14,10    | 17,29    | 19,49    | 40,70       | 555                            | 555                  | 1             | 0,00 %       | 1,7                             | 90                        |
| 3         | 8,0        | 71            | 13,80    | 16,83    | 19,00    | 46,75       | 565                            | 565                  | 1             | 0,00 %       | 3,1                             | 89                        |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 68, último 67, mínimo 67, máximo 70.
- Repetição 2 (8 segundos): primeiro segundo 65, último 68, mínimo 65, máximo 73.
- Repetição 3 (8 segundos): primeiro segundo 66, último 74, mínimo 66, máximo 74.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 551                                               | nenhum           |
| 2         | 200 × 555                                               | nenhum           |
| 3         | 200 × 565                                               | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-1 |
| --------- | ------------- | --------------- |
| 1         | 1055,8 / 33,0 | 45,2 / 1,4      |
| 2         | 1082,2 / 33,8 | 39,3 / 1,2      |
| 3         | 1110,9 / 34,7 | 35,0 / 1,1      |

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
| 1         | 551              | 1,31       | 0,18 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 2,5            | ≤ 2,5            |
| 2         | 555              | 1,28       | 0,18 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 2,5            | ≤ 2,5            |
| 3         | 565              | 1,20       | 0,00 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 2,5            | ≤ 2,5            |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 1100              | 271,00   | 495,00   | 523,00   | 527,00      | 340               | — (primeira do grupo)               | —          |
| 2         | 1110              | 276,00   | 496,00   | 518,00   | 528,00      | 330               | 17,0                                | —          |
| 3         | 1130              | 266,00   | 497,00   | 519,00   | 523,00      | 510               | 17,7                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 68                                        | 0,5                                                             |
| 2         | 66                                        | 0,5                                                             |
| 3         | 68                                        | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 1142                  | 1100                 | não comparável                     | não comparável   | não comparável   |
| 2         | 1114                  | 1110                 | não comparável                     | não comparável   | não comparável   |
| 3         | 1190                  | 1130                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 40 pendentes, mais antigo 0,3 s; 1 s → 10 pendentes, mais antigo 0,1 s; 2 s → 68 pendentes, mais antigo 0,5 s; 3 s → 42 pendentes, mais antigo 0,3 s; 4 s → 10 pendentes, mais antigo 0,1 s; 5 s → 68 pendentes, mais antigo 0,5 s; 6 s → 36 pendentes, mais antigo 0,3 s; 7 s → 6 pendentes, mais antigo 0,1 s; 8 s → 62 pendentes, mais antigo 0,4 s.
- Repetição 2 (9 leituras): 0 s → 2 pendentes, mais antigo 0,0 s; 1 s → 60 pendentes, mais antigo 0,4 s; 2 s → 32 pendentes, mais antigo 0,2 s; 3 s → 8 pendentes, mais antigo 0,1 s; 4 s → 64 pendentes, mais antigo 0,5 s; 5 s → 36 pendentes, mais antigo 0,3 s; 6 s → 10 pendentes, mais antigo 0,1 s; 7 s → 66 pendentes, mais antigo 0,5 s; 8 s → 38 pendentes, mais antigo 0,3 s.
- Repetição 3 (9 leituras): 0 s → 60 pendentes, mais antigo 0,4 s; 1 s → 34 pendentes, mais antigo 0,3 s; 2 s → 8 pendentes, mais antigo 0,1 s; 3 s → 66 pendentes, mais antigo 0,5 s; 4 s → 34 pendentes, mais antigo 0,2 s; 5 s → 6 pendentes, mais antigo 0,0 s; 6 s → 68 pendentes, mais antigo 0,4 s; 7 s → 38 pendentes, mais antigo 0,3 s; 8 s → 4 pendentes, mais antigo 0,0 s.

### Bloco 2: carteiras distintas (distinct), 1 instância, 32 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 406           | 77,90    | 102,74   | 125,52   | 145,84      | 3248                           | 3248                 | 32            | 0,00 %       | 7,9                             | 427                       |
| 2         | 8,0        | 416           | 76,77    | 89,87    | 98,93    | 115,16      | 3326                           | 3326                 | 32            | 0,00 %       | 7,0                             | 412                       |
| 3         | 8,0        | 452           | 69,39    | 93,53    | 108,48   | 135,46      | 3614                           | 3614                 | 32            | 0,00 %       | 9,0                             | 451                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 411, último 325, mínimo 325, máximo 446.
- Repetição 2 (8 segundos): primeiro segundo 416, último 411, mínimo 407, máximo 430.
- Repetição 3 (8 segundos): primeiro segundo 393, último 497, mínimo 376, máximo 505.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 3248                                              | nenhum           |
| 2         | 200 × 3326                                              | nenhum           |
| 3         | 200 × 3614                                              | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-1 |
| --------- | ------------- | --------------- |
| 1         | 1574,9 / 49,2 | 105,8 / 3,3     |
| 2         | 1596,6 / 49,9 | 104,2 / 3,3     |
| 3         | 1481,3 / 46,3 | 105,1 / 3,3     |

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
| 1         | 3248             | 4,46       | 24,57 %       | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 5              | ≤ 10             | ≤ 10             |
| 2         | 3326             | 4,28       | 15,78 %       | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 5              | ≤ 10             | ≤ 10             |
| 3         | 3613             | 4,01       | 12,46 %       | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 5              | ≤ 10             | ≤ 25             |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 6498              | 9227,00  | 11604,00 | 11858,00 | 11950,00    | 12039             | 17,6                                | inclui o limite do emulador |
| 2         | 6650              | 9921,00  | 13036,00 | 13376,00 | 13478,00    | 13579             | 37,5                                | inclui o limite do emulador |
| 3         | 7212              | 8954,00  | 12922,00 | 13387,00 | 13535,00    | 13690             | 39,5                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 1610 para 6616 na repetição 1; pendentes de 1584 para 6870 na repetição 2; pendentes de 1310 para 6974 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 6616                                      | 8,2                                                             |
| 2         | 6870                                      | 8,3                                                             |
| 3         | 6974                                      | 7,7                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 8096                  | 6498                 | não comparável                     | não comparável   | não comparável   |
| 2         | 8280                  | 6650                 | não comparável                     | não comparável   | não comparável   |
| 3         | 8564                  | 7212                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 1610 pendentes, mais antigo 2,0 s; 1 s → 2174 pendentes, mais antigo 2,7 s; 2 s → 2842 pendentes, mais antigo 3,4 s; 3 s → 3412 pendentes, mais antigo 4,2 s; 4 s → 4080 pendentes, mais antigo 5,0 s; 5 s → 4792 pendentes, mais antigo 5,8 s; 6 s → 5414 pendentes, mais antigo 6,5 s; 7 s → 6068 pendentes, mais antigo 7,3 s; 8 s → 6616 pendentes, mais antigo 8,2 s.
- Repetição 2 (9 leituras): 0 s → 1584 pendentes, mais antigo 1,9 s; 1 s → 2240 pendentes, mais antigo 2,7 s; 2 s → 2892 pendentes, mais antigo 3,5 s; 3 s → 3562 pendentes, mais antigo 4,3 s; 4 s → 4210 pendentes, mais antigo 5,1 s; 5 s → 4886 pendentes, mais antigo 5,9 s; 6 s → 5546 pendentes, mais antigo 6,7 s; 7 s → 6202 pendentes, mais antigo 7,5 s; 8 s → 6870 pendentes, mais antigo 8,3 s.
- Repetição 3 (9 leituras): 0 s → 1310 pendentes, mais antigo 1,8 s; 1 s → 1884 pendentes, mais antigo 2,5 s; 2 s → 2486 pendentes, mais antigo 3,3 s; 3 s → 3190 pendentes, mais antigo 4,0 s; 4 s → 3984 pendentes, mais antigo 4,7 s; 5 s → 4768 pendentes, mais antigo 5,5 s; 6 s → 5498 pendentes, mais antigo 6,2 s; 7 s → 6164 pendentes, mais antigo 6,9 s; 8 s → 6974 pendentes, mais antigo 7,7 s.

### Bloco 3: carteira quente (hot), 1 instância, 32 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 88            | 367,31   | 400,41   | 407,37   | 417,30      | 701                            | 701                  | 32            | 0,00 %       | 2,4                             | 100                       |
| 2         | 8,0        | 97            | 328,52   | 360,53   | 366,58   | 372,68      | 775                            | 775                  | 32            | 0,00 %       | 3,3                             | 115                       |
| 3         | 8,0        | 94            | 332,72   | 417,62   | 431,64   | 444,49      | 751                            | 751                  | 32            | 0,00 %       | 2,4                             | 112                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 93, último 86, mínimo 83, máximo 93.
- Repetição 2 (8 segundos): primeiro segundo 99, último 96, mínimo 94, máximo 100.
- Repetição 3 (8 segundos): primeiro segundo 80, último 96, mínimo 80, máximo 102.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 701                                               | nenhum           |
| 2         | 200 × 775                                               | nenhum           |
| 3         | 200 × 751                                               | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-1 |
| --------- | ------------- | --------------- |
| 1         | 1249,4 / 39,0 | 40,6 / 1,3      |
| 2         | 952,6 / 29,8  | 36,3 / 1,1      |
| 3         | 1059,3 / 33,1 | 40,9 / 1,3      |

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
| 1         | 728              | 214,14     | 100,00 %      | 99,04 %        | 0,00 %          | 0,00 %           | ≤ 250            | ≤ 250            | ≤ 250            |
| 2         | 802              | 193,99     | 100,00 %      | 99,00 %        | 0,00 %          | 0,00 %           | ≤ 250            | ≤ 250            | ≤ 250            |
| 3         | 776              | 200,16     | 100,00 %      | 98,97 %        | 0,00 %          | 0,00 %           | ≤ 250            | ≤ 250            | ≤ 500            |

Linha de base, sem disputa por construção (bloco 2, `distinct` com 1 instância e 32 clientes): repetição 1: média 4,46 ms, p99 ≤ 10 ms; repetição 2: média 4,28 ms, p99 ≤ 10 ms; repetição 3: média 4,01 ms, p99 ≤ 25 ms. O que passa disso é disputa pela trava.

Neste bloco todos os clientes disputam uma carteira. Parte da espera de um pedido é pela conexão do pool, que nenhuma métrica separa: a latência do cliente soma as duas esperas, e `wallet_lock_wait_seconds` enxerga só a da trava.

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 1402              | 4093,00  | 6066,00  | 6253,00  | 6303,00     | 1472              | 37,1                                | —          |
| 2         | 1550              | 4297,00  | 6208,00  | 6376,00  | 6419,00     | 1579              | 14,9                                | —          |
| 3         | 1502              | 4275,00  | 6193,00  | 6348,00  | 6391,00     | 1528              | 16,0                                | —          |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 210 para 1072 na repetição 1; pendentes de 268 para 1236 na repetição 2; pendentes de 268 para 1200 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 1072                                      | 6,2                                                             |
| 2         | 1236                                      | 6,4                                                             |
| 3         | 1200                                      | 6,3                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 1666                  | 1402                 | não comparável                     | não comparável   | não comparável   |
| 2         | 1882                  | 1550                 | não comparável                     | não comparável   | não comparável   |
| 3         | 1834                  | 1502                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 210 pendentes, mais antigo 1,1 s; 1 s → 326 pendentes, mais antigo 1,8 s; 2 s → 432 pendentes, mais antigo 2,4 s; 3 s → 536 pendentes, mais antigo 3,0 s; 4 s → 644 pendentes, mais antigo 3,7 s; 5 s → 752 pendentes, mais antigo 4,3 s; 6 s → 864 pendentes, mais antigo 5,0 s; 7 s → 970 pendentes, mais antigo 5,6 s; 8 s → 1072 pendentes, mais antigo 6,2 s.
- Repetição 2 (9 leituras): 0 s → 268 pendentes, mais antigo 1,4 s; 1 s → 388 pendentes, mais antigo 2,0 s; 2 s → 504 pendentes, mais antigo 2,6 s; 3 s → 632 pendentes, mais antigo 3,3 s; 4 s → 752 pendentes, mais antigo 3,8 s; 5 s → 874 pendentes, mais antigo 4,5 s; 6 s → 994 pendentes, mais antigo 5,1 s; 7 s → 1106 pendentes, mais antigo 5,7 s; 8 s → 1236 pendentes, mais antigo 6,4 s.
- Repetição 3 (9 leituras): 0 s → 268 pendentes, mais antigo 1,4 s; 1 s → 368 pendentes, mais antigo 2,1 s; 2 s → 494 pendentes, mais antigo 2,7 s; 3 s → 616 pendentes, mais antigo 3,3 s; 4 s → 726 pendentes, mais antigo 3,9 s; 5 s → 842 pendentes, mais antigo 4,5 s; 6 s → 958 pendentes, mais antigo 5,0 s; 7 s → 1078 pendentes, mais antigo 5,7 s; 8 s → 1200 pendentes, mais antigo 6,3 s.

### Bloco 4: mistura com replays, conflitos e reversão (mixed), 1 instância, 32 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (operações/s; um par disputado conta como uma operação) | Pedidos HTTP/s | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------------------------------------------------------- | -------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 468                                                           | 480            | 63,32    | 110,68   | 148,09   | 346,07      | 3747                           | 3747                 | 32            | 0,00 %       | 11,9                            | 508                       |
| 2         | 8,0        | 490                                                           | 502            | 60,12    | 109,24   | 142,59   | 253,64      | 3918                           | 3918                 | 32            | 0,00 %       | 11,7                            | 522                       |
| 3         | 8,0        | 535                                                           | 549            | 51,99    | 109,49   | 201,23   | 349,40      | 4283                           | 4283                 | 32            | 0,00 %       | 9,2                             | 558                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 469, último 488, mínimo 440, máximo 488.
- Repetição 2 (8 segundos): primeiro segundo 438, último 468, mínimo 428, máximo 542.
- Repetição 3 (8 segundos): primeiro segundo 597, último 639, mínimo 319, máximo 666.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código                                                                           |
| --------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 1         | 200 × 2961; 409 × 364; 422 × 422                        | IDEMPOTENCY_KEY_CONFLICT × 364; INSUFFICIENT_FUNDS × 307; REFERENCE_ALREADY_REVERSED × 115 |
| 2         | 200 × 3095; 409 × 381; 422 × 442                        | IDEMPOTENCY_KEY_CONFLICT × 381; INSUFFICIENT_FUNDS × 318; REFERENCE_ALREADY_REVERSED × 124 |
| 3         | 200 × 3354; 409 × 423; 422 × 506                        | IDEMPOTENCY_KEY_CONFLICT × 423; INSUFFICIENT_FUNDS × 369; REFERENCE_ALREADY_REVERSED × 137 |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-1 |
| --------- | ------------- | --------------- |
| 1         | 1275,1 / 39,8 | 102,2 / 3,2     |
| 2         | 1460,9 / 45,7 | 101,6 / 3,2     |
| 3         | 1649,0 / 51,5 | 96,8 / 3,0      |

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
| 1         | 3842             | 17,24      | 54,89 %       | 7,26 %         | 0,00 %          | 0,00 %           | ≤ 10             | ≤ 100            | ≤ 100            |
| 2         | 4020             | 15,97      | 53,81 %       | 6,57 %         | 0,00 %          | 0,00 %           | ≤ 10             | ≤ 100            | ≤ 100            |
| 3         | 4399             | 15,15      | 52,63 %       | 5,43 %         | 0,00 %          | 0,00 %           | ≤ 10             | ≤ 100            | ≤ 100            |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 5088              | 6797,00  | 7028,00  | 7125,00  | 7156,00     | 7227              | 17,8                                | inclui o limite do emulador |
| 2         | 5319              | 6861,00  | 8386,00  | 8654,00  | 8715,00     | 8827              | 26,5                                | inclui o limite do emulador |
| 3         | 5776              | 7720,00  | 8518,00  | 8736,00  | 8802,00     | 8873              | 31,1                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 968 para 4440 na repetição 1; pendentes de 1026 para 4667 na repetição 2; pendentes de 1146 para 5095 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 4440                                      | 7,0                                                             |
| 2         | 4667                                      | 6,9                                                             |
| 3         | 5095                                      | 7,2                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 6087                  | 5088                 | não comparável                     | não comparável   | não comparável   |
| 2         | 6394                  | 5319                 | não comparável                     | não comparável   | não comparável   |
| 3         | 6936                  | 5776                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 968 pendentes, mais antigo 1,6 s; 1 s → 1385 pendentes, mais antigo 2,2 s; 2 s → 1830 pendentes, mais antigo 2,9 s; 3 s → 2290 pendentes, mais antigo 3,6 s; 4 s → 2698 pendentes, mais antigo 4,3 s; 5 s → 3108 pendentes, mais antigo 4,9 s; 6 s → 3528 pendentes, mais antigo 5,6 s; 7 s → 3978 pendentes, mais antigo 6,3 s; 8 s → 4440 pendentes, mais antigo 7,0 s.
- Repetição 2 (9 leituras): 0 s → 1026 pendentes, mais antigo 1,5 s; 1 s → 1415 pendentes, mais antigo 2,3 s; 2 s → 1833 pendentes, mais antigo 3,0 s; 3 s → 2308 pendentes, mais antigo 3,7 s; 4 s → 2789 pendentes, mais antigo 4,4 s; 5 s → 3314 pendentes, mais antigo 5,0 s; 6 s → 3760 pendentes, mais antigo 5,7 s; 7 s → 4233 pendentes, mais antigo 6,3 s; 8 s → 4667 pendentes, mais antigo 6,9 s.
- Repetição 3 (9 leituras): 0 s → 1146 pendentes, mais antigo 1,4 s; 1 s → 1672 pendentes, mais antigo 2,1 s; 2 s → 2309 pendentes, mais antigo 2,8 s; 3 s → 2908 pendentes, mais antigo 3,5 s; 4 s → 3400 pendentes, mais antigo 4,2 s; 5 s → 3690 pendentes, mais antigo 5,0 s; 6 s → 3987 pendentes, mais antigo 5,8 s; 7 s → 4509 pendentes, mais antigo 6,5 s; 8 s → 5095 pendentes, mais antigo 7,2 s.

### Bloco 5: entrada pela fila (queue), 1 instância

#### Repetições

| Repetição | Duração (s) | Vazão (msg/s) | Fração não aplicada | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ----------- | ------------- | ------------------- | ------------------------------- | ------------------------- |
| 1         | 9,1         | 220           | 0,00 %              | 5,6                             | 292                       |
| 2         | 9,2         | 218           | 0,00 %              | 4,9                             | 275                       |
| 3         | 9,8         | 203           | 0,00 %              | 4,9                             | 255                       |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-1 |
| --------- | ------------- | --------------- |
| 1         | 1322,2 / 41,3 | 81,4 / 2,5      |
| 2         | 1261,7 / 39,4 | 71,3 / 2,2      |
| 3         | 1184,6 / 37,0 | 61,8 / 1,9      |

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
| 1         | 2000             | 2,03       | 1,25 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 10             |
| 2         | 2000             | 1,77       | 0,55 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 5              |
| 3         | 2000             | 1,72       | 0,55 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 5              |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai da última mensagem aplicada até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 4000              | 346,00   | 524,00   | 545,00   | 553,00      | 373               | 28,9                                | —          |
| 2         | 4000              | 306,00   | 522,00   | 544,00   | 564,00      | 507               | 18,8                                | —          |
| 3         | 4000              | 321,00   | 535,00   | 561,00   | 577,00      | 439               | 24,0                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 272                                       | 0,5                                                             |
| 2         | 292                                       | 0,6                                                             |
| 3         | 270                                       | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |
| 2         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |
| 3         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo, do primeiro envio até a quietude):

- Repetição 1 (10 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 22 pendentes, mais antigo 0,1 s; 2 s → 156 pendentes, mais antigo 0,3 s; 3 s → 272 pendentes, mais antigo 0,5 s; 4 s → 18 pendentes, mais antigo 0,0 s; 5 s → 162 pendentes, mais antigo 0,4 s; 6 s → 164 pendentes, mais antigo 0,3 s; 7 s → 142 pendentes, mais antigo 0,4 s; 8 s → 30 pendentes, mais antigo 0,1 s; 9 s → 210 pendentes, mais antigo 0,5 s.
- Repetição 2 (11 leituras, 10 mostradas): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 50 pendentes, mais antigo 0,3 s; 2 s → 262 pendentes, mais antigo 0,6 s; 3 s → 18 pendentes, mais antigo 0,0 s; 4 s → 122 pendentes, mais antigo 0,3 s; 6 s → 62 pendentes, mais antigo 0,1 s; 7 s → 264 pendentes, mais antigo 0,5 s; 8 s → 120 pendentes, mais antigo 0,3 s; 9 s → 24 pendentes, mais antigo 0,1 s; 10 s → 0 pendentes, mais antigo 0,0 s.
- Repetição 3 (11 leituras, 10 mostradas): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 44 pendentes, mais antigo 0,4 s; 2 s → 18 pendentes, mais antigo 0,2 s; 3 s → 250 pendentes, mais antigo 0,5 s; 4 s → 146 pendentes, mais antigo 0,2 s; 6 s → 242 pendentes, mais antigo 0,5 s; 7 s → 58 pendentes, mais antigo 0,2 s; 8 s → 270 pendentes, mais antigo 0,5 s; 9 s → 166 pendentes, mais antigo 0,4 s; 10 s → 70 pendentes, mais antigo 0,1 s.

#### Fila

| Repetição | Mensagens enviadas | Duplicatas enviadas | Entregas duplicadas vistas (`duplicate_deliveries_total`) | Mensagens na DLQ | Retentativas (informativo) | Envio (ms) | Do último envio à última aplicada (ms) |
| --------- | ------------------ | ------------------- | --------------------------------------------------------- | ---------------- | -------------------------- | ---------- | -------------------------------------- |
| 1         | 2000               | 200                 | 200                                                       | 0                | 0                          | 479        | 8608                                   |
| 2         | 2000               | 200                 | 200                                                       | 0                | 0                          | 1169       | 8000                                   |
| 3         | 2000               | 200                 | 200                                                       | 0                | 0                          | 1924       | 7918                                   |

As retentativas de entrega são informativas: registradas, não conferidas. O tempo até aplicar (relógio do host: instante de `processed_at` da inbox menos o envio do lote) é sobretudo tempo em fila, porque a fila é despejada de uma vez. O tratamento por mensagem vem do histograma `queue_message_handling_seconds` e é aproximado pelas faixas.

| Repetição | Mensagens com tempo | Tempo até aplicar p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Tratamento por mensagem, média (ms) | p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | ------------------- | -------------------------- | -------- | -------- | ----------- | ----------------------------------- | ---------------- | ---------------- | ---------------- |
| 1         | 2000                | 4371,00                    | 8218,00  | 8571,00  | 8639,00     | 27,36                               | ≤ 50             | ≤ 50             | ≤ 50             |
| 2         | 2000                | 4531,00                    | 7730,00  | 8005,00  | 8062,00     | 26,76                               | ≤ 50             | ≤ 50             | ≤ 100            |
| 3         | 2000                | 4693,00                    | 7702,00  | 7959,00  | 8015,00     | 27,30                               | ≤ 50             | ≤ 50             | ≤ 100            |

### Bloco 6: carteiras distintas (distinct), 3 instâncias, 64 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 1039          | 59,91    | 79,60    | 91,29    | 121,18      | 8310                           | 8310                 | 64            | 0,00 %       | 17,6                            | 1092                      |
| 2         | 8,0        | 1150          | 54,37    | 70,50    | 84,88    | 110,47      | 9202                           | 9202                 | 64            | 0,00 %       | 18,4                            | 1215                      |
| 3         | 8,0        | 1131          | 55,15    | 74,10    | 87,41    | 152,93      | 9051                           | 9051                 | 64            | 0,00 %       | 18,8                            | 1218                      |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 1012, último 1145, mínimo 855, máximo 1145.
- Repetição 2 (8 segundos): primeiro segundo 1073, último 1183, mínimo 1073, máximo 1193.
- Repetição 3 (8 segundos): primeiro segundo 1140, último 932, mínimo 932, máximo 1194.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 8310                                              | nenhum           |
| 2         | 200 × 9202                                              | nenhum           |
| 3         | 200 × 9051                                              | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------- | --------------- | --------------- | --------------- |
| 1         | 2312,2 / 72,3 | 115,1 / 3,6     | 111,7 / 3,5     | 112,1 / 3,5     |
| 2         | 2232,9 / 69,8 | 99,8 / 3,1      | 100,3 / 3,1     | 99,6 / 3,1      |
| 3         | 2317,7 / 72,4 | 91,3 / 2,9      | 93,6 / 2,9      | 102,4 / 3,2     |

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
| 1         | 8251             | 5,01       | 40,94 %       | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 5              | ≤ 10             | ≤ 25             |
| 2         | 9183             | 4,47       | 23,69 %       | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 5              | ≤ 10             | ≤ 10             |
| 3         | 8997             | 4,54       | 26,71 %       | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 5              | ≤ 10             | ≤ 25             |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 16630             | 15160,00 | 37225,00 | 39860,00 | 40560,00    | 40662             | — (primeira do grupo)               | inclui o limite do emulador |
| 2         | 18390             | 18477,00 | 47789,00 | 51806,00 | 52808,00    | 53068             | 60,4                                | inclui o limite do emulador |
| 3         | 18136             | 17752,00 | 46279,00 | 50237,00 | 51197,00    | 51458             | 65,3                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 3236 para 15452 na repetição 1; pendentes de 3592 para 17116 na repetição 2; pendentes de 3250 para 16750 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 15452                                     | 7,4                                                             |
| 2         | 17116                                     | 7,4                                                             |
| 3         | 16750                                     | 7,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 19850                 | 16630                | não comparável                     | não comparável   | não comparável   |
| 2         | 22028                 | 18390                | não comparável                     | não comparável   | não comparável   |
| 3         | 21390                 | 18136                | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 3236 pendentes, mais antigo 1,6 s; 1 s → 4572 pendentes, mais antigo 2,2 s; 2 s → 6070 pendentes, mais antigo 2,9 s; 3 s → 7418 pendentes, mais antigo 3,7 s; 4 s → 8690 pendentes, mais antigo 4,5 s; 5 s → 10282 pendentes, mais antigo 5,2 s; 6 s → 11900 pendentes, mais antigo 5,9 s; 7 s → 13646 pendentes, mais antigo 6,7 s; 8 s → 15452 pendentes, mais antigo 7,4 s.
- Repetição 2 (9 leituras): 0 s → 3592 pendentes, mais antigo 1,6 s; 1 s → 5058 pendentes, mais antigo 2,3 s; 2 s → 6640 pendentes, mais antigo 3,0 s; 3 s → 8380 pendentes, mais antigo 3,7 s; 4 s → 10050 pendentes, mais antigo 4,4 s; 5 s → 11820 pendentes, mais antigo 5,2 s; 6 s → 13484 pendentes, mais antigo 5,9 s; 7 s → 15232 pendentes, mais antigo 6,7 s; 8 s → 17116 pendentes, mais antigo 7,4 s.
- Repetição 3 (9 leituras): 0 s → 3250 pendentes, mais antigo 1,4 s; 1 s → 4816 pendentes, mais antigo 2,1 s; 2 s → 6440 pendentes, mais antigo 2,8 s; 3 s → 8142 pendentes, mais antigo 3,6 s; 4 s → 9894 pendentes, mais antigo 4,3 s; 5 s → 11654 pendentes, mais antigo 5,0 s; 6 s → 13470 pendentes, mais antigo 5,8 s; 7 s → 15236 pendentes, mais antigo 6,6 s; 8 s → 16750 pendentes, mais antigo 7,5 s.

### Bloco 7: carteira quente (hot), 3 instâncias, 64 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 90            | 661,07   | 1306,99  | 1707,88  | 2237,32     | 716                            | 716                  | 64            | 0,00 %       | 3,3                             | 113                       |
| 2         | 8,0        | 93            | 631,77   | 1237,53  | 1525,41  | 2369,53     | 743                            | 743                  | 64            | 0,00 %       | 3,3                             | 119                       |
| 3         | 8,0        | 77            | 843,73   | 1494,05  | 1976,67  | 2566,99     | 619                            | 619                  | 64            | 0,00 %       | 2,9                             | 101                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 88, último 89, mínimo 78, máximo 95.
- Repetição 2 (8 segundos): primeiro segundo 94, último 90, mínimo 90, máximo 96.
- Repetição 3 (8 segundos): primeiro segundo 74, último 89, mínimo 70, máximo 89.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 716                                               | nenhum           |
| 2         | 200 × 743                                               | nenhum           |
| 3         | 200 × 619                                               | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------- | --------------- | --------------- | --------------- |
| 1         | 1274,4 / 39,8 | 14,0 / 0,4      | 16,1 / 0,5      | 14,2 / 0,4      |
| 2         | 1140,4 / 35,6 | 16,9 / 0,5      | 12,7 / 0,4      | 13,8 / 0,4      |
| 3         | 1174,8 / 36,7 | 12,9 / 0,4      | 14,1 / 0,4      | 15,8 / 0,5      |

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
| 1         | 775              | 666,08     | 100,00 %      | 95,61 %        | 82,32 %         | 0,00 %           | ≤ 1000           | ≤ 2500           | ≤ 2500           |
| 2         | 803              | 639,61     | 99,88 %       | 96,39 %        | 74,22 %         | 0,25 %           | ≤ 1000           | ≤ 2500           | ≤ 2500           |
| 3         | 679              | 766,52     | 99,41 %       | 88,22 %        | 83,06 %         | 0,15 %           | ≤ 1000           | ≤ 2500           | ≤ 2500           |

Linha de base, sem disputa por construção (bloco 6, `distinct` com 3 instâncias e 64 clientes): repetição 1: média 5,01 ms, p99 ≤ 25 ms; repetição 2: média 4,47 ms, p99 ≤ 10 ms; repetição 3: média 4,54 ms, p99 ≤ 25 ms. O que passa disso é disputa pela trava.

Neste bloco todos os clientes disputam uma carteira. Parte da espera de um pedido é pela conexão do pool, que nenhuma métrica separa: a latência do cliente soma as duas esperas, e `wallet_lock_wait_seconds` enxerga só a da trava.

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 1432              | 157,00   | 437,00   | 484,00   | 518,00      | 1159              | 69,3                                | —          |
| 2         | 1486              | 144,00   | 472,00   | 516,00   | 559,00      | 804               | 17,3                                | —          |
| 3         | 1238              | 228,00   | 465,00   | 499,00   | 525,00      | 1143              | 17,3                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 72                                        | 0,4                                                             |
| 2         | 62                                        | 0,3                                                             |
| 3         | 60                                        | 0,4                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 1574                  | 1432                 | não comparável                     | não comparável   | não comparável   |
| 2         | 1614                  | 1486                 | não comparável                     | não comparável   | não comparável   |
| 3         | 1402                  | 1238                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 16 pendentes, mais antigo 0,1 s; 1 s → 50 pendentes, mais antigo 0,3 s; 2 s → 56 pendentes, mais antigo 0,3 s; 3 s → 6 pendentes, mais antigo 0,0 s; 4 s → 10 pendentes, mais antigo 0,1 s; 5 s → 18 pendentes, mais antigo 0,1 s; 6 s → 72 pendentes, mais antigo 0,4 s; 7 s → 46 pendentes, mais antigo 0,3 s; 8 s → 46 pendentes, mais antigo 0,3 s.
- Repetição 2 (9 leituras): 0 s → 20 pendentes, mais antigo 0,1 s; 1 s → 4 pendentes, mais antigo 0,0 s; 2 s → 4 pendentes, mais antigo 0,0 s; 3 s → 62 pendentes, mais antigo 0,3 s; 4 s → 18 pendentes, mais antigo 0,1 s; 5 s → 10 pendentes, mais antigo 0,1 s; 6 s → 26 pendentes, mais antigo 0,1 s; 7 s → 4 pendentes, mais antigo 0,0 s; 8 s → 20 pendentes, mais antigo 0,1 s.
- Repetição 3 (9 leituras): 0 s → 38 pendentes, mais antigo 0,2 s; 1 s → 60 pendentes, mais antigo 0,4 s; 2 s → 40 pendentes, mais antigo 0,3 s; 3 s → 2 pendentes, mais antigo 0,0 s; 4 s → 6 pendentes, mais antigo 0,0 s; 5 s → 10 pendentes, mais antigo 0,1 s; 6 s → 4 pendentes, mais antigo 0,0 s; 7 s → 2 pendentes, mais antigo 0,0 s; 8 s → 8 pendentes, mais antigo 0,1 s.

### Bloco 8: mistura com replays, conflitos e reversão (mixed), 3 instâncias, 64 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (operações/s; um par disputado conta como uma operação) | Pedidos HTTP/s | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------------------------------------------------------- | -------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 953                                                           | 979            | 50,39    | 179,21   | 304,09   | 483,34      | 7623                           | 7623                 | 64            | 0,00 %       | 25,6                            | 1112                      |
| 2         | 8,0        | 992                                                           | 1019           | 49,88    | 165,12   | 236,99   | 396,47      | 7938                           | 7938                 | 64            | 0,00 %       | 20,1                            | 1140                      |
| 3         | 8,0        | 1039                                                          | 1067           | 47,55    | 162,18   | 242,64   | 421,68      | 8313                           | 8313                 | 64            | 0,00 %       | 25,6                            | 1200                      |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 869, último 989, mínimo 805, máximo 1013.
- Repetição 2 (8 segundos): primeiro segundo 968, último 1027, mínimo 957, máximo 1028.
- Repetição 3 (8 segundos): primeiro segundo 1056, último 1092, mínimo 999, máximo 1092.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código                                                                           |
| --------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 1         | 200 × 5709; 409 × 755; 422 × 1159                       | IDEMPOTENCY_KEY_CONFLICT × 755; INSUFFICIENT_FUNDS × 898; REFERENCE_ALREADY_REVERSED × 261 |
| 2         | 200 × 5991; 409 × 807; 422 × 1140                       | IDEMPOTENCY_KEY_CONFLICT × 807; INSUFFICIENT_FUNDS × 873; REFERENCE_ALREADY_REVERSED × 267 |
| 3         | 200 × 6292; 409 × 839; 422 × 1182                       | IDEMPOTENCY_KEY_CONFLICT × 839; INSUFFICIENT_FUNDS × 903; REFERENCE_ALREADY_REVERSED × 279 |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------- | --------------- | --------------- | --------------- |
| 1         | 2140,6 / 66,9 | 90,1 / 2,8      | 89,1 / 2,8      | 88,5 / 2,8      |
| 2         | 2023,0 / 63,2 | 88,9 / 2,8      | 94,6 / 3,0      | 96,4 / 3,0      |
| 3         | 2052,9 / 64,2 | 88,3 / 2,8      | 90,7 / 2,8      | 87,2 / 2,7      |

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
| 1         | 7837             | 41,13      | 78,44 %       | 24,70 %        | 0,00 %          | 0,00 %           | ≤ 25             | ≤ 250            | ≤ 500            |
| 2         | 8157             | 38,94      | 77,99 %       | 25,77 %        | 0,00 %          | 0,00 %           | ≤ 25             | ≤ 250            | ≤ 250            |
| 3         | 8533             | 37,38      | 78,07 %       | 23,39 %        | 0,00 %          | 0,00 %           | ≤ 25             | ≤ 250            | ≤ 250            |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 10144             | 3091,00  | 7061,00  | 7696,00  | 7835,00     | 8054              | 14,5                                | inclui o limite do emulador |
| 2         | 10548             | 4253,00  | 9993,00  | 10875,00 | 11083,00    | 11275             | 40,0                                | inclui o limite do emulador |
| 3         | 11051             | 4601,00  | 10118,00 | 10889,00 | 11097,00    | 11318             | 44,4                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 228 para 4619 na repetição 1; pendentes de 677 para 5447 na repetição 2; pendentes de 648 para 5951 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 4619                                      | 3,5                                                             |
| 2         | 5447                                      | 4,1                                                             |
| 3         | 5951                                      | 4,4                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 10402                 | 10144                | não comparável                     | não comparável   | não comparável   |
| 2         | 11228                 | 10548                | não comparável                     | não comparável   | não comparável   |
| 3         | 11711                 | 11051                | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 228 pendentes, mais antigo 0,2 s; 1 s → 453 pendentes, mais antigo 0,4 s; 2 s → 780 pendentes, mais antigo 0,8 s; 3 s → 1201 pendentes, mais antigo 0,9 s; 4 s → 1779 pendentes, mais antigo 1,3 s; 5 s → 2463 pendentes, mais antigo 1,8 s; 6 s → 3082 pendentes, mais antigo 2,4 s; 7 s → 3843 pendentes, mais antigo 3,0 s; 8 s → 4619 pendentes, mais antigo 3,5 s.
- Repetição 2 (9 leituras): 0 s → 677 pendentes, mais antigo 0,5 s; 1 s → 918 pendentes, mais antigo 0,7 s; 2 s → 1275 pendentes, mais antigo 1,0 s; 3 s → 1714 pendentes, mais antigo 1,3 s; 4 s → 2314 pendentes, mais antigo 1,8 s; 5 s → 3015 pendentes, mais antigo 2,3 s; 6 s → 3724 pendentes, mais antigo 2,8 s; 7 s → 4488 pendentes, mais antigo 3,4 s; 8 s → 5447 pendentes, mais antigo 4,1 s.
- Repetição 3 (9 leituras): 0 s → 648 pendentes, mais antigo 0,5 s; 1 s → 989 pendentes, mais antigo 0,7 s; 2 s → 1473 pendentes, mais antigo 1,1 s; 3 s → 1973 pendentes, mais antigo 1,4 s; 4 s → 2635 pendentes, mais antigo 1,9 s; 5 s → 3420 pendentes, mais antigo 2,5 s; 6 s → 4185 pendentes, mais antigo 3,1 s; 7 s → 5030 pendentes, mais antigo 3,7 s; 8 s → 5951 pendentes, mais antigo 4,4 s.

### Bloco 9: entrada pela fila (queue), 3 instâncias

#### Repetições

| Repetição | Duração (s) | Vazão (msg/s) | Fração não aplicada | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ----------- | ------------- | ------------------- | ------------------------------- | ------------------------- |
| 1         | 5,1         | 395           | 0,00 %              | 10,3                            | 455                       |
| 2         | 5,4         | 372           | 0,00 %              | 7,5                             | 440                       |
| 3         | 6,2         | 323           | 0,00 %              | 6,5                             | 377                       |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------- | --------------- | --------------- | --------------- |
| 1         | 1739,7 / 54,4 | 53,8 / 1,7      | 59,8 / 1,9      | 54,7 / 1,7      |
| 2         | 1639,9 / 51,2 | 43,7 / 1,4      | 43,1 / 1,3      | 48,0 / 1,5      |
| 3         | 1496,2 / 46,8 | 40,2 / 1,3      | 45,2 / 1,4      | 49,9 / 1,6      |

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
| 1         | 2000             | 2,33       | 2,15 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 10             |
| 2         | 2000             | 2,01       | 1,05 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 10             |
| 3         | 2000             | 2,11       | 1,30 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 10             |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai da última mensagem aplicada até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 4000              | 248,00   | 499,00   | 539,00   | 548,00      | 449               | 41,0                                | —          |
| 2         | 4000              | 244,00   | 501,00   | 518,00   | 532,00      | 421               | 18,5                                | —          |
| 3         | 4000              | 300,00   | 543,00   | 557,00   | 566,00      | 432               | 21,6                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 584                                       | 0,5                                                             |
| 2         | 602                                       | 0,5                                                             |
| 3         | 408                                       | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |
| 2         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |
| 3         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo, do primeiro envio até a quietude):

- Repetição 1 (6 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 222 pendentes, mais antigo 0,5 s; 2 s → 584 pendentes, mais antigo 0,5 s; 3 s → 80 pendentes, mais antigo 0,1 s; 4 s → 98 pendentes, mais antigo 0,2 s; 5 s → 208 pendentes, mais antigo 0,3 s.
- Repetição 2 (7 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 90 pendentes, mais antigo 0,3 s; 2 s → 264 pendentes, mais antigo 0,4 s; 3 s → 602 pendentes, mais antigo 0,5 s; 4 s → 198 pendentes, mais antigo 0,3 s; 5 s → 196 pendentes, mais antigo 0,2 s; 6 s → 0 pendentes, mais antigo 0,0 s.
- Repetição 3 (8 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 14 pendentes, mais antigo 0,2 s; 2 s → 48 pendentes, mais antigo 0,2 s; 3 s → 118 pendentes, mais antigo 0,1 s; 4 s → 288 pendentes, mais antigo 0,2 s; 5 s → 408 pendentes, mais antigo 0,5 s; 6 s → 80 pendentes, mais antigo 0,1 s; 7 s → 0 pendentes, mais antigo 0,0 s.

#### Fila

| Repetição | Mensagens enviadas | Duplicatas enviadas | Entregas duplicadas vistas (`duplicate_deliveries_total`) | Mensagens na DLQ | Retentativas (informativo) | Envio (ms) | Do último envio à última aplicada (ms) |
| --------- | ------------------ | ------------------- | --------------------------------------------------------- | ---------------- | -------------------------- | ---------- | -------------------------------------- |
| 1         | 2000               | 200                 | 200                                                       | 0                | 0                          | 851        | 4211                                   |
| 2         | 2000               | 200                 | 200                                                       | 0                | 0                          | 1456       | 3916                                   |
| 3         | 2000               | 200                 | 200                                                       | 0                | 0                          | 2424       | 3777                                   |

As retentativas de entrega são informativas: registradas, não conferidas. O tempo até aplicar (relógio do host: instante de `processed_at` da inbox menos o envio do lote) é sobretudo tempo em fila, porque a fila é despejada de uma vez. O tratamento por mensagem vem do histograma `queue_message_handling_seconds` e é aproximado pelas faixas.

| Repetição | Mensagens com tempo | Tempo até aplicar p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Tratamento por mensagem, média (ms) | p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | ------------------- | -------------------------- | -------- | -------- | ----------- | ----------------------------------- | ---------------- | ---------------- | ---------------- |
| 1         | 2000                | 2524,00                    | 4077,00  | 4257,00  | 4274,00     | 39,94                               | ≤ 50             | ≤ 100            | ≤ 100            |
| 2         | 2000                | 2360,00                    | 3768,00  | 3940,00  | 3990,00     | 39,71                               | ≤ 50             | ≤ 100            | ≤ 100            |
| 3         | 2000                | 2963,00                    | 3849,00  | 3873,00  | 3891,00     | 43,91                               | ≤ 50             | ≤ 250            | ≤ 250            |

## 6. Corretude

✓ a conferência passou; ✗ falhou; — não rodou nessa repetição (o bloco não chegou lá). O detalhe traz só contagens e ids de carteira, nunca valores; "not exercised" quer dizer que a conferência não teve nenhum caso para olhar, e isso é falha.

Nenhuma falha.

### Bloco 1: carteiras distintas (distinct), 1 instância, 1 cliente

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                    |
| ---------------------------------------- | ------ | ------ | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| requests in the window                   | ✓      | ✓      | ✓      | 551 started in the window (latency and outcomes), 551 finished in it (throughput), 1 in flight at its end, 683 sent                                               |
| requests answered as expected            | ✓      | ✓      | ✓      | 551 of 551 requests started in the window had the success their operation expects; at least 50% required                                                          |
| instances running                        | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                             |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                   |
| balance equals ledger                    | ✓      | ✓      | ✓      | 4 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 4 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                | ✓      | ✓      | ✓      | 4 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 687 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                         |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                        |
| outbox published                         | ✓      | ✓      | ✓      | 1374 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once            | ✓      | ✓      | ✓      | 1374 events for 687 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                       |
| at least one transaction applied         | ✓      | ✓      | ✓      | 683 transactions PROCESSED on 4 wallets                                                                                                                           |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                         |
| answers as their operation expects       | ✓      | ✓      | ✓      | 683 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database               | ✓      | ✓      | ✓      | 683 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 683 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 4 wallets, 0 differ                                                                                                                                               |
| instance metrics read                    | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                 |

### Bloco 2: carteiras distintas (distinct), 1 instância, 32 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ---------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                   | ✓      | ✓      | ✓      | 3248 started in the window (latency and outcomes), 3248 finished in it (throughput), 32 in flight at its end, 4105 sent                                            |
| requests answered as expected            | ✓      | ✓      | ✓      | 3248 of 3248 requests started in the window had the success their operation expects; at least 50% required                                                         |
| instances running                        | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                              |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                    | ✓      | ✓      | ✓      | 128 wallets, 0 differ                                                                                                                                              |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 128 wallets, 0 broken                                                                                                                                              |
| reconciliation consistent                | ✓      | ✓      | ✓      | 128 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                      |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 4233 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                         | ✓      | ✓      | ✓      | 12636 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once            | ✓      | ✓      | ✓      | 8466 events for 4233 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied         | ✓      | ✓      | ✓      | 4105 transactions PROCESSED on 128 wallets                                                                                                                         |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers as their operation expects       | ✓      | ✓      | ✓      | 4105 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database               | ✓      | ✓      | ✓      | 4105 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 4105 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 128 wallets, 0 differ                                                                                                                                              |
| instance metrics read                    | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 3: carteira quente (hot), 1 instância, 32 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                    |
| ---------------------------------------- | ------ | ------ | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| requests in the window                   | ✓      | ✓      | ✓      | 701 started in the window (latency and outcomes), 701 finished in it (throughput), 32 in flight at its end, 892 sent                                              |
| requests answered as expected            | ✓      | ✓      | ✓      | 701 of 701 requests started in the window had the success their operation expects; at least 50% required                                                          |
| instances running                        | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                             |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                   |
| balance equals ledger                    | ✓      | ✓      | ✓      | 1 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 1 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                | ✓      | ✓      | ✓      | 1 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 893 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                         |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                        |
| outbox published                         | ✓      | ✓      | ✓      | 32076 outbox rows, 0 unpublished                                                                                                                                  |
| outbox holds every event once            | ✓      | ✓      | ✓      | 1786 events for 893 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                       |
| at least one transaction applied         | ✓      | ✓      | ✓      | 892 transactions PROCESSED on 1 wallets                                                                                                                           |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                         |
| answers as their operation expects       | ✓      | ✓      | ✓      | 892 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database               | ✓      | ✓      | ✓      | 892 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 892 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 1 wallets, 0 differ                                                                                                                                               |
| instance metrics read                    | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                 |

### Bloco 4: mistura com replays, conflitos e reversão (mixed), 1 instância, 32 clientes

| Conferência                                          | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ---------------------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                               | ✓      | ✓      | ✓      | 3747 started in the window (latency and outcomes), 3747 finished in it (throughput), 32 in flight at its end, 4637 sent                                            |
| requests answered as expected                        | ✓      | ✓      | ✓      | 3747 of 3747 requests started in the window had the success their operation expects; at least 50% required                                                         |
| instances running                                    | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                              |
| quiet after the load                                 | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                                | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                                | ✓      | ✓      | ✓      | 16 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                            | ✓      | ✓      | ✓      | 16 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction             | ✓      | ✓      | ✓      | 3411 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                                  | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                                  | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced                          | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                                     | ✓      | ✓      | ✓      | 42459 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once                        | ✓      | ✓      | ✓      | 6427 events for 3411 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                                          | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied                     | ✓      | ✓      | ✓      | 3000 transactions PROCESSED on 16 wallets                                                                                                                          |
| unknown outcomes resolved                            | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers match the database                           | ✓      | ✓      | ✓      | 3395 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send               | ✓      | ✓      | ✓      | 3395 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums                     | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                               |
| answers as their operation expects                   | ✓      | ✓      | ✓      | 3147 new transactions settled, 0 unlike their kind expects; 0 first answers marked as replays                                                                      |
| replays return the original                          | ✓      | ✓      | ✓      | 913 replays compared, 0 differ, 0 without an answer                                                                                                                |
| key conflicts applied nothing                        | ✓      | ✓      | ✓      | 453 conflicts, 0 not answered 409 IDEMPOTENCY_KEY_CONFLICT, 0 without an answer; 0 keys no longer holding the original transaction                                 |
| contested refunds: one applied, one already reversed | ✓      | ✓      | ✓      | 124 refunds sent twice at once: 124 with one applied and one rejected as already reversed, 0 otherwise, 0 with a request never stored, 0 unresolved                |
| no reference reversed twice                          | ✓      | ✓      | ✓      | 443 processed reversals, 0 references reversed more than once                                                                                                      |
| instance metrics read                                | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 5: entrada pela fila (queue), 1 instância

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
| outbox published                         | ✓      | ✓      | ✓      | 60719 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once            | ✓      | ✓      | ✓      | 4100 events for 2050 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied         | ✓      | ✓      | ✓      | 2000 transactions PROCESSED on 50 wallets                                                                                                                          |
| every message applied once               | ✓      | ✓      | ✓      | 2000 messages: 0 not processed in the inbox, 0 without exactly one transaction, 0 not PROCESSED                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 2000 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 50 wallets, 0 differ                                                                                                                                               |
| no message dead-lettered                 | ✓      | ✓      | ✓      | 0 more in the dead-letter queue than before the repetition, 0 in it; queue_messages_dead_lettered_total grew by 0                                                  |
| duplicate deliveries counted             | ✓      | ✓      | ✓      | 200 duplicates sent, 200 counted by duplicate_deliveries_total                                                                                                     |
| instance metrics read                    | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 10 gauge readings, 0 missing                                                                 |

### Bloco 6: carteiras distintas (distinct), 3 instâncias, 64 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                       |
| ---------------------------------------- | ------ | ------ | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| requests in the window                   | ✓      | ✓      | ✓      | 8310 started in the window (latency and outcomes), 8310 finished in it (throughput), 64 in flight at its end, 10294 sent                                             |
| requests answered as expected            | ✓      | ✓      | ✓      | 8310 of 8310 requests started in the window had the success their operation expects; at least 50% required                                                           |
| instances running                        | ✓      | ✓      | ✓      | 3 instances, 0 exited                                                                                                                                                |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                      |
| balance equals ledger                    | ✓      | ✓      | ✓      | 256 wallets, 0 differ                                                                                                                                                |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 256 wallets, 0 broken                                                                                                                                                |
| reconciliation consistent                | ✓      | ✓      | ✓      | 256 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                        |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 10550 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                  |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                   |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                            |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                           |
| outbox published                         | ✓      | ✓      | ✓      | 90019 outbox rows, 0 unpublished                                                                                                                                     |
| outbox holds every event once            | ✓      | ✓      | ✓      | 21100 events for 10550 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                          |
| at least one transaction applied         | ✓      | ✓      | ✓      | 10294 transactions PROCESSED on 256 wallets                                                                                                                          |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                            |
| answers as their operation expects       | ✓      | ✓      | ✓      | 10294 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                   |
| answers match the database               | ✓      | ✓      | ✓      | 10294 answers compared, 0 differ                                                                                                                                     |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 10294 stored, 0 not sent                                                                                                                                             |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 256 wallets, 0 differ                                                                                                                                                |
| instance metrics read                    | ✓      | ✓      | ✓      | 3 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                    |

### Bloco 7: carteira quente (hot), 3 instâncias, 64 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                    |
| ---------------------------------------- | ------ | ------ | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| requests in the window                   | ✓      | ✓      | ✓      | 716 started in the window (latency and outcomes), 716 finished in it (throughput), 64 in flight at its end, 921 sent                                              |
| requests answered as expected            | ✓      | ✓      | ✓      | 716 of 716 requests started in the window had the success their operation expects; at least 50% required                                                          |
| instances running                        | ✓      | ✓      | ✓      | 3 instances, 0 exited                                                                                                                                             |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                   |
| balance equals ledger                    | ✓      | ✓      | ✓      | 1 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 1 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                | ✓      | ✓      | ✓      | 1 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 922 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                         |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                        |
| outbox published                         | ✓      | ✓      | ✓      | 138641 outbox rows, 0 unpublished                                                                                                                                 |
| outbox holds every event once            | ✓      | ✓      | ✓      | 1844 events for 922 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                       |
| at least one transaction applied         | ✓      | ✓      | ✓      | 921 transactions PROCESSED on 1 wallets                                                                                                                           |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                         |
| answers as their operation expects       | ✓      | ✓      | ✓      | 921 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database               | ✓      | ✓      | ✓      | 921 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 921 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 1 wallets, 0 differ                                                                                                                                               |
| instance metrics read                    | ✓      | ✓      | ✓      | 3 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                 |

### Bloco 8: mistura com replays, conflitos e reversão (mixed), 3 instâncias, 64 clientes

| Conferência                                          | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                      |
| ---------------------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| requests in the window                               | ✓      | ✓      | ✓      | 7623 started in the window (latency and outcomes), 7623 finished in it (throughput), 64 in flight at its end, 9430 sent                                             |
| requests answered as expected                        | ✓      | ✓      | ✓      | 7623 of 7623 requests started in the window had the success their operation expects; at least 50% required                                                          |
| instances running                                    | ✓      | ✓      | ✓      | 3 instances, 0 exited                                                                                                                                               |
| quiet after the load                                 | ✓      | ✓      | ✓      |                                                                                                                                                                     |
| balance equals ledger                                | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                                |
| ledger chain unbroken                                | ✓      | ✓      | ✓      | 16 wallets, 0 broken                                                                                                                                                |
| reconciliation consistent                            | ✓      | ✓      | ✓      | 16 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                        |
| one ledger entry per applied transaction             | ✓      | ✓      | ✓      | 6903 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                  |
| no duplicated debit                                  | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                  |
| no negative balance                                  | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                           |
| double-entry books balanced                          | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                          |
| outbox published                                     | ✓      | ✓      | ✓      | 155075 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once                        | ✓      | ✓      | ✓      | 12762 events for 6903 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                                          | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                         |
| at least one transaction applied                     | ✓      | ✓      | ✓      | 5843 transactions PROCESSED on 16 wallets                                                                                                                           |
| unknown outcomes resolved                            | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                           |
| answers match the database                           | ✓      | ✓      | ✓      | 6887 answers compared, 0 differ                                                                                                                                     |
| no transaction the client did not send               | ✓      | ✓      | ✓      | 6887 stored, 0 not sent                                                                                                                                             |
| balances equal the client's sums                     | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                                |
| answers as their operation expects                   | ✓      | ✓      | ✓      | 6381 new transactions settled, 0 unlike their kind expects; 0 first answers marked as replays                                                                       |
| replays return the original                          | ✓      | ✓      | ✓      | 1868 replays compared, 0 differ, 0 without an answer                                                                                                                |
| key conflicts applied nothing                        | ✓      | ✓      | ✓      | 928 conflicts, 0 not answered 409 IDEMPOTENCY_KEY_CONFLICT, 0 without an answer; 0 keys no longer holding the original transaction                                  |
| contested refunds: one applied, one already reversed | ✓      | ✓      | ✓      | 253 refunds sent twice at once: 253 with one applied and one rejected as already reversed, 0 otherwise, 0 with a request never stored, 0 unresolved                 |
| no reference reversed twice                          | ✓      | ✓      | ✓      | 925 processed reversals, 0 references reversed more than once                                                                                                       |
| instance metrics read                                | ✓      | ✓      | ✓      | 3 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                   |

### Bloco 9: entrada pela fila (queue), 3 instâncias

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
| outbox published                         | ✓      | ✓      | ✓      | 186534 outbox rows, 0 unpublished                                                                                                                                  |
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

| Conferência                              | Resultado | Detalhe                                                                                                                                                               |
| ---------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| quiet after the group of 1 instances     | ✓         |                                                                                                                                                                       |
| quiet after the group of 3 instances     | ✓         |                                                                                                                                                                       |
| balance equals ledger                    | ✓         | 1566 wallets, 0 differ                                                                                                                                                |
| ledger chain unbroken                    | ✓         | 1566 wallets, 0 broken                                                                                                                                                |
| one ledger entry per applied transaction | ✓         | 99610 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                   |
| no duplicated debit                      | ✓         | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                    |
| no negative balance                      | ✓         | 0 wallets went below zero                                                                                                                                             |
| double-entry books balanced              | ✓         | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                            |
| outbox published                         | ✓         | 194734 outbox rows, 0 unpublished                                                                                                                                     |
| outbox holds every event once            | ✓         | 194734 events for 99610 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓         | 0 deadlocks                                                                                                                                                           |
| no reference reversed twice              | ✓         | 4359 processed reversals, 0 references reversed more than once                                                                                                        |
| nothing left pending                     | ✓         | 0 transactions PENDING or PENDING_REFERENCE                                                                                                                           |
| inbox processed                          | ✓         | 12000 inbox messages, 0 not processed                                                                                                                                 |
