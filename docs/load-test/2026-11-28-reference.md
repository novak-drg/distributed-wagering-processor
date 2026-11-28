# Relatório do teste de carga

- **Execução:** `0e1e2d01`
- **Início:** 2026-11-28T21:26:59.998Z
- **Fim:** 2026-11-28T21:38:11.187Z (duração: 671 s)
- **Código:** commit `04d6dc5`, árvore limpa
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
| Ida e volta ao banco               | 0,63 ms (mediana de `SELECT 1` a partir do gerador)                                            |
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

| Bloco | Cenário          | Instâncias | Clientes | Repetições | Vazão (req/s; operações/s no mixed; msg/s na fila) | p50 (ms)               | p95 (ms)                | p99 (ms)                | Taxa de erro (%; na fila, fração não aplicada) | 503 (total) | LOCK_TIMEOUT (total) | Deadlocks (total, aprox.) | Outbox lag p99 (ms)                               | Esvaziamento da outbox (ms) | Corretude |
| ----- | ---------------- | ---------- | -------- | ---------- | -------------------------------------------------- | ---------------------- | ----------------------- | ----------------------- | ---------------------------------------------- | ----------- | -------------------- | ------------------------- | ------------------------------------------------- | --------------------------- | --------- |
| 1     | distinct         | 1          | 1        | 3          | 73 (68–75)                                         | 13,15 (12,94–14,06)    | 16,98 (16,30–20,27)     | 20,31 (18,44–22,24)     | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 520 (519–522)                                     | 273 (232–541)               | ✓         |
| 2     | distinct         | 1          | 32       | 3          | 580 (511–585)                                      | 54,10 (53,83–58,52)    | 73,01 (71,90–99,23)     | 93,91 (85,13–130,29)    | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 17318 (11910–19806) (inclui o limite do emulador) | 17629 (12110–20091)         | ✓         |
| 3     | hot              | 1          | 32       | 3          | 114 (113–118)                                      | 280,99 (268,66–281,37) | 291,24 (290,08–311,59)  | 311,67 (297,79–336,60)  | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 515 (514–516)                                     | 555 (428–586)               | ✓         |
| 4     | hot-cold         | 1          | 4        | 3          | 299 (292–309)                                      | 12,74 (12,34–13,16)    | 17,38 (17,00–17,75)     | 21,37 (20,08–23,31)     | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 518 (518–519)                                     | 226 (207–274)               | ✓         |
| 5     | hot-cold: frias  | 1          | 4        | 3          | 263 (253–275)                                      | 14,42 (13,79–14,76)    | 19,60 (19,23–21,77)     | 25,53 (23,87–31,85)     | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 1037 (1004–1126) (inclui o limite do emulador)    | 1272 (1222–1344)            | ✓         |
| 5     | hot-cold: quente | 1          | 60       | 3          | 92 (87–95)                                         | 651,62 (628,72–658,42) | 692,99 (660,77–807,38)  | 702,11 (665,42–838,49)  | 0,00 (0,00–0,00)                               | 0           | —                    | —                         | —                                                 | —                           | —         |
| 6     | mixed            | 1          | 32       | 3          | 652 (648–719)                                      | 45,69 (40,53–46,43)    | 92,11 (87,51–93,27)     | 120,91 (119,32–124,28)  | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 9407 (8023–10102) (inclui o limite do emulador)   | 9543 (8153–10238)           | ✓         |
| 7     | queue            | 1          | —        | 3          | 226 (218–242)                                      | sem amostra            | sem amostra             | sem amostra             | 0,00 (0,00–0,00)                               | —           | 0                    | 0                         | 555 (523–928)                                     | 373 (287–427)               | ✓         |
| 8     | distinct         | 3          | 64       | 3          | 1216 (1163–1397)                                   | 51,28 (44,86–53,63)    | 68,31 (60,39–71,30)     | 79,62 (69,67–81,94)     | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 46199 (31246–61047) (inclui o limite do emulador) | 47145 (31810–62798)         | ✓         |
| 9     | hot              | 3          | 64       | 3          | 96 (93–96)                                         | 662,25 (654,34–690,46) | 749,11 (733,08–773,54)  | 807,41 (772,54–808,74)  | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 511 (508–513)                                     | 1005 (978–1019)             | ✓         |
| 10    | hot-cold         | 3          | 4        | 3          | 269 (258–280)                                      | 14,05 (13,94–14,82)    | 19,13 (16,96–19,65)     | 23,40 (20,31–24,29)     | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 515 (514–517)                                     | 455 (327–507)               | ✓         |
| 11    | hot-cold: frias  | 3          | 4        | 3          | 251 (233–268)                                      | 15,35 (14,30–15,53)    | 20,00 (18,22–25,88)     | 24,92 (24,50–36,82)     | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 517 (508–524) (inclui o limite do emulador)       | 1161 (1117–1299)            | ✓         |
| 11    | hot-cold: quente | 3          | 60       | 3          | 85 (78–92)                                         | 698,12 (651,14–706,45) | 822,70 (734,78–1266,38) | 899,34 (768,66–1403,23) | 0,00 (0,00–0,00)                               | 0           | —                    | —                         | —                                                 | —                           | —         |
| 12    | mixed            | 3          | 64       | 3          | 1091 (950–1100)                                    | 41,17 (40,56–44,78)    | 187,87 (180,57–230,94)  | 299,26 (277,18–372,09)  | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 9142 (8215–14272) (inclui o limite do emulador)   | 9424 (8589–14680)           | ✓         |
| 13    | queue            | 3          | —        | 3          | 276 (246–310)                                      | sem amostra            | sem amostra             | sem amostra             | 0,00 (0,00–0,00)                               | —           | 0                    | 0                         | 452 (223–603)                                     | 345 (310–377)               | ✓         |

Na fila, a vazão é de mensagens por segundo e não há latência de pedido nem 503: o tempo até aplicar fica na seção do bloco. As latências de blocos saturados incluem a fila dos clientes (laço fechado, seção 3).

No `hot-cold`, um bloco com carteira quente tem duas linhas: "frias" com os clientes das carteiras frias e "quente" com os da carteira quente, cada uma com os próprios pedidos e 503. `LOCK_TIMEOUT`, deadlocks, outbox e corretude são do bloco inteiro e ficam na linha "frias".

## 5. Blocos

### Bloco 1: carteiras distintas (distinct), 1 instância, 1 cliente

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 73            | 13,15    | 16,98    | 20,31    | 53,01       | 584                            | 584                  | 1             | 0,00 %       | 1,8                             | 81                        |
| 2         | 8,0        | 75            | 12,94    | 16,30    | 18,44    | 77,98       | 601                            | 601                  | 1             | 0,00 %       | 2,9                             | 94                        |
| 3         | 8,0        | 68            | 14,06    | 20,27    | 22,24    | 37,44       | 544                            | 544                  | 1             | 0,00 %       | 0,8                             | 90                        |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 70, último 71, mínimo 70, máximo 77.
- Repetição 2 (8 segundos): primeiro segundo 73, último 71, mínimo 71, máximo 79.
- Repetição 3 (8 segundos): primeiro segundo 60, último 68, mínimo 60, máximo 74.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 584                                               | nenhum           |
| 2         | 200 × 601                                               | nenhum           |
| 3         | 200 × 544                                               | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host         | load-instance-1 |
| --------- | ------------ | --------------- |
| 1         | 383,9 / 12,0 | 33,2 / 1,0      |
| 2         | 369,9 / 11,6 | 30,5 / 1,0      |
| 3         | 327,1 / 10,2 | 24,8 / 0,8      |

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
| 1         | 583              | 0,86       | 0,00 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 2,5            |
| 2         | 601              | 0,81       | 0,00 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 1              | ≤ 2,5            |
| 3         | 544              | 0,80       | 0,00 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 1              | ≤ 2,5            |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 1168              | 270,00   | 495,00   | 519,00   | 528,00      | 232               | — (primeira do grupo)               | —          |
| 2         | 1200              | 264,00   | 495,00   | 520,00   | 525,00      | 541               | 11,6                                | —          |
| 3         | 1088              | 276,00   | 496,00   | 522,00   | 531,00      | 273               | 14,9                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 74                                        | 0,5                                                             |
| 2         | 70                                        | 0,5                                                             |
| 3         | 66                                        | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 1204                  | 1168                 | não comparável                     | não comparável   | não comparável   |
| 2         | 1262                  | 1200                 | não comparável                     | não comparável   | não comparável   |
| 3         | 1144                  | 1088                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 36 pendentes, mais antigo 0,3 s; 1 s → 6 pendentes, mais antigo 0,0 s; 2 s → 66 pendentes, mais antigo 0,4 s; 3 s → 34 pendentes, mais antigo 0,2 s; 4 s → 8 pendentes, mais antigo 0,1 s; 5 s → 74 pendentes, mais antigo 0,5 s; 6 s → 38 pendentes, mais antigo 0,3 s; 7 s → 10 pendentes, mais antigo 0,1 s; 8 s → 60 pendentes, mais antigo 0,5 s.
- Repetição 2 (9 leituras): 0 s → 58 pendentes, mais antigo 0,5 s; 1 s → 44 pendentes, mais antigo 0,3 s; 2 s → 8 pendentes, mais antigo 0,1 s; 3 s → 68 pendentes, mais antigo 0,5 s; 4 s → 40 pendentes, mais antigo 0,3 s; 5 s → 8 pendentes, mais antigo 0,1 s; 6 s → 70 pendentes, mais antigo 0,4 s; 7 s → 24 pendentes, mais antigo 0,2 s; 8 s → 4 pendentes, mais antigo 0,0 s.
- Repetição 3 (9 leituras): 0 s → 54 pendentes, mais antigo 0,3 s; 1 s → 14 pendentes, mais antigo 0,1 s; 2 s → 66 pendentes, mais antigo 0,5 s; 3 s → 28 pendentes, mais antigo 0,2 s; 4 s → 16 pendentes, mais antigo 0,1 s; 5 s → 58 pendentes, mais antigo 0,4 s; 6 s → 26 pendentes, mais antigo 0,2 s; 7 s → 50 pendentes, mais antigo 0,4 s; 8 s → 46 pendentes, mais antigo 0,3 s.

### Bloco 2: carteiras distintas (distinct), 1 instância, 32 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 580           | 54,10    | 71,90    | 85,13    | 131,33      | 4640                           | 4640                 | 32            | 0,00 %       | 8,2                             | 618                       |
| 2         | 8,0        | 585           | 53,83    | 73,01    | 93,91    | 110,23      | 4682                           | 4682                 | 32            | 0,00 %       | 9,2                             | 599                       |
| 3         | 8,0        | 511           | 58,52    | 99,23    | 130,29   | 160,77      | 4087                           | 4087                 | 32            | 0,00 %       | 9,0                             | 520                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 541, último 614, mínimo 541, máximo 614.
- Repetição 2 (8 segundos): primeiro segundo 596, último 605, mínimo 549, máximo 605.
- Repetição 3 (8 segundos): primeiro segundo 515, último 576, mínimo 418, máximo 576.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 4640                                              | nenhum           |
| 2         | 200 × 4682                                              | nenhum           |
| 3         | 200 × 4087                                              | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-1 |
| --------- | ------------- | --------------- |
| 1         | 1242,2 / 38,8 | 109,4 / 3,4     |
| 2         | 1101,5 / 34,4 | 102,6 / 3,2     |
| 3         | 997,6 / 31,2  | 94,8 / 3,0      |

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
| 1         | 4653             | 2,75       | 3,83 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 10             |
| 2         | 4682             | 2,53       | 4,68 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 10             |
| 3         | 4100             | 2,57       | 3,29 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 5              | ≤ 5              | ≤ 10             |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 9296              | 11245,00 | 16628,00 | 17318,00 | 17514,00    | 17629             | 10,5                                | inclui o limite do emulador |
| 2         | 9364              | 11551,00 | 18923,00 | 19806,00 | 19998,00    | 20091             | 37,5                                | inclui o limite do emulador |
| 3         | 8178              | 9427,00  | 11650,00 | 11910,00 | 11995,00    | 12110             | 39,2                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 2144 para 9374 na repetição 1; pendentes de 1604 para 8836 na repetição 2; pendentes de 1666 para 7938 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 9374                                      | 8,1                                                             |
| 2         | 8836                                      | 7,5                                                             |
| 3         | 7938                                      | 7,8                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 11484                 | 9296                 | não comparável                     | não comparável   | não comparável   |
| 2         | 11004                 | 9364                 | não comparável                     | não comparável   | não comparável   |
| 3         | 9902                  | 8178                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 2144 pendentes, mais antigo 1,8 s; 1 s → 2992 pendentes, mais antigo 2,7 s; 2 s → 3828 pendentes, mais antigo 3,5 s; 3 s → 4758 pendentes, mais antigo 4,2 s; 4 s → 5596 pendentes, mais antigo 5,0 s; 5 s → 6514 pendentes, mais antigo 5,8 s; 6 s → 7444 pendentes, mais antigo 6,6 s; 7 s → 8382 pendentes, mais antigo 7,3 s; 8 s → 9374 pendentes, mais antigo 8,1 s.
- Repetição 2 (9 leituras): 0 s → 1604 pendentes, mais antigo 1,8 s; 1 s → 2514 pendentes, mais antigo 2,5 s; 2 s → 3438 pendentes, mais antigo 3,0 s; 3 s → 4358 pendentes, mais antigo 3,7 s; 4 s → 5242 pendentes, mais antigo 4,5 s; 5 s → 6082 pendentes, mais antigo 5,2 s; 6 s → 6986 pendentes, mais antigo 6,0 s; 7 s → 7872 pendentes, mais antigo 6,8 s; 8 s → 8836 pendentes, mais antigo 7,5 s.
- Repetição 3 (9 leituras): 0 s → 1666 pendentes, mais antigo 1,8 s; 1 s → 2454 pendentes, mais antigo 2,5 s; 2 s → 3224 pendentes, mais antigo 3,3 s; 3 s → 4010 pendentes, mais antigo 4,0 s; 4 s → 4870 pendentes, mais antigo 4,8 s; 5 s → 5668 pendentes, mais antigo 5,5 s; 6 s → 6400 pendentes, mais antigo 6,2 s; 7 s → 7036 pendentes, mais antigo 7,0 s; 8 s → 7938 pendentes, mais antigo 7,8 s.

### Bloco 3: carteira quente (hot), 1 instância, 32 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 113           | 281,37   | 311,59   | 336,60   | 347,32      | 905                            | 905                  | 32            | 0,00 %       | 4,1                             | 261                       |
| 2         | 8,0        | 118           | 268,66   | 290,08   | 311,67   | 317,90      | 947                            | 947                  | 32            | 0,00 %       | 1,2                             | 280                       |
| 3         | 8,0        | 114           | 280,99   | 291,24   | 297,79   | 308,29      | 912                            | 912                  | 32            | 0,00 %       | 3,5                             | 267                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 106, último 117, mínimo 106, máximo 117.
- Repetição 2 (8 segundos): primeiro segundo 119, último 117, mínimo 114, máximo 122.
- Repetição 3 (8 segundos): primeiro segundo 113, último 112, mínimo 112, máximo 115.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 905                                               | nenhum           |
| 2         | 200 × 947                                               | nenhum           |
| 3         | 200 × 912                                               | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host         | load-instance-1 |
| --------- | ------------ | --------------- |
| 1         | 696,5 / 21,8 | 46,5 / 1,5      |
| 2         | 537,7 / 16,8 | 40,2 / 1,3      |
| 3         | 636,1 / 19,9 | 44,3 / 1,4      |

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
| 1         | 1867             | 133,92     | 100,00 %      | 50,03 %        | 0,00 %          | 0,00 %           | ≤ 100            | ≤ 500            | ≤ 500            |
| 2         | 1949             | 128,07     | 100,00 %      | 49,97 %        | 0,00 %          | 0,00 %           | ≤ 50             | ≤ 250            | ≤ 500            |
| 3         | 1879             | 133,02     | 100,00 %      | 49,92 %        | 0,00 %          | 0,00 %           | ≤ 50             | ≤ 500            | ≤ 500            |

Linha de base, sem disputa por construção (bloco 2, `distinct` com 1 instância e 32 clientes): repetição 1: média 2,75 ms, p99 ≤ 10 ms; repetição 2: média 2,53 ms, p99 ≤ 10 ms; repetição 3: média 2,57 ms, p99 ≤ 10 ms. O que passa disso é disputa pela trava.

Neste bloco todos os clientes disputam uma carteira. Parte da espera de um pedido é pela conexão do pool, que nenhuma métrica separa: a latência do cliente soma as duas esperas, e `wallet_lock_wait_seconds` enxerga só a da trava.

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 1808              | 271,00   | 490,00   | 514,00   | 523,00      | 428               | 29,3                                | —          |
| 2         | 1894              | 261,00   | 492,00   | 516,00   | 520,00      | 586               | 11,7                                | —          |
| 3         | 1824              | 263,00   | 490,00   | 515,00   | 522,00      | 555               | 13,0                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 102                                       | 0,5                                                             |
| 2         | 118                                       | 0,5                                                             |
| 3         | 112                                       | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 1954                  | 1808                 | não comparável                     | não comparável   | não comparável   |
| 2         | 2032                  | 1894                 | não comparável                     | não comparável   | não comparável   |
| 3         | 1974                  | 1824                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 90 pendentes, mais antigo 0,4 s; 1 s → 58 pendentes, mais antigo 0,3 s; 2 s → 6 pendentes, mais antigo 0,0 s; 3 s → 84 pendentes, mais antigo 0,4 s; 4 s → 28 pendentes, mais antigo 0,1 s; 5 s → 102 pendentes, mais antigo 0,5 s; 6 s → 44 pendentes, mais antigo 0,2 s; 7 s → 92 pendentes, mais antigo 0,4 s; 8 s → 58 pendentes, mais antigo 0,2 s.
- Repetição 2 (9 leituras): 0 s → 76 pendentes, mais antigo 0,3 s; 1 s → 22 pendentes, mais antigo 0,1 s; 2 s → 118 pendentes, mais antigo 0,5 s; 3 s → 56 pendentes, mais antigo 0,2 s; 4 s → 44 pendentes, mais antigo 0,2 s; 5 s → 72 pendentes, mais antigo 0,3 s; 6 s → 2 pendentes, mais antigo 0,0 s; 7 s → 90 pendentes, mais antigo 0,4 s; 8 s → 14 pendentes, mais antigo 0,1 s.
- Repetição 3 (9 leituras): 0 s → 88 pendentes, mais antigo 0,4 s; 1 s → 26 pendentes, mais antigo 0,1 s; 2 s → 112 pendentes, mais antigo 0,5 s; 3 s → 54 pendentes, mais antigo 0,2 s; 4 s → 46 pendentes, mais antigo 0,2 s; 5 s → 72 pendentes, mais antigo 0,3 s; 6 s → 4 pendentes, mais antigo 0,0 s; 7 s → 88 pendentes, mais antigo 0,4 s; 8 s → 16 pendentes, mais antigo 0,1 s.

### Bloco 4: carteiras frias ao lado de uma quente (hot-cold), 1 instância, 4 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 299           | 12,74    | 17,38    | 21,37    | 33,87       | 2391                           | 2391                 | 4             | 0,00 %       | 4,3                             | 379                       |
| 2         | 8,0        | 292           | 13,16    | 17,75    | 20,08    | 33,28       | 2335                           | 2335                 | 4             | 0,00 %       | 7,0                             | 356                       |
| 3         | 8,0        | 309           | 12,34    | 17,00    | 23,31    | 31,07       | 2473                           | 2473                 | 4             | 0,00 %       | 4,1                             | 349                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 296, último 290, mínimo 290, máximo 309.
- Repetição 2 (8 segundos): primeiro segundo 294, último 274, mínimo 274, máximo 306.
- Repetição 3 (8 segundos): primeiro segundo 303, último 300, mínimo 300, máximo 331.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 2391                                              | nenhum           |
| 2         | 200 × 2335                                              | nenhum           |
| 3         | 200 × 2473                                              | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host         | load-instance-1 |
| --------- | ------------ | --------------- |
| 1         | 859,5 / 26,9 | 80,0 / 2,5      |
| 2         | 960,0 / 30,0 | 79,2 / 2,5      |
| 3         | 821,9 / 25,7 | 74,4 / 2,3      |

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
| 1         | 2391             | 0,99       | 0,38 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 5              |
| 2         | 2335             | 0,99       | 0,09 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 5              |
| 3         | 2471             | 0,95       | 0,61 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 5              |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 4780              | 295,00   | 504,00   | 519,00   | 531,00      | 274               | 13,8                                | —          |
| 2         | 4672              | 277,00   | 497,00   | 518,00   | 529,00      | 226               | 19,6                                | —          |
| 3         | 4950              | 241,00   | 495,00   | 518,00   | 524,00      | 207               | 19,7                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 314                                       | 0,5                                                             |
| 2         | 264                                       | 0,4                                                             |
| 3         | 332                                       | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 4836                  | 4780                 | não comparável                     | não comparável   | não comparável   |
| 2         | 4802                  | 4672                 | não comparável                     | não comparável   | não comparável   |
| 3         | 5236                  | 4950                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 48 pendentes, mais antigo 0,1 s; 1 s → 88 pendentes, mais antigo 0,2 s; 2 s → 246 pendentes, mais antigo 0,4 s; 3 s → 80 pendentes, mais antigo 0,1 s; 4 s → 228 pendentes, mais antigo 0,4 s; 5 s → 56 pendentes, mais antigo 0,1 s; 6 s → 314 pendentes, mais antigo 0,5 s; 7 s → 186 pendentes, mais antigo 0,3 s; 8 s → 134 pendentes, mais antigo 0,2 s.
- Repetição 2 (9 leituras): 0 s → 124 pendentes, mais antigo 0,2 s; 1 s → 32 pendentes, mais antigo 0,1 s; 2 s → 200 pendentes, mais antigo 0,4 s; 3 s → 264 pendentes, mais antigo 0,4 s; 4 s → 150 pendentes, mais antigo 0,3 s; 5 s → 182 pendentes, mais antigo 0,3 s; 6 s → 228 pendentes, mais antigo 0,4 s; 7 s → 96 pendentes, mais antigo 0,2 s; 8 s → 50 pendentes, mais antigo 0,1 s.
- Repetição 3 (9 leituras): 0 s → 306 pendentes, mais antigo 0,5 s; 1 s → 254 pendentes, mais antigo 0,4 s; 2 s → 66 pendentes, mais antigo 0,1 s; 3 s → 268 pendentes, mais antigo 0,4 s; 4 s → 72 pendentes, mais antigo 0,1 s; 5 s → 332 pendentes, mais antigo 0,5 s; 6 s → 190 pendentes, mais antigo 0,3 s; 7 s → 82 pendentes, mais antigo 0,2 s; 8 s → 48 pendentes, mais antigo 0,1 s.

### Bloco 5: carteiras frias ao lado de uma quente (hot-cold), 1 instância, 64 clientes

#### Repetições (clientes das carteiras frias)

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 275           | 13,79    | 19,23    | 23,87    | 34,93       | 2196                           | 2196                 | 4             | 0,00 %       | 8,0                             | 543                       |
| 2         | 8,0        | 263           | 14,42    | 19,60    | 25,53    | 36,24       | 2101                           | 2101                 | 4             | 0,00 %       | 3,7                             | 488                       |
| 3         | 8,0        | 253           | 14,76    | 21,77    | 31,85    | 40,42       | 2027                           | 2027                 | 4             | 0,00 %       | 4,9                             | 493                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 275, último 269, mínimo 264, máximo 284.
- Repetição 2 (8 segundos): primeiro segundo 263, último 264, mínimo 255, máximo 267.
- Repetição 3 (8 segundos): primeiro segundo 225, último 258, mínimo 225, máximo 273.

#### Erros por status e código (clientes das carteiras frias)

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 2196                                              | nenhum           |
| 2         | 200 × 2101                                              | nenhum           |
| 3         | 200 × 2027                                              | nenhum           |

#### Carteiras frias com e sem a carteira quente

Mediana das repetições e, entre parênteses, o mínimo e o máximo. A linha de base são os mesmos clientes das frias, nas mesmas instâncias, sem a carteira quente. Num laço fechado a vazão das frias é o número de clientes delas ÷ a latência: ela cai porque cada pedido demora mais.

| Clientes                                     | Bloco | Número de clientes | Vazão (req/s) | p50 (ms)               | p95 (ms)               | p99 (ms)               | Taxa de erro (%) | 503 (total) |
| -------------------------------------------- | ----- | ------------------ | ------------- | ---------------------- | ---------------------- | ---------------------- | ---------------- | ----------- |
| frias, sem a carteira quente (linha de base) | 4     | 4                  | 299 (292–309) | 12,74 (12,34–13,16)    | 17,38 (17,00–17,75)    | 21,37 (20,08–23,31)    | 0,00 (0,00–0,00) | 0           |
| frias, com a carteira quente                 | 5     | 4                  | 263 (253–275) | 14,42 (13,79–14,76)    | 19,60 (19,23–21,77)    | 25,53 (23,87–31,85)    | 0,00 (0,00–0,00) | 0           |
| carteira quente                              | 5     | 60                 | 92 (87–95)    | 651,62 (628,72–658,42) | 692,99 (660,77–807,38) | 702,11 (665,42–838,49) | 0,00 (0,00–0,00) | 0           |

#### Clientes da carteira quente (60)

| Repetição | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | Respostas por status HTTP | Erros por código |
| --------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------- | ---------------- |
| 1         | 95            | 628,72   | 660,77   | 665,42   | 676,10      | 761                            | 761                  | 60            | 0,00 %       | 200 × 761                 | nenhum           |
| 2         | 92            | 651,62   | 692,99   | 702,11   | 707,65      | 733                            | 733                  | 60            | 0,00 %       | 200 × 733                 | nenhum           |
| 3         | 87            | 658,42   | 807,38   | 838,49   | 853,23      | 693                            | 693                  | 60            | 0,00 %       | 200 × 693                 | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-1 |
| --------- | ------------- | --------------- |
| 1         | 960,6 / 30,0  | 92,0 / 2,9      |
| 2         | 1100,9 / 34,4 | 100,4 / 3,1     |
| 3         | 994,7 / 31,1  | 86,7 / 2,7      |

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
| 1         | 3831             | 130,10     | 42,94 %       | 21,35 %        | 21,09 %         | 0,00 %           | ≤ 2,5            | ≤ 1000           | ≤ 1000           |
| 2         | 3678             | 135,98     | 43,09 %       | 21,53 %        | 21,32 %         | 0,00 %           | ≤ 2,5            | ≤ 1000           | ≤ 1000           |
| 3         | 3526             | 142,98     | 42,80 %       | 21,50 %        | 21,21 %         | 0,00 %           | ≤ 2,5            | ≤ 1000           | ≤ 1000           |

Neste bloco as falhas transitórias por motivo e a espera de trava somam as carteiras frias e a quente: as métricas são por instância, não por carteira. Uma carteira fria nunca tem dois pedidos em voo, então um 503 de uma fria não vem de espera pela trava dela: vem do pool (`POOL_EXHAUSTED`) ou do banco. A espera por uma conexão do pool não aparece em nenhuma métrica: está só na latência do cliente.

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 5912              | 494,00   | 1091,00  | 1126,00  | 1146,00     | 1344              | 20,0                                | inclui o limite do emulador |
| 2         | 5664              | 455,00   | 979,00   | 1037,00  | 1052,00     | 1272              | 26,2                                | inclui o limite do emulador |
| 3         | 5440              | 547,00   | 985,00   | 1004,00  | 1020,00     | 1222              | 24,3                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 172 para 742 na repetição 1; pendentes de 200 para 644 na repetição 2; pendentes de 222 para 648 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 742                                       | 1,0                                                             |
| 2         | 644                                       | 0,9                                                             |
| 3         | 648                                       | 0,9                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 6202                  | 5912                 | não comparável                     | não comparável   | não comparável   |
| 2         | 5984                  | 5664                 | não comparável                     | não comparável   | não comparável   |
| 3         | 5780                  | 5440                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 172 pendentes, mais antigo 0,2 s; 1 s → 48 pendentes, mais antigo 0,1 s; 2 s → 342 pendentes, mais antigo 0,5 s; 3 s → 304 pendentes, mais antigo 0,4 s; 4 s → 314 pendentes, mais antigo 0,4 s; 5 s → 360 pendentes, mais antigo 0,5 s; 6 s → 444 pendentes, mais antigo 0,6 s; 7 s → 594 pendentes, mais antigo 0,8 s; 8 s → 742 pendentes, mais antigo 1,0 s.
- Repetição 2 (9 leituras): 0 s → 200 pendentes, mais antigo 0,3 s; 1 s → 22 pendentes, mais antigo 0,0 s; 2 s → 328 pendentes, mais antigo 0,5 s; 3 s → 276 pendentes, mais antigo 0,4 s; 4 s → 274 pendentes, mais antigo 0,4 s; 5 s → 298 pendentes, mais antigo 0,5 s; 6 s → 372 pendentes, mais antigo 0,5 s; 7 s → 490 pendentes, mais antigo 0,7 s; 8 s → 644 pendentes, mais antigo 0,9 s.
- Repetição 3 (9 leituras): 0 s → 222 pendentes, mais antigo 0,4 s; 1 s → 88 pendentes, mais antigo 0,1 s; 2 s → 26 pendentes, mais antigo 0,1 s; 3 s → 376 pendentes, mais antigo 0,5 s; 4 s → 372 pendentes, mais antigo 0,5 s; 5 s → 388 pendentes, mais antigo 0,6 s; 6 s → 426 pendentes, mais antigo 0,6 s; 7 s → 512 pendentes, mais antigo 0,7 s; 8 s → 648 pendentes, mais antigo 0,9 s.

### Bloco 6: mistura com replays, conflitos e reversão (mixed), 1 instância, 32 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (operações/s; um par disputado conta como uma operação) | Pedidos HTTP/s | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------------------------------------------------------- | -------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 719                                                           | 737            | 40,53    | 87,51    | 120,91   | 161,97      | 5752                           | 5752                 | 32            | 0,00 %       | 12,1                            | 826                       |
| 2         | 8,0        | 648                                                           | 665            | 46,43    | 92,11    | 119,32   | 178,03      | 5187                           | 5187                 | 32            | 0,00 %       | 9,6                             | 753                       |
| 3         | 8,0        | 652                                                           | 669            | 45,69    | 93,27    | 124,28   | 176,96      | 5219                           | 5219                 | 32            | 0,00 %       | 8,2                             | 772                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 631, último 695, mínimo 599, máximo 846.
- Repetição 2 (8 segundos): primeiro segundo 625, último 636, mínimo 614, máximo 708.
- Repetição 3 (8 segundos): primeiro segundo 742, último 602, mínimo 602, máximo 742.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código                                                                           |
| --------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 1         | 200 × 4459; 409 × 568; 422 × 725                        | IDEMPOTENCY_KEY_CONFLICT × 568; INSUFFICIENT_FUNDS × 546; REFERENCE_ALREADY_REVERSED × 179 |
| 2         | 200 × 4062; 409 × 506; 422 × 619                        | IDEMPOTENCY_KEY_CONFLICT × 506; INSUFFICIENT_FUNDS × 451; REFERENCE_ALREADY_REVERSED × 168 |
| 3         | 200 × 4032; 409 × 512; 422 × 675                        | IDEMPOTENCY_KEY_CONFLICT × 512; INSUFFICIENT_FUNDS × 507; REFERENCE_ALREADY_REVERSED × 168 |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-1 |
| --------- | ------------- | --------------- |
| 1         | 1106,5 / 34,6 | 107,5 / 3,4     |
| 2         | 1069,3 / 33,4 | 106,6 / 3,3     |
| 3         | 1105,7 / 34,6 | 106,6 / 3,3     |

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
| 1         | 4442             | 11,03      | 52,36 %       | 0,88 %         | 0,00 %          | 0,00 %           | ≤ 10             | ≤ 50             | ≤ 50             |
| 2         | 3941             | 11,67      | 53,92 %       | 0,76 %         | 0,00 %          | 0,00 %           | ≤ 10             | ≤ 50             | ≤ 50             |
| 3         | 4032             | 11,94      | 53,22 %       | 0,97 %         | 0,00 %          | 0,00 %           | ≤ 10             | ≤ 50             | ≤ 50             |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 7772              | 7474,00  | 9854,00  | 10102,00 | 10171,00    | 10238             | 22,2                                | inclui o limite do emulador |
| 2         | 7037              | 6871,00  | 7878,00  | 8023,00  | 8061,00     | 8153              | 28,3                                | inclui o limite do emulador |
| 3         | 7063              | 7556,00  | 9170,00  | 9407,00  | 9450,00     | 9543              | 28,4                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 1313 para 6700 na repetição 1; pendentes de 1183 para 6023 na repetição 2; pendentes de 1309 para 6159 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 6700                                      | 6,8                                                             |
| 2         | 6023                                      | 6,9                                                             |
| 3         | 6159                                      | 7,1                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 9126                  | 7772                 | não comparável                     | não comparável   | não comparável   |
| 2         | 8262                  | 7037                 | não comparável                     | não comparável   | não comparável   |
| 3         | 8414                  | 7063                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 1313 pendentes, mais antigo 1,5 s; 1 s → 1899 pendentes, mais antigo 2,1 s; 2 s → 2466 pendentes, mais antigo 2,8 s; 3 s → 3101 pendentes, mais antigo 3,5 s; 4 s → 3854 pendentes, mais antigo 4,1 s; 5 s → 4666 pendentes, mais antigo 4,7 s; 6 s → 5286 pendentes, mais antigo 5,4 s; 7 s → 6028 pendentes, mais antigo 6,1 s; 8 s → 6700 pendentes, mais antigo 6,8 s.
- Repetição 2 (9 leituras): 0 s → 1183 pendentes, mais antigo 1,4 s; 1 s → 1784 pendentes, mais antigo 2,1 s; 2 s → 2351 pendentes, mais antigo 2,8 s; 3 s → 2943 pendentes, mais antigo 3,4 s; 4 s → 3581 pendentes, mais antigo 4,1 s; 5 s → 4223 pendentes, mais antigo 4,8 s; 6 s → 4835 pendentes, mais antigo 5,4 s; 7 s → 5403 pendentes, mais antigo 6,2 s; 8 s → 6023 pendentes, mais antigo 6,9 s.
- Repetição 3 (9 leituras): 0 s → 1309 pendentes, mais antigo 1,5 s; 1 s → 2009 pendentes, mais antigo 2,1 s; 2 s → 2593 pendentes, mais antigo 2,9 s; 3 s → 3218 pendentes, mais antigo 3,5 s; 4 s → 3780 pendentes, mais antigo 4,2 s; 5 s → 4357 pendentes, mais antigo 4,9 s; 6 s → 4954 pendentes, mais antigo 5,6 s; 7 s → 5536 pendentes, mais antigo 6,3 s; 8 s → 6159 pendentes, mais antigo 7,1 s.

### Bloco 7: entrada pela fila (queue), 1 instância

#### Repetições

| Repetição | Duração (s) | Vazão (msg/s) | Fração não aplicada | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ----------- | ------------- | ------------------- | ------------------------------- | ------------------------- |
| 1         | 8,3         | 242           | 0,00 %              | 5,4                             | 299                       |
| 2         | 8,8         | 226           | 0,00 %              | 6,2                             | 282                       |
| 3         | 9,2         | 218           | 0,00 %              | 6,4                             | 281                       |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-1 |
| --------- | ------------- | --------------- |
| 1         | 1534,7 / 48,0 | 100,1 / 3,1     |
| 2         | 1506,2 / 47,1 | 93,1 / 2,9      |
| 3         | 1494,3 / 46,7 | 89,3 / 2,8      |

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
| 1         | 2000             | 1,75       | 2,20 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 10             |
| 2         | 2000             | 1,76       | 2,35 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 10             |
| 3         | 2000             | 1,75       | 2,65 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 10             |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai da última mensagem aplicada até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 4000              | 336,00   | 538,00   | 555,00   | 563,00      | 373               | 28,1                                | —          |
| 2         | 4000              | 175,00   | 510,00   | 523,00   | 536,00      | 287               | 20,8                                | —          |
| 3         | 4000              | 298,00   | 541,00   | 928,00   | 1035,00     | 427               | 20,0                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 250                                       | 0,5                                                             |
| 2         | 240                                       | 0,5                                                             |
| 3         | 258                                       | 1,0                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |
| 2         | 4070                  | 4000                 | não comparável                     | não comparável   | não comparável   |
| 3         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo, do primeiro envio até a quietude):

- Repetição 1 (9 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 74 pendentes, mais antigo 0,2 s; 2 s → 122 pendentes, mais antigo 0,2 s; 3 s → 250 pendentes, mais antigo 0,5 s; 4 s → 214 pendentes, mais antigo 0,5 s; 5 s → 178 pendentes, mais antigo 0,4 s; 6 s → 160 pendentes, mais antigo 0,3 s; 7 s → 150 pendentes, mais antigo 0,3 s; 8 s → 156 pendentes, mais antigo 0,3 s.
- Repetição 2 (10 leituras): 0 s → 70 pendentes, mais antigo 0,1 s; 1 s → 54 pendentes, mais antigo 0,3 s; 2 s → 14 pendentes, mais antigo 0,0 s; 3 s → 240 pendentes, mais antigo 0,5 s; 4 s → 174 pendentes, mais antigo 0,4 s; 5 s → 130 pendentes, mais antigo 0,3 s; 6 s → 88 pendentes, mais antigo 0,2 s; 7 s → 70 pendentes, mais antigo 0,1 s; 8 s → 50 pendentes, mais antigo 0,1 s; 9 s → 62 pendentes, mais antigo 0,1 s.
- Repetição 3 (10 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 124 pendentes, mais antigo 1,0 s; 2 s → 102 pendentes, mais antigo 0,9 s; 3 s → 8 pendentes, mais antigo 0,0 s; 4 s → 258 pendentes, mais antigo 0,5 s; 5 s → 202 pendentes, mais antigo 0,4 s; 6 s → 168 pendentes, mais antigo 0,3 s; 7 s → 148 pendentes, mais antigo 0,3 s; 8 s → 120 pendentes, mais antigo 0,2 s; 9 s → 134 pendentes, mais antigo 0,3 s.

#### Fila

| Repetição | Mensagens enviadas | Duplicatas enviadas | Entregas duplicadas vistas (`duplicate_deliveries_total`) | Mensagens na DLQ | Retentativas (informativo) | Envio (ms) | Do último envio à última aplicada (ms) |
| --------- | ------------------ | ------------------- | --------------------------------------------------------- | ---------------- | -------------------------- | ---------- | -------------------------------------- |
| 1         | 2000               | 200                 | 200                                                       | 0                | 0                          | 431        | 7820                                   |
| 2         | 2000               | 200                 | 200                                                       | 0                | 0                          | 1272       | 7576                                   |
| 3         | 2000               | 200                 | 200                                                       | 0                | 0                          | 1791       | 7392                                   |

As retentativas de entrega são informativas: registradas, não conferidas. O tempo até aplicar (relógio do host: instante de `processed_at` da inbox menos o envio do lote) é sobretudo tempo em fila, porque a fila é despejada de uma vez. O tratamento por mensagem vem do histograma `queue_message_handling_seconds` e é aproximado pelas faixas.

| Repetição | Mensagens com tempo | Tempo até aplicar p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Tratamento por mensagem, média (ms) | p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | ------------------- | -------------------------- | -------- | -------- | ----------- | ----------------------------------- | ---------------- | ---------------- | ---------------- |
| 1         | 2000                | 4138,00                    | 7507,00  | 7784,00  | 7848,00     | 31,05                               | ≤ 50             | ≤ 50             | ≤ 100            |
| 2         | 2000                | 4490,00                    | 7332,00  | 7570,00  | 7635,00     | 32,15                               | ≤ 50             | ≤ 50             | ≤ 100            |
| 3         | 2000                | 4696,00                    | 7162,00  | 7401,00  | 7465,00     | 32,62                               | ≤ 50             | ≤ 100            | ≤ 100            |

### Bloco 8: carteiras distintas (distinct), 3 instâncias, 64 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 1163          | 53,63    | 71,30    | 81,94    | 105,17      | 9304                           | 9304                 | 64            | 0,00 %       | 14,0                            | 1269                      |
| 2         | 8,0        | 1216          | 51,28    | 68,31    | 79,62    | 124,34      | 9725                           | 9725                 | 64            | 0,00 %       | 17,8                            | 1307                      |
| 3         | 8,0        | 1397          | 44,86    | 60,39    | 69,67    | 90,08       | 11179                          | 11179                | 64            | 0,00 %       | 17,4                            | 1470                      |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 1093, último 1156, mínimo 1093, máximo 1288.
- Repetição 2 (8 segundos): primeiro segundo 1210, último 1127, mínimo 1080, máximo 1323.
- Repetição 3 (8 segundos): primeiro segundo 1311, último 1437, mínimo 1311, máximo 1483.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 9304                                              | nenhum           |
| 2         | 200 × 9725                                              | nenhum           |
| 3         | 200 × 11179                                             | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------- | --------------- | --------------- | --------------- |
| 1         | 2327,5 / 72,7 | 118,0 / 3,7     | 119,0 / 3,7     | 120,3 / 3,8     |
| 2         | 2428,8 / 75,9 | 107,9 / 3,4     | 109,7 / 3,4     | 111,5 / 3,5     |
| 3         | 2312,7 / 72,3 | 109,4 / 3,4     | 105,5 / 3,3     | 98,1 / 3,1      |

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
| 1         | 9262             | 3,88       | 12,29 %       | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 5              | ≤ 10             | ≤ 10             |
| 2         | 9727             | 3,81       | 10,82 %       | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 5              | ≤ 10             | ≤ 10             |
| 3         | 11179            | 3,05       | 5,90 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 5              | ≤ 10             | ≤ 10             |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 18616             | 13907,00 | 29692,00 | 31246,00 | 31683,00    | 31810             | — (primeira do grupo)               | inclui o limite do emulador |
| 2         | 19454             | 20010,00 | 42964,00 | 46199,00 | 46968,00    | 47145             | 55,2                                | inclui o limite do emulador |
| 3         | 22392             | 17540,00 | 56291,00 | 61047,00 | 62420,00    | 62798             | 68,4                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 3640 para 17064 na repetição 1; pendentes de 4136 para 18594 na repetição 2; pendentes de 4320 para 21396 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 17064                                     | 7,3                                                             |
| 2         | 18594                                     | 7,7                                                             |
| 3         | 21396                                     | 7,6                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 22262                 | 18616                | não comparável                     | não comparável   | não comparável   |
| 2         | 23698                 | 19454                | não comparável                     | não comparável   | não comparável   |
| 3         | 26756                 | 22392                | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 3640 pendentes, mais antigo 1,5 s; 1 s → 5070 pendentes, mais antigo 2,2 s; 2 s → 6702 pendentes, mais antigo 2,9 s; 3 s → 8252 pendentes, mais antigo 3,7 s; 4 s → 9836 pendentes, mais antigo 4,4 s; 5 s → 11500 pendentes, mais antigo 5,1 s; 6 s → 13328 pendentes, mais antigo 5,8 s; 7 s → 15240 pendentes, mais antigo 6,6 s; 8 s → 17064 pendentes, mais antigo 7,3 s.
- Repetição 2 (9 leituras): 0 s → 4136 pendentes, mais antigo 1,6 s; 1 s → 5806 pendentes, mais antigo 2,3 s; 2 s → 7624 pendentes, mais antigo 3,0 s; 3 s → 9456 pendentes, mais antigo 3,7 s; 4 s → 11240 pendentes, mais antigo 4,4 s; 5 s → 13200 pendentes, mais antigo 5,2 s; 6 s → 14964 pendentes, mais antigo 6,0 s; 7 s → 16690 pendentes, mais antigo 6,8 s; 8 s → 18594 pendentes, mais antigo 7,7 s.
- Repetição 3 (9 leituras): 0 s → 4320 pendentes, mais antigo 1,6 s; 1 s → 6170 pendentes, mais antigo 2,3 s; 2 s → 8220 pendentes, mais antigo 3,0 s; 3 s → 10294 pendentes, mais antigo 3,8 s; 4 s → 12296 pendentes, mais antigo 4,5 s; 5 s → 14424 pendentes, mais antigo 5,3 s; 6 s → 16760 pendentes, mais antigo 6,0 s; 7 s → 19012 pendentes, mais antigo 6,8 s; 8 s → 21396 pendentes, mais antigo 7,6 s.

### Bloco 9: carteira quente (hot), 3 instâncias, 64 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 96            | 662,25   | 749,11   | 807,41   | 833,41      | 764                            | 764                  | 64            | 0,00 %       | 2,7                             | 244                       |
| 2         | 8,0        | 96            | 654,34   | 733,08   | 772,54   | 800,45      | 767                            | 767                  | 64            | 0,00 %       | 4,5                             | 228                       |
| 3         | 8,0        | 93            | 690,46   | 773,54   | 808,74   | 837,86      | 741                            | 741                  | 64            | 0,00 %       | 4,5                             | 232                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 94, último 93, mínimo 87, máximo 100.
- Repetição 2 (8 segundos): primeiro segundo 91, último 96, mínimo 91, máximo 98.
- Repetição 3 (8 segundos): primeiro segundo 98, último 91, mínimo 86, máximo 98.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 764                                               | nenhum           |
| 2         | 200 × 767                                               | nenhum           |
| 3         | 200 × 741                                               | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------- | --------------- | --------------- | --------------- |
| 1         | 1530,0 / 47,8 | 21,9 / 0,7      | 18,9 / 0,6      | 18,7 / 0,6      |
| 2         | 1451,2 / 45,4 | 20,3 / 0,6      | 20,3 / 0,6      | 18,3 / 0,6      |
| 3         | 1709,1 / 53,4 | 16,9 / 0,5      | 20,4 / 0,6      | 20,2 / 0,6      |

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
| 1         | 1639             | 325,97     | 100,00 %      | 99,45 %        | 41,73 %         | 0,00 %           | ≤ 250            | ≤ 1000           | ≤ 1000           |
| 2         | 1647             | 323,45     | 100,00 %      | 99,76 %        | 41,35 %         | 0,00 %           | ≤ 250            | ≤ 1000           | ≤ 1000           |
| 3         | 1593             | 334,85     | 100,00 %      | 99,75 %        | 46,45 %         | 0,00 %           | ≤ 250            | ≤ 1000           | ≤ 1000           |

Linha de base, sem disputa por construção (bloco 8, `distinct` com 3 instâncias e 64 clientes): repetição 1: média 3,88 ms, p99 ≤ 10 ms; repetição 2: média 3,81 ms, p99 ≤ 10 ms; repetição 3: média 3,05 ms, p99 ≤ 10 ms. O que passa disso é disputa pela trava.

Neste bloco todos os clientes disputam uma carteira. Parte da espera de um pedido é pela conexão do pool, que nenhuma métrica separa: a latência do cliente soma as duas esperas, e `wallet_lock_wait_seconds` enxerga só a da trava.

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 1530              | 259,00   | 487,00   | 508,00   | 514,00      | 978               | 70,6                                | —          |
| 2         | 1534              | 256,00   | 491,00   | 513,00   | 518,00      | 1019              | 16,1                                | —          |
| 3         | 1482              | 263,00   | 491,00   | 511,00   | 519,00      | 1005              | 13,8                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 94                                        | 0,5                                                             |
| 2         | 94                                        | 0,5                                                             |
| 3         | 84                                        | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 1710                  | 1530                 | não comparável                     | não comparável   | não comparável   |
| 2         | 1714                  | 1534                 | não comparável                     | não comparável   | não comparável   |
| 3         | 1660                  | 1482                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 54 pendentes, mais antigo 0,3 s; 1 s → 38 pendentes, mais antigo 0,2 s; 2 s → 26 pendentes, mais antigo 0,1 s; 3 s → 8 pendentes, mais antigo 0,1 s; 4 s → 94 pendentes, mais antigo 0,5 s; 5 s → 84 pendentes, mais antigo 0,4 s; 6 s → 62 pendentes, mais antigo 0,3 s; 7 s → 44 pendentes, mais antigo 0,2 s; 8 s → 26 pendentes, mais antigo 0,1 s.
- Repetição 2 (9 leituras): 0 s → 52 pendentes, mais antigo 0,3 s; 1 s → 30 pendentes, mais antigo 0,2 s; 2 s → 20 pendentes, mais antigo 0,1 s; 3 s → 4 pendentes, mais antigo 0,0 s; 4 s → 94 pendentes, mais antigo 0,5 s; 5 s → 76 pendentes, mais antigo 0,4 s; 6 s → 60 pendentes, mais antigo 0,3 s; 7 s → 40 pendentes, mais antigo 0,2 s; 8 s → 20 pendentes, mais antigo 0,1 s.
- Repetição 3 (9 leituras): 0 s → 50 pendentes, mais antigo 0,3 s; 1 s → 36 pendentes, mais antigo 0,2 s; 2 s → 20 pendentes, mais antigo 0,1 s; 3 s → 2 pendentes, mais antigo 0,0 s; 4 s → 84 pendentes, mais antigo 0,5 s; 5 s → 68 pendentes, mais antigo 0,4 s; 6 s → 56 pendentes, mais antigo 0,3 s; 7 s → 38 pendentes, mais antigo 0,2 s; 8 s → 18 pendentes, mais antigo 0,1 s.

### Bloco 10: carteiras frias ao lado de uma quente (hot-cold), 3 instâncias, 4 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 258           | 14,82    | 19,65    | 23,40    | 62,21       | 2065                           | 2065                 | 4             | 0,00 %       | 5,1                             | 350                       |
| 2         | 8,0        | 269           | 14,05    | 19,13    | 24,29    | 123,10      | 2153                           | 2153                 | 4             | 0,00 %       | 4,7                             | 341                       |
| 3         | 8,0        | 280           | 13,94    | 16,96    | 20,31    | 30,06       | 2243                           | 2243                 | 4             | 0,00 %       | 7,0                             | 325                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 264, último 249, mínimo 226, máximo 275.
- Repetição 2 (8 segundos): primeiro segundo 208, último 266, mínimo 208, máximo 294.
- Repetição 3 (8 segundos): primeiro segundo 284, último 277, mínimo 266, máximo 295.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 2065                                              | nenhum           |
| 2         | 200 × 2153                                              | nenhum           |
| 3         | 200 × 2243                                              | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------- | --------------- | --------------- | --------------- |
| 1         | 1797,7 / 56,2 | 45,7 / 1,4      | 30,2 / 0,9      | 32,3 / 1,0      |
| 2         | 1694,6 / 53,0 | 55,5 / 1,7      | 31,8 / 1,0      | 33,9 / 1,1      |
| 3         | 1786,1 / 55,8 | 45,7 / 1,4      | 29,1 / 0,9      | 38,3 / 1,2      |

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
| 1         | 2061             | 1,10       | 0,00 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 2,5            | ≤ 2,5            |
| 2         | 2151             | 1,10       | 0,05 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 2,5            | ≤ 2,5            |
| 3         | 2239             | 1,08       | 0,04 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 2,5            | ≤ 2,5            |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 4128              | 272,00   | 495,00   | 514,00   | 527,00      | 455               | 14,5                                | —          |
| 2         | 4304              | 268,00   | 496,00   | 515,00   | 525,00      | 507               | 22,3                                | —          |
| 3         | 4488              | 283,00   | 494,00   | 517,00   | 528,00      | 327               | 21,3                                | —          |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 36 para 244 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 200                                       | 0,4                                                             |
| 2         | 240                                       | 0,4                                                             |
| 3         | 244                                       | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 4130                  | 4128                 | não comparável                     | não comparável   | não comparável   |
| 2         | 4312                  | 4304                 | não comparável                     | não comparável   | não comparável   |
| 3         | 4530                  | 4488                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 36 pendentes, mais antigo 0,1 s; 1 s → 198 pendentes, mais antigo 0,4 s; 2 s → 24 pendentes, mais antigo 0,0 s; 3 s → 200 pendentes, mais antigo 0,3 s; 4 s → 184 pendentes, mais antigo 0,3 s; 5 s → 28 pendentes, mais antigo 0,1 s; 6 s → 176 pendentes, mais antigo 0,4 s; 7 s → 80 pendentes, mais antigo 0,2 s; 8 s → 66 pendentes, mais antigo 0,1 s.
- Repetição 2 (9 leituras): 0 s → 34 pendentes, mais antigo 0,1 s; 1 s → 116 pendentes, mais antigo 0,4 s; 2 s → 38 pendentes, mais antigo 0,1 s; 3 s → 240 pendentes, mais antigo 0,4 s; 4 s → 38 pendentes, mais antigo 0,1 s; 5 s → 192 pendentes, mais antigo 0,3 s; 6 s → 208 pendentes, mais antigo 0,4 s; 7 s → 48 pendentes, mais antigo 0,1 s; 8 s → 40 pendentes, mais antigo 0,1 s.
- Repetição 3 (9 leituras): 0 s → 36 pendentes, mais antigo 0,1 s; 1 s → 240 pendentes, mais antigo 0,4 s; 2 s → 40 pendentes, mais antigo 0,1 s; 3 s → 240 pendentes, mais antigo 0,4 s; 4 s → 148 pendentes, mais antigo 0,3 s; 5 s → 66 pendentes, mais antigo 0,1 s; 6 s → 150 pendentes, mais antigo 0,3 s; 7 s → 214 pendentes, mais antigo 0,4 s; 8 s → 244 pendentes, mais antigo 0,5 s.

### Bloco 11: carteiras frias ao lado de uma quente (hot-cold), 3 instâncias, 64 clientes

#### Repetições (clientes das carteiras frias)

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 268           | 14,30    | 18,22    | 24,92    | 98,22       | 2142                           | 2142                 | 4             | 0,00 %       | 6,4                             | 535                       |
| 2         | 8,0        | 233           | 15,53    | 25,88    | 36,82    | 93,24       | 1865                           | 1865                 | 4             | 0,00 %       | 6,3                             | 492                       |
| 3         | 8,0        | 251           | 15,35    | 20,00    | 24,50    | 51,22       | 2005                           | 2005                 | 4             | 0,00 %       | 9,2                             | 489                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 237, último 263, mínimo 237, máximo 284.
- Repetição 2 (8 segundos): primeiro segundo 250, último 142, mínimo 142, máximo 266.
- Repetição 3 (8 segundos): primeiro segundo 206, último 271, mínimo 206, máximo 271.

#### Erros por status e código (clientes das carteiras frias)

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 2142                                              | nenhum           |
| 2         | 200 × 1865                                              | nenhum           |
| 3         | 200 × 2005                                              | nenhum           |

#### Carteiras frias com e sem a carteira quente

Mediana das repetições e, entre parênteses, o mínimo e o máximo. A linha de base são os mesmos clientes das frias, nas mesmas instâncias, sem a carteira quente. Num laço fechado a vazão das frias é o número de clientes delas ÷ a latência: ela cai porque cada pedido demora mais.

| Clientes                                     | Bloco | Número de clientes | Vazão (req/s) | p50 (ms)               | p95 (ms)                | p99 (ms)                | Taxa de erro (%) | 503 (total) |
| -------------------------------------------- | ----- | ------------------ | ------------- | ---------------------- | ----------------------- | ----------------------- | ---------------- | ----------- |
| frias, sem a carteira quente (linha de base) | 10    | 4                  | 269 (258–280) | 14,05 (13,94–14,82)    | 19,13 (16,96–19,65)     | 23,40 (20,31–24,29)     | 0,00 (0,00–0,00) | 0           |
| frias, com a carteira quente                 | 11    | 4                  | 251 (233–268) | 15,35 (14,30–15,53)    | 20,00 (18,22–25,88)     | 24,92 (24,50–36,82)     | 0,00 (0,00–0,00) | 0           |
| carteira quente                              | 11    | 60                 | 85 (78–92)    | 698,12 (651,14–706,45) | 822,70 (734,78–1266,38) | 899,34 (768,66–1403,23) | 0,00 (0,00–0,00) | 0           |

#### Clientes da carteira quente (60)

| Repetição | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | Respostas por status HTTP | Erros por código |
| --------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------- | ---------------- |
| 1         | 92            | 651,14   | 734,78   | 768,66   | 809,46      | 738                            | 738                  | 60            | 0,00 %       | 200 × 738                 | nenhum           |
| 2         | 78            | 706,45   | 1266,38  | 1403,23  | 1441,39     | 624                            | 624                  | 60            | 0,00 %       | 200 × 624                 | nenhum           |
| 3         | 85            | 698,12   | 822,70   | 899,34   | 918,05      | 678                            | 678                  | 60            | 0,00 %       | 200 × 678                 | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------- | --------------- | --------------- | --------------- |
| 1         | 1841,4 / 57,5 | 59,3 / 1,9      | 44,0 / 1,4      | 43,6 / 1,4      |
| 2         | 2050,8 / 64,1 | 56,8 / 1,8      | 35,6 / 1,1      | 34,5 / 1,1      |
| 3         | 2068,4 / 64,6 | 58,8 / 1,8      | 41,0 / 1,3      | 40,8 / 1,3      |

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
| 1         | 3720             | 135,02     | 42,53 %       | 41,48 %        | 14,22 %         | 0,00 %           | ≤ 2,5            | ≤ 1000           | ≤ 1000           |
| 2         | 3210             | 158,13     | 42,02 %       | 40,87 %        | 19,63 %         | 0,00 %           | ≤ 2,5            | ≤ 1000           | ≤ 2500           |
| 3         | 3461             | 145,93     | 42,27 %       | 41,03 %        | 18,81 %         | 0,00 %           | ≤ 2,5            | ≤ 1000           | ≤ 1000           |

Neste bloco as falhas transitórias por motivo e a espera de trava somam as carteiras frias e a quente: as métricas são por instância, não por carteira. Uma carteira fria nunca tem dois pedidos em voo, então um 503 de uma fria não vem de espera pela trava dela: vem do pool (`POOL_EXHAUSTED`) ou do banco. A espera por uma conexão do pool não aparece em nenhuma métrica: está só na latência do cliente.

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 5760              | 310,00   | 510,00   | 524,00   | 533,00      | 1161              | 23,3                                | inclui o limite do emulador |
| 2         | 4980              | 197,00   | 494,00   | 517,00   | 535,00      | 1299              | 25,0                                | —                           |
| 3         | 5362              | 127,00   | 485,00   | 508,00   | 522,00      | 1117              | 26,6                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 310 para 348 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 352                                       | 0,5                                                             |
| 2         | 312                                       | 0,4                                                             |
| 3         | 348                                       | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 5974                  | 5760                 | não comparável                     | não comparável   | não comparável   |
| 2         | 5330                  | 4980                 | não comparável                     | não comparável   | não comparável   |
| 3         | 5772                  | 5362                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 128 pendentes, mais antigo 0,2 s; 1 s → 146 pendentes, mais antigo 0,2 s; 2 s → 352 pendentes, mais antigo 0,5 s; 3 s → 264 pendentes, mais antigo 0,4 s; 4 s → 254 pendentes, mais antigo 0,3 s; 5 s → 240 pendentes, mais antigo 0,3 s; 6 s → 108 pendentes, mais antigo 0,2 s; 7 s → 328 pendentes, mais antigo 0,5 s; 8 s → 314 pendentes, mais antigo 0,5 s.
- Repetição 2 (9 leituras): 0 s → 296 pendentes, mais antigo 0,4 s; 1 s → 46 pendentes, mais antigo 0,1 s; 2 s → 214 pendentes, mais antigo 0,3 s; 3 s → 312 pendentes, mais antigo 0,4 s; 4 s → 230 pendentes, mais antigo 0,3 s; 5 s → 60 pendentes, mais antigo 0,1 s; 6 s → 98 pendentes, mais antigo 0,2 s; 7 s → 164 pendentes, mais antigo 0,4 s; 8 s → 64 pendentes, mais antigo 0,2 s.
- Repetição 3 (9 leituras): 0 s → 310 pendentes, mais antigo 0,5 s; 1 s → 26 pendentes, mais antigo 0,1 s; 2 s → 206 pendentes, mais antigo 0,3 s; 3 s → 52 pendentes, mais antigo 0,1 s; 4 s → 120 pendentes, mais antigo 0,2 s; 5 s → 40 pendentes, mais antigo 0,1 s; 6 s → 92 pendentes, mais antigo 0,1 s; 7 s → 114 pendentes, mais antigo 0,2 s; 8 s → 348 pendentes, mais antigo 0,5 s.

### Bloco 12: mistura com replays, conflitos e reversão (mixed), 3 instâncias, 64 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (operações/s; um par disputado conta como uma operação) | Pedidos HTTP/s | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------------------------------------------------------- | -------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 1100                                                          | 1128           | 40,56    | 180,57   | 277,18   | 452,07      | 8797                           | 8797                 | 64            | 0,00 %       | 20,3                            | 1291                      |
| 2         | 8,0        | 950                                                           | 975            | 44,78    | 230,94   | 372,09   | 638,02      | 7601                           | 7601                 | 64            | 0,00 %       | 15,4                            | 1173                      |
| 3         | 8,0        | 1091                                                          | 1119           | 41,17    | 187,87   | 299,26   | 519,52      | 8725                           | 8725                 | 64            | 0,00 %       | 21,5                            | 1286                      |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 1052, último 1132, mínimo 1039, máximo 1154.
- Repetição 2 (8 segundos): primeiro segundo 1025, último 902, mínimo 834, máximo 1025.
- Repetição 3 (8 segundos): primeiro segundo 1019, último 1222, mínimo 1019, máximo 1222.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código                                                                            |
| --------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| 1         | 200 × 6633; 409 × 897; 422 × 1267                       | IDEMPOTENCY_KEY_CONFLICT × 897; INSUFFICIENT_FUNDS × 974; REFERENCE_ALREADY_REVERSED × 293  |
| 2         | 200 × 5713; 409 × 776; 422 × 1112                       | IDEMPOTENCY_KEY_CONFLICT × 776; INSUFFICIENT_FUNDS × 861; REFERENCE_ALREADY_REVERSED × 251  |
| 3         | 200 × 6508; 409 × 897; 422 × 1320                       | IDEMPOTENCY_KEY_CONFLICT × 897; INSUFFICIENT_FUNDS × 1022; REFERENCE_ALREADY_REVERSED × 298 |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------- | --------------- | --------------- | --------------- |
| 1         | 2626,3 / 82,1 | 91,1 / 2,8      | 93,5 / 2,9      | 94,3 / 2,9      |
| 2         | 2639,9 / 82,5 | 87,6 / 2,7      | 85,4 / 2,7      | 85,0 / 2,7      |
| 3         | 2783,4 / 87,0 | 93,0 / 2,9      | 87,9 / 2,7      | 90,8 / 2,8      |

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
| 1         | 6600             | 46,34      | 81,08 %       | 30,70 %        | 0,00 %          | 0,00 %           | ≤ 50             | ≤ 250            | ≤ 250            |
| 2         | 5854             | 55,67      | 82,15 %       | 34,16 %        | 0,02 %          | 0,00 %           | ≤ 50             | ≤ 250            | ≤ 500            |
| 3         | 6637             | 46,65      | 81,75 %       | 29,08 %        | 0,00 %          | 0,00 %           | ≤ 50             | ≤ 250            | ≤ 500            |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 11666             | 5171,00  | 13272,00 | 14272,00 | 14509,00    | 14680             | 24,5                                | inclui o limite do emulador |
| 2         | 10064             | 4310,00  | 7604,00  | 8215,00  | 8347,00     | 8589              | 46,6                                | inclui o limite do emulador |
| 3         | 11535             | 4977,00  | 8608,00  | 9142,00  | 9267,00     | 9424              | 42,7                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 496 para 6998 na repetição 1; pendentes de 660 para 5126 na repetição 2; pendentes de 771 para 6686 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 6998                                      | 4,7                                                             |
| 2         | 5126                                      | 4,2                                                             |
| 3         | 6686                                      | 4,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 12222                 | 11666                | não comparável                     | não comparável   | não comparável   |
| 2         | 10790                 | 10064                | não comparável                     | não comparável   | não comparável   |
| 3         | 12359                 | 11535                | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 496 pendentes, mais antigo 0,4 s; 1 s → 1006 pendentes, mais antigo 0,8 s; 2 s → 1572 pendentes, mais antigo 1,2 s; 3 s → 2273 pendentes, mais antigo 1,7 s; 4 s → 3043 pendentes, mais antigo 2,1 s; 5 s → 3955 pendentes, mais antigo 2,7 s; 6 s → 4939 pendentes, mais antigo 3,3 s; 7 s → 5984 pendentes, mais antigo 4,0 s; 8 s → 6998 pendentes, mais antigo 4,7 s.
- Repetição 2 (9 leituras): 0 s → 660 pendentes, mais antigo 0,5 s; 1 s → 977 pendentes, mais antigo 0,7 s; 2 s → 1373 pendentes, mais antigo 1,1 s; 3 s → 1862 pendentes, mais antigo 1,5 s; 4 s → 2414 pendentes, mais antigo 1,9 s; 5 s → 2961 pendentes, mais antigo 2,4 s; 6 s → 3687 pendentes, mais antigo 3,0 s; 7 s → 4390 pendentes, mais antigo 3,6 s; 8 s → 5126 pendentes, mais antigo 4,2 s.
- Repetição 3 (9 leituras): 0 s → 771 pendentes, mais antigo 0,6 s; 1 s → 1167 pendentes, mais antigo 0,9 s; 2 s → 1674 pendentes, mais antigo 1,3 s; 3 s → 2319 pendentes, mais antigo 1,7 s; 4 s → 3022 pendentes, mais antigo 2,2 s; 5 s → 3868 pendentes, mais antigo 2,7 s; 6 s → 4750 pendentes, mais antigo 3,3 s; 7 s → 5719 pendentes, mais antigo 3,9 s; 8 s → 6686 pendentes, mais antigo 4,5 s.

### Bloco 13: entrada pela fila (queue), 3 instâncias

#### Repetições

| Repetição | Duração (s) | Vazão (msg/s) | Fração não aplicada | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ----------- | ------------- | ------------------- | ------------------------------- | ------------------------- |
| 1         | 6,5         | 310           | 0,00 %              | 8,7                             | 361                       |
| 2         | 7,3         | 276           | 0,00 %              | 7,0                             | 349                       |
| 3         | 8,1         | 246           | 0,00 %              | 5,0                             | 296                       |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------- | --------------- | --------------- | --------------- |
| 1         | 1906,1 / 59,6 | 56,5 / 1,8      | 61,6 / 1,9      | 67,6 / 2,1      |
| 2         | 1826,2 / 57,1 | 50,1 / 1,6      | 52,3 / 1,6      | 54,8 / 1,7      |
| 3         | 1831,7 / 57,2 | 45,8 / 1,4      | 46,5 / 1,5      | 45,8 / 1,4      |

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
| 1         | 2000             | 1,29       | 0,80 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 2,5            | ≤ 5              |
| 2         | 2000             | 1,25       | 0,20 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 2,5            | ≤ 5              |
| 3         | 2000             | 1,22       | 0,35 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 2,5            | ≤ 5              |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai da última mensagem aplicada até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 4000              | 138,00   | 214,00   | 223,00   | 239,00      | 310               | 41,8                                | —          |
| 2         | 4000              | 180,00   | 555,00   | 603,00   | 637,00      | 377               | 19,0                                | —          |
| 3         | 4000              | 143,00   | 409,00   | 452,00   | 515,00      | 345               | 20,1                                | —          |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 100 para 142 na repetição 1. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 142                                       | 0,2                                                             |
| 2         | 196                                       | 0,6                                                             |
| 3         | 132                                       | 0,4                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |
| 2         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |
| 3         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo, do primeiro envio até a quietude):

- Repetição 1 (8 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 60 pendentes, mais antigo 0,1 s; 2 s → 118 pendentes, mais antigo 0,2 s; 3 s → 62 pendentes, mais antigo 0,1 s; 4 s → 106 pendentes, mais antigo 0,2 s; 5 s → 60 pendentes, mais antigo 0,1 s; 6 s → 142 pendentes, mais antigo 0,2 s; 7 s → 0 pendentes, mais antigo 0,0 s.
- Repetição 2 (8 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 196 pendentes, mais antigo 0,5 s; 2 s → 182 pendentes, mais antigo 0,6 s; 3 s → 122 pendentes, mais antigo 0,2 s; 4 s → 72 pendentes, mais antigo 0,1 s; 5 s → 114 pendentes, mais antigo 0,2 s; 6 s → 114 pendentes, mais antigo 0,2 s; 7 s → 80 pendentes, mais antigo 0,2 s.
- Repetição 3 (9 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 132 pendentes, mais antigo 0,4 s; 2 s → 80 pendentes, mais antigo 0,4 s; 3 s → 68 pendentes, mais antigo 0,4 s; 4 s → 86 pendentes, mais antigo 0,2 s; 5 s → 68 pendentes, mais antigo 0,1 s; 6 s → 96 pendentes, mais antigo 0,2 s; 7 s → 90 pendentes, mais antigo 0,2 s; 8 s → 62 pendentes, mais antigo 0,1 s.

#### Fila

| Repetição | Mensagens enviadas | Duplicatas enviadas | Entregas duplicadas vistas (`duplicate_deliveries_total`) | Mensagens na DLQ | Retentativas (informativo) | Envio (ms) | Do último envio à última aplicada (ms) |
| --------- | ------------------ | ------------------- | --------------------------------------------------------- | ---------------- | -------------------------- | ---------- | -------------------------------------- |
| 1         | 2000               | 200                 | 200                                                       | 0                | 0                          | 1225       | 5236                                   |
| 2         | 2000               | 200                 | 200                                                       | 0                | 0                          | 1807       | 5449                                   |
| 3         | 2000               | 200                 | 200                                                       | 0                | 0                          | 2990       | 5149                                   |

As retentativas de entrega são informativas: registradas, não conferidas. O tempo até aplicar (relógio do host: instante de `processed_at` da inbox menos o envio do lote) é sobretudo tempo em fila, porque a fila é despejada de uma vez. O tratamento por mensagem vem do histograma `queue_message_handling_seconds` e é aproximado pelas faixas.

| Repetição | Mensagens com tempo | Tempo até aplicar p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Tratamento por mensagem, média (ms) | p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | ------------------- | -------------------------- | -------- | -------- | ----------- | ----------------------------------- | ---------------- | ---------------- | ---------------- |
| 1         | 2000                | 2994,00                    | 5108,00  | 5273,00  | 5305,00     | 52,64                               | ≤ 100            | ≤ 100            | ≤ 100            |
| 2         | 2000                | 3455,00                    | 5381,00  | 5493,00  | 5541,00     | 57,13                               | ≤ 100            | ≤ 100            | ≤ 250            |
| 3         | 2000                | 4071,00                    | 5166,00  | 5240,00  | 5273,00     | 62,87                               | ≤ 100            | ≤ 250            | ≤ 250            |

## 6. Corretude

✓ a conferência passou; ✗ falhou; — não rodou nessa repetição (o bloco não chegou lá). O detalhe traz só contagens e ids de carteira, nunca valores; "not exercised" quer dizer que a conferência não teve nenhum caso para olhar, e isso é falha.

Nenhuma falha.

### Bloco 1: carteiras distintas (distinct), 1 instância, 1 cliente

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                    |
| ---------------------------------------- | ------ | ------ | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| requests in the window                   | ✓      | ✓      | ✓      | 584 started in the window (latency and outcomes), 584 finished in it (throughput), 1 in flight at its end, 716 sent                                               |
| requests answered as expected            | ✓      | ✓      | ✓      | 584 of 584 requests started in the window had the success their operation expects; at least 50% required                                                          |
| instances running                        | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                             |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                   |
| balance equals ledger                    | ✓      | ✓      | ✓      | 4 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 4 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                | ✓      | ✓      | ✓      | 4 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 720 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                         |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                        |
| outbox published                         | ✓      | ✓      | ✓      | 1440 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once            | ✓      | ✓      | ✓      | 1440 events for 720 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                       |
| at least one transaction applied         | ✓      | ✓      | ✓      | 716 transactions PROCESSED on 4 wallets                                                                                                                           |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                         |
| answers as their operation expects       | ✓      | ✓      | ✓      | 716 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database               | ✓      | ✓      | ✓      | 716 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 716 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 4 wallets, 0 differ                                                                                                                                               |
| instance metrics read                    | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                 |

### Bloco 2: carteiras distintas (distinct), 1 instância, 32 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                      |
| ---------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| requests in the window                   | ✓      | ✓      | ✓      | 4640 started in the window (latency and outcomes), 4640 finished in it (throughput), 32 in flight at its end, 5854 sent                                             |
| requests answered as expected            | ✓      | ✓      | ✓      | 4640 of 4640 requests started in the window had the success their operation expects; at least 50% required                                                          |
| instances running                        | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                               |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                     |
| balance equals ledger                    | ✓      | ✓      | ✓      | 128 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 128 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                | ✓      | ✓      | ✓      | 128 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 5982 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                  |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                  |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                           |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                          |
| outbox published                         | ✓      | ✓      | ✓      | 16354 outbox rows, 0 unpublished                                                                                                                                    |
| outbox holds every event once            | ✓      | ✓      | ✓      | 11964 events for 5982 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                         |
| at least one transaction applied         | ✓      | ✓      | ✓      | 5854 transactions PROCESSED on 128 wallets                                                                                                                          |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                           |
| answers as their operation expects       | ✓      | ✓      | ✓      | 5854 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                   |
| answers match the database               | ✓      | ✓      | ✓      | 5854 answers compared, 0 differ                                                                                                                                     |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 5854 stored, 0 not sent                                                                                                                                             |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 128 wallets, 0 differ                                                                                                                                               |
| instance metrics read                    | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                   |

### Bloco 3: carteira quente (hot), 1 instância, 32 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ---------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                   | ✓      | ✓      | ✓      | 905 started in the window (latency and outcomes), 905 finished in it (throughput), 32 in flight at its end, 1157 sent                                              |
| requests answered as expected            | ✓      | ✓      | ✓      | 905 of 905 requests started in the window had the success their operation expects; at least 50% required                                                           |
| instances running                        | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                              |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                    | ✓      | ✓      | ✓      | 1 wallets, 0 differ                                                                                                                                                |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 1 wallets, 0 broken                                                                                                                                                |
| reconciliation consistent                | ✓      | ✓      | ✓      | 1 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                        |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 1158 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                         | ✓      | ✓      | ✓      | 40506 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once            | ✓      | ✓      | ✓      | 2316 events for 1158 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied         | ✓      | ✓      | ✓      | 1157 transactions PROCESSED on 1 wallets                                                                                                                           |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers as their operation expects       | ✓      | ✓      | ✓      | 1157 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database               | ✓      | ✓      | ✓      | 1157 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 1157 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 1 wallets, 0 differ                                                                                                                                                |
| instance metrics read                    | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 4: carteiras frias ao lado de uma quente (hot-cold), 1 instância, 4 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ---------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                   | ✓      | ✓      | ✓      | 2391 started in the window (latency and outcomes), 2391 finished in it (throughput), 4 in flight at its end, 2971 sent                                             |
| requests answered as expected            | ✓      | ✓      | ✓      | 2391 of 2391 requests started in the window had the success their operation expects; at least 50% required                                                         |
| instances running                        | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                              |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                    | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 16 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                | ✓      | ✓      | ✓      | 16 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 2987 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                         | ✓      | ✓      | ✓      | 51236 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once            | ✓      | ✓      | ✓      | 5974 events for 2987 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied         | ✓      | ✓      | ✓      | 2971 transactions PROCESSED on 16 wallets                                                                                                                          |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers as their operation expects       | ✓      | ✓      | ✓      | 2971 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database               | ✓      | ✓      | ✓      | 2971 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 2971 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                               |
| instance metrics read                    | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 5: carteiras frias ao lado de uma quente (hot-cold), 1 instância, 64 clientes

| Conferência                                | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ------------------------------------------ | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                     | ✓      | ✓      | ✓      | 2196 started in the window (latency and outcomes), 2196 finished in it (throughput), 4 in flight at its end, 2772 sent                                             |
| requests answered as expected              | ✓      | ✓      | ✓      | 2196 of 2196 requests started in the window had the success their operation expects; at least 50% required                                                         |
| requests in the window (hot wallet)        | ✓      | ✓      | ✓      | 761 started in the window (latency and outcomes), 761 finished in it (throughput), 60 in flight at its end, 1020 sent                                              |
| requests answered as expected (hot wallet) | ✓      | ✓      | ✓      | 761 of 761 requests started in the window had the success their operation expects; at least 50% required                                                           |
| instances running                          | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                              |
| quiet after the load                       | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                      | ✓      | ✓      | ✓      | 17 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                      | ✓      | ✓      | ✓      | 17 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                  | ✓      | ✓      | ✓      | 17 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction   | ✓      | ✓      | ✓      | 3809 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                        | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                        | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced                | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                           | ✓      | ✓      | ✓      | 70980 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once              | ✓      | ✓      | ✓      | 7618 events for 3809 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                                | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied           | ✓      | ✓      | ✓      | 3792 transactions PROCESSED on 17 wallets                                                                                                                          |
| unknown outcomes resolved                  | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers as their operation expects         | ✓      | ✓      | ✓      | 3792 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database                 | ✓      | ✓      | ✓      | 3792 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send     | ✓      | ✓      | ✓      | 3792 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums           | ✓      | ✓      | ✓      | 17 wallets, 0 differ                                                                                                                                               |
| instance metrics read                      | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 6: mistura com replays, conflitos e reversão (mixed), 1 instância, 32 clientes

| Conferência                                          | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ---------------------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                               | ✓      | ✓      | ✓      | 5752 started in the window (latency and outcomes), 5752 finished in it (throughput), 32 in flight at its end, 7031 sent                                            |
| requests answered as expected                        | ✓      | ✓      | ✓      | 5752 of 5752 requests started in the window had the success their operation expects; at least 50% required                                                         |
| instances running                                    | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                              |
| quiet after the load                                 | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                                | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                                | ✓      | ✓      | ✓      | 16 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                            | ✓      | ✓      | ✓      | 16 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction             | ✓      | ✓      | ✓      | 5149 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                                  | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                                  | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced                          | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                                     | ✓      | ✓      | ✓      | 94794 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once                        | ✓      | ✓      | ✓      | 9636 events for 5149 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                                          | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied                     | ✓      | ✓      | ✓      | 4471 transactions PROCESSED on 16 wallets                                                                                                                          |
| unknown outcomes resolved                            | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers match the database                           | ✓      | ✓      | ✓      | 5133 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send               | ✓      | ✓      | ✓      | 5133 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums                     | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                               |
| answers as their operation expects                   | ✓      | ✓      | ✓      | 4769 new transactions settled, 0 unlike their kind expects; 0 first answers marked as replays                                                                      |
| replays return the original                          | ✓      | ✓      | ✓      | 1387 replays compared, 0 differ, 0 without an answer                                                                                                               |
| key conflicts applied nothing                        | ✓      | ✓      | ✓      | 693 conflicts, 0 not answered 409 IDEMPOTENCY_KEY_CONFLICT, 0 without an answer; 0 keys no longer holding the original transaction                                 |
| contested refunds: one applied, one already reversed | ✓      | ✓      | ✓      | 182 refunds sent twice at once: 182 with one applied and one rejected as already reversed, 0 otherwise, 0 with a request never stored, 0 unresolved                |
| no reference reversed twice                          | ✓      | ✓      | ✓      | 684 processed reversals, 0 references reversed more than once                                                                                                      |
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
| outbox published                         | ✓      | ✓      | ✓      | 116640 outbox rows, 0 unpublished                                                                                                                                  |
| outbox holds every event once            | ✓      | ✓      | ✓      | 4100 events for 2050 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied         | ✓      | ✓      | ✓      | 2000 transactions PROCESSED on 50 wallets                                                                                                                          |
| every message applied once               | ✓      | ✓      | ✓      | 2000 messages: 0 not processed in the inbox, 0 without exactly one transaction, 0 not PROCESSED                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 2000 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 50 wallets, 0 differ                                                                                                                                               |
| no message dead-lettered                 | ✓      | ✓      | ✓      | 0 more in the dead-letter queue than before the repetition, 0 in it; queue_messages_dead_lettered_total grew by 0                                                  |
| duplicate deliveries counted             | ✓      | ✓      | ✓      | 200 duplicates sent, 200 counted by duplicate_deliveries_total                                                                                                     |
| instance metrics read                    | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 8: carteiras distintas (distinct), 3 instâncias, 64 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                       |
| ---------------------------------------- | ------ | ------ | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| requests in the window                   | ✓      | ✓      | ✓      | 9304 started in the window (latency and outcomes), 9304 finished in it (throughput), 64 in flight at its end, 11565 sent                                             |
| requests answered as expected            | ✓      | ✓      | ✓      | 9304 of 9304 requests started in the window had the success their operation expects; at least 50% required                                                           |
| instances running                        | ✓      | ✓      | ✓      | 3 instances, 0 exited                                                                                                                                                |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                      |
| balance equals ledger                    | ✓      | ✓      | ✓      | 256 wallets, 0 differ                                                                                                                                                |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 256 wallets, 0 broken                                                                                                                                                |
| reconciliation consistent                | ✓      | ✓      | ✓      | 256 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                        |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 11821 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                  |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                   |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                            |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                           |
| outbox published                         | ✓      | ✓      | ✓      | 148482 outbox rows, 0 unpublished                                                                                                                                    |
| outbox holds every event once            | ✓      | ✓      | ✓      | 23642 events for 11821 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                          |
| at least one transaction applied         | ✓      | ✓      | ✓      | 11565 transactions PROCESSED on 256 wallets                                                                                                                          |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                            |
| answers as their operation expects       | ✓      | ✓      | ✓      | 11565 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                   |
| answers match the database               | ✓      | ✓      | ✓      | 11565 answers compared, 0 differ                                                                                                                                     |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 11565 stored, 0 not sent                                                                                                                                             |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 256 wallets, 0 differ                                                                                                                                                |
| instance metrics read                    | ✓      | ✓      | ✓      | 3 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                    |

### Bloco 9: carteira quente (hot), 3 instâncias, 64 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ---------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                   | ✓      | ✓      | ✓      | 764 started in the window (latency and outcomes), 764 finished in it (throughput), 64 in flight at its end, 1007 sent                                              |
| requests answered as expected            | ✓      | ✓      | ✓      | 764 of 764 requests started in the window had the success their operation expects; at least 50% required                                                           |
| instances running                        | ✓      | ✓      | ✓      | 3 instances, 0 exited                                                                                                                                              |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                    | ✓      | ✓      | ✓      | 1 wallets, 0 differ                                                                                                                                                |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 1 wallets, 0 broken                                                                                                                                                |
| reconciliation consistent                | ✓      | ✓      | ✓      | 1 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                        |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 1008 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                         | ✓      | ✓      | ✓      | 204442 outbox rows, 0 unpublished                                                                                                                                  |
| outbox holds every event once            | ✓      | ✓      | ✓      | 2016 events for 1008 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied         | ✓      | ✓      | ✓      | 1007 transactions PROCESSED on 1 wallets                                                                                                                           |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers as their operation expects       | ✓      | ✓      | ✓      | 1007 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database               | ✓      | ✓      | ✓      | 1007 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 1007 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 1 wallets, 0 differ                                                                                                                                                |
| instance metrics read                    | ✓      | ✓      | ✓      | 3 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 10: carteiras frias ao lado de uma quente (hot-cold), 3 instâncias, 4 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ---------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                   | ✓      | ✓      | ✓      | 2065 started in the window (latency and outcomes), 2065 finished in it (throughput), 4 in flight at its end, 2627 sent                                             |
| requests answered as expected            | ✓      | ✓      | ✓      | 2065 of 2065 requests started in the window had the success their operation expects; at least 50% required                                                         |
| instances running                        | ✓      | ✓      | ✓      | 3 instances, 0 exited                                                                                                                                              |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                    | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 16 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                | ✓      | ✓      | ✓      | 16 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 2643 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                         | ✓      | ✓      | ✓      | 213778 outbox rows, 0 unpublished                                                                                                                                  |
| outbox holds every event once            | ✓      | ✓      | ✓      | 5286 events for 2643 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied         | ✓      | ✓      | ✓      | 2627 transactions PROCESSED on 16 wallets                                                                                                                          |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers as their operation expects       | ✓      | ✓      | ✓      | 2627 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database               | ✓      | ✓      | ✓      | 2627 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 2627 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                               |
| instance metrics read                    | ✓      | ✓      | ✓      | 3 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 11: carteiras frias ao lado de uma quente (hot-cold), 3 instâncias, 64 clientes

| Conferência                                | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ------------------------------------------ | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                     | ✓      | ✓      | ✓      | 2142 started in the window (latency and outcomes), 2142 finished in it (throughput), 4 in flight at its end, 2676 sent                                             |
| requests answered as expected              | ✓      | ✓      | ✓      | 2142 of 2142 requests started in the window had the success their operation expects; at least 50% required                                                         |
| requests in the window (hot wallet)        | ✓      | ✓      | ✓      | 738 started in the window (latency and outcomes), 738 finished in it (throughput), 60 in flight at its end, 979 sent                                               |
| requests answered as expected (hot wallet) | ✓      | ✓      | ✓      | 738 of 738 requests started in the window had the success their operation expects; at least 50% required                                                           |
| instances running                          | ✓      | ✓      | ✓      | 3 instances, 0 exited                                                                                                                                              |
| quiet after the load                       | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                      | ✓      | ✓      | ✓      | 17 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                      | ✓      | ✓      | ✓      | 17 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                  | ✓      | ✓      | ✓      | 17 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction   | ✓      | ✓      | ✓      | 3672 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                        | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                        | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced                | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                           | ✓      | ✓      | ✓      | 232040 outbox rows, 0 unpublished                                                                                                                                  |
| outbox holds every event once              | ✓      | ✓      | ✓      | 7344 events for 3672 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                                | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied           | ✓      | ✓      | ✓      | 3655 transactions PROCESSED on 17 wallets                                                                                                                          |
| unknown outcomes resolved                  | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers as their operation expects         | ✓      | ✓      | ✓      | 3655 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database                 | ✓      | ✓      | ✓      | 3655 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send     | ✓      | ✓      | ✓      | 3655 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums           | ✓      | ✓      | ✓      | 17 wallets, 0 differ                                                                                                                                               |
| instance metrics read                      | ✓      | ✓      | ✓      | 3 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 12: mistura com replays, conflitos e reversão (mixed), 3 instâncias, 64 clientes

| Conferência                                          | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                      |
| ---------------------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| requests in the window                               | ✓      | ✓      | ✓      | 8797 started in the window (latency and outcomes), 8797 finished in it (throughput), 64 in flight at its end, 10794 sent                                            |
| requests answered as expected                        | ✓      | ✓      | ✓      | 8797 of 8797 requests started in the window had the success their operation expects; at least 50% required                                                          |
| instances running                                    | ✓      | ✓      | ✓      | 3 instances, 0 exited                                                                                                                                               |
| quiet after the load                                 | ✓      | ✓      | ✓      |                                                                                                                                                                     |
| balance equals ledger                                | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                                |
| ledger chain unbroken                                | ✓      | ✓      | ✓      | 16 wallets, 0 broken                                                                                                                                                |
| reconciliation consistent                            | ✓      | ✓      | ✓      | 16 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                        |
| one ledger entry per applied transaction             | ✓      | ✓      | ✓      | 7849 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                  |
| no duplicated debit                                  | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                  |
| no negative balance                                  | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                           |
| double-entry books balanced                          | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                          |
| outbox published                                     | ✓      | ✓      | ✓      | 259847 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once                        | ✓      | ✓      | ✓      | 14551 events for 7849 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                                          | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                         |
| at least one transaction applied                     | ✓      | ✓      | ✓      | 6686 transactions PROCESSED on 16 wallets                                                                                                                           |
| unknown outcomes resolved                            | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                           |
| answers match the database                           | ✓      | ✓      | ✓      | 7833 answers compared, 0 differ                                                                                                                                     |
| no transaction the client did not send               | ✓      | ✓      | ✓      | 7833 stored, 0 not sent                                                                                                                                             |
| balances equal the client's sums                     | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                                |
| answers as their operation expects                   | ✓      | ✓      | ✓      | 7265 new transactions settled, 0 unlike their kind expects; 0 first answers marked as replays                                                                       |
| replays return the original                          | ✓      | ✓      | ✓      | 2161 replays compared, 0 differ, 0 without an answer                                                                                                                |
| key conflicts applied nothing                        | ✓      | ✓      | ✓      | 1084 conflicts, 0 not answered 409 IDEMPOTENCY_KEY_CONFLICT, 0 without an answer; 0 keys no longer holding the original transaction                                 |
| contested refunds: one applied, one already reversed | ✓      | ✓      | ✓      | 284 refunds sent twice at once: 284 with one applied and one rejected as already reversed, 0 otherwise, 0 with a request never stored, 0 unresolved                 |
| no reference reversed twice                          | ✓      | ✓      | ✓      | 1055 processed reversals, 0 references reversed more than once                                                                                                      |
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
| outbox published                         | ✓      | ✓      | ✓      | 291326 outbox rows, 0 unpublished                                                                                                                                  |
| outbox holds every event once            | ✓      | ✓      | ✓      | 4100 events for 2050 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied         | ✓      | ✓      | ✓      | 2000 transactions PROCESSED on 50 wallets                                                                                                                          |
| every message applied once               | ✓      | ✓      | ✓      | 2000 messages: 0 not processed in the inbox, 0 without exactly one transaction, 0 not PROCESSED                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 2000 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 50 wallets, 0 differ                                                                                                                                               |
| no message dead-lettered                 | ✓      | ✓      | ✓      | 0 more in the dead-letter queue than before the repetition, 0 in it; queue_messages_dead_lettered_total grew by 0                                                  |
| duplicate deliveries counted             | ✓      | ✓      | ✓      | 200 duplicates sent, 200 counted by duplicate_deliveries_total                                                                                                     |
| instance metrics read                    | ✓      | ✓      | ✓      | 3 instances scraped when the interval opened and once quiet after it; 8 gauge readings, 0 missing                                                                  |

### Conferências finais (banco inteiro)

| Conferência                              | Resultado | Detalhe                                                                                                                                                                |
| ---------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| quiet after the group of 1 instances     | ✓         |                                                                                                                                                                        |
| quiet after the group of 3 instances     | ✓         |                                                                                                                                                                        |
| balance equals ledger                    | ✓         | 1764 wallets, 0 differ                                                                                                                                                 |
| ledger chain unbroken                    | ✓         | 1764 wallets, 0 broken                                                                                                                                                 |
| one ledger entry per applied transaction | ✓         | 152368 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                   |
| no duplicated debit                      | ✓         | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                     |
| no negative balance                      | ✓         | 0 wallets went below zero                                                                                                                                              |
| double-entry books balanced              | ✓         | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                             |
| outbox published                         | ✓         | 299526 outbox rows, 0 unpublished                                                                                                                                      |
| outbox holds every event once            | ✓         | 299526 events for 152368 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓         | 0 deadlocks                                                                                                                                                            |
| no reference reversed twice              | ✓         | 4979 processed reversals, 0 references reversed more than once                                                                                                         |
| nothing left pending                     | ✓         | 0 transactions PENDING or PENDING_REFERENCE                                                                                                                            |
| inbox processed                          | ✓         | 12000 inbox messages, 0 not processed                                                                                                                                  |
