# Relatório do teste de carga

- **Execução:** `99414fee`
- **Início:** 2026-11-28T03:20:29.593Z
- **Fim:** 2026-11-28T03:30:46.335Z (duração: 617 s)
- **Código:** commit `137605a`, árvore limpa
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
| Ida e volta ao banco               | 0,70 ms (mediana de `SELECT 1` a partir do gerador)                                            |
| Pool de conexões por instância     | 20 conexões; espera máxima por conexão 5000 ms                                                 |
| Transação                          | lock_timeout 5000 ms; statement_timeout 15000 ms; idle_in_transaction_session_timeout 30000 ms |
| Publisher da outbox                | lote de 10 eventos; pausa ociosa de 500 ms                                                     |
| Consumidor da fila                 | 10 mensagens por recebimento; espera longa de 5 s                                              |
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

| Bloco | Cenário          | Instâncias | Clientes | Repetições | Vazão (req/s; operações/s no mixed; msg/s na fila) | p50 (ms)               | p95 (ms)                  | p99 (ms)                  | Taxa de erro (%; na fila, fração não aplicada) | 503 (total) | LOCK_TIMEOUT (total) | Deadlocks (total, aprox.) | Outbox lag p99 (ms)                               | Esvaziamento da outbox (ms) | Corretude |
| ----- | ---------------- | ---------- | -------- | ---------- | -------------------------------------------------- | ---------------------- | ------------------------- | ------------------------- | ---------------------------------------------- | ----------- | -------------------- | ------------------------- | ------------------------------------------------- | --------------------------- | --------- |
| 1     | distinct         | 1          | 1        | 3          | 85 (77–87)                                         | 11,56 (11,35–12,40)    | 13,65 (13,49–16,34)       | 15,85 (15,15–18,86)       | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 515 (514–517)                                     | 334 (230–389)               | ✓         |
| 2     | distinct         | 1          | 32       | 3          | 519 (487–524)                                      | 61,19 (61,07–64,74)    | 81,51 (72,44–84,81)       | 88,14 (79,50–99,79)       | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 13267 (11563–13575) (inclui o limite do emulador) | 13473 (11672–13742)         | ✓         |
| 3     | hot              | 1          | 32       | 3          | 116 (111–116)                                      | 276,99 (276,24–279,69) | 298,76 (297,55–343,39)    | 318,32 (314,95–355,67)    | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 6334 (6243–6520)                                  | 1543 (1528–1544)            | ✓         |
| 4     | hot-cold         | 1          | 4        | 3          | 298 (287–304)                                      | 12,88 (12,70–13,38)    | 17,08 (16,80–17,90)       | 20,43 (19,99–23,29)       | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 520 (516–528)                                     | 344 (237–440)               | ✓         |
| 5     | hot-cold: frias  | 1          | 4        | 3          | 12 (11–12)                                         | 350,00 (344,99–359,00) | 374,02 (373,15–430,68)    | 412,75 (403,04–438,45)    | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 8420 (8398–8508)                                  | 2374 (2331–2617)            | ✓         |
| 5     | hot-cold: quente | 1          | 60       | 3          | 120 (114–120)                                      | 502,40 (500,73–517,94) | 547,03 (533,27–623,31)    | 578,67 (558,99–646,93)    | 0,00 (0,00–0,00)                               | 0           | —                    | —                         | —                                                 | —                           | —         |
| 6     | mixed            | 1          | 32       | 3          | 594 (566–600)                                      | 51,19 (50,07–52,58)    | 95,27 (94,20–100,72)      | 127,59 (124,28–138,80)    | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 7838 (7726–8451) (inclui o limite do emulador)    | 7919 (7851–8593)            | ✓         |
| 7     | queue            | 1          | —        | 3          | 238 (233–256)                                      | sem amostra            | sem amostra               | sem amostra               | 0,00 (0,00–0,00)                               | —           | 0                    | 0                         | 535 (534–535)                                     | 415 (323–487)               | ✓         |
| 8     | distinct         | 3          | 64       | 3          | 1234 (1204–1300)                                   | 49,76 (48,37–52,00)    | 67,06 (61,01–70,07)       | 75,40 (70,98–83,44)       | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 35059 (30472–38575) (inclui o limite do emulador) | 35888 (31136–39488)         | ✓         |
| 9     | hot              | 3          | 64       | 3          | 111 (110–113)                                      | 615,46 (609,51–623,50) | 732,73 (714,37–740,68)    | 768,95 (751,44–780,17)    | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 497 (496–506)                                     | 630 (623–658)               | ✓         |
| 10    | hot-cold         | 3          | 4        | 3          | 314 (311–320)                                      | 12,31 (12,16–12,44)    | 15,42 (15,11–15,72)       | 18,98 (17,62–19,45)       | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 512 (510–515) (inclui o limite do emulador)       | 362 (260–369)               | ✓         |
| 11    | hot-cold: frias  | 3          | 4        | 3          | 105 (95–105)                                       | 33,08 (32,25–33,80)    | 89,63 (83,84–101,72)      | 178,61 (145,43–244,64)    | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 500 (485–522)                                     | 717 (584–719)               | ✓         |
| 11    | hot-cold: quente | 3          | 60       | 3          | 115 (109–116)                                      | 57,34 (54,30–61,06)    | 1820,38 (1612,43–1884,11) | 1996,69 (1858,18–2091,24) | 0,00 (0,00–0,00)                               | 0           | —                    | —                         | —                                                 | —                           | —         |
| 12    | mixed            | 3          | 64       | 3          | 1305 (1257–1327)                                   | 35,83 (34,68–36,02)    | 143,35 (141,97–158,37)    | 255,11 (253,74–260,17)    | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 10530 (10071–10745) (inclui o limite do emulador) | 10881 (10436–11033)         | ✓         |
| 13    | queue            | 3          | —        | 3          | 451 (394–538)                                      | sem amostra            | sem amostra               | sem amostra               | 0,00 (0,00–0,00)                               | —           | 0                    | 0                         | 535 (530–536)                                     | 428 (409–537)               | ✓         |

Na fila, a vazão é de mensagens por segundo e não há latência de pedido nem 503: o tempo até aplicar fica na seção do bloco. As latências de blocos saturados incluem a fila dos clientes (laço fechado, seção 3).

No `hot-cold`, um bloco com carteira quente tem duas linhas: "frias" com os clientes das carteiras frias e "quente" com os da carteira quente, cada uma com os próprios pedidos e 503. `LOCK_TIMEOUT`, deadlocks, outbox e corretude são do bloco inteiro e ficam na linha "frias".

## 5. Blocos

### Bloco 1: carteiras distintas (distinct), 1 instância, 1 cliente

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 77            | 12,40    | 16,34    | 18,86    | 22,22       | 617                            | 617                  | 1             | 0,00 %       | 2,7                             | 92                        |
| 2         | 8,0        | 85            | 11,56    | 13,65    | 15,85    | 18,70       | 677                            | 677                  | 1             | 0,00 %       | 2,6                             | 105                       |
| 3         | 8,0        | 87            | 11,35    | 13,49    | 15,15    | 20,91       | 692                            | 692                  | 1             | 0,00 %       | 2,7                             | 104                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 76, último 80, mínimo 70, máximo 83.
- Repetição 2 (8 segundos): primeiro segundo 83, último 86, mínimo 82, máximo 88.
- Repetição 3 (8 segundos): primeiro segundo 86, último 88, mínimo 84, máximo 91.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 617                                               | nenhum           |
| 2         | 200 × 677                                               | nenhum           |
| 3         | 200 × 692                                               | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host         | load-instance-1 |
| --------- | ------------ | --------------- |
| 1         | 698,0 / 21,8 | 39,4 / 1,2      |
| 2         | 491,9 / 15,4 | 36,4 / 1,1      |
| 3         | 448,9 / 14,0 | 33,4 / 1,0      |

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
| 1         | 617              | 0,99       | 0,00 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 2,5            |
| 2         | 677              | 0,86       | 0,00 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 2,5            |
| 3         | 692              | 0,85       | 0,00 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 2,5            |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 1234              | 265,00   | 494,00   | 517,00   | 530,00      | 230               | — (primeira do grupo)               | —          |
| 2         | 1352              | 272,00   | 490,00   | 514,00   | 521,00      | 334               | 13,2                                | —          |
| 3         | 1384              | 269,00   | 492,00   | 515,00   | 519,00      | 389               | 12,9                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 82                                        | 0,5                                                             |
| 2         | 76                                        | 0,5                                                             |
| 3         | 84                                        | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 1278                  | 1234                 | não comparável                     | não comparável   | não comparável   |
| 2         | 1384                  | 1352                 | não comparável                     | não comparável   | não comparável   |
| 3         | 1470                  | 1384                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 44 pendentes, mais antigo 0,3 s; 1 s → 14 pendentes, mais antigo 0,1 s; 2 s → 82 pendentes, mais antigo 0,5 s; 3 s → 46 pendentes, mais antigo 0,3 s; 4 s → 16 pendentes, mais antigo 0,1 s; 5 s → 78 pendentes, mais antigo 0,5 s; 6 s → 52 pendentes, mais antigo 0,3 s; 7 s → 22 pendentes, mais antigo 0,1 s; 8 s → 60 pendentes, mais antigo 0,4 s.
- Repetição 2 (9 leituras): 0 s → 38 pendentes, mais antigo 0,2 s; 1 s → 64 pendentes, mais antigo 0,4 s; 2 s → 30 pendentes, mais antigo 0,2 s; 3 s → 4 pendentes, mais antigo 0,0 s; 4 s → 76 pendentes, mais antigo 0,4 s; 5 s → 42 pendentes, mais antigo 0,2 s; 6 s → 10 pendentes, mais antigo 0,1 s; 7 s → 76 pendentes, mais antigo 0,5 s; 8 s → 44 pendentes, mais antigo 0,3 s.
- Repetição 3 (9 leituras): 0 s → 84 pendentes, mais antigo 0,5 s; 1 s → 54 pendentes, mais antigo 0,3 s; 2 s → 22 pendentes, mais antigo 0,1 s; 3 s → 66 pendentes, mais antigo 0,4 s; 4 s → 62 pendentes, mais antigo 0,4 s; 5 s → 28 pendentes, mais antigo 0,2 s; 6 s → 36 pendentes, mais antigo 0,2 s; 7 s → 68 pendentes, mais antigo 0,4 s; 8 s → 26 pendentes, mais antigo 0,2 s.

### Bloco 2: carteiras distintas (distinct), 1 instância, 32 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 519           | 61,07    | 81,51    | 88,14    | 96,18       | 4149                           | 4149                 | 32            | 0,00 %       | 7,8                             | 519                       |
| 2         | 8,0        | 487           | 64,74    | 84,81    | 99,79    | 111,31      | 3892                           | 3892                 | 32            | 0,00 %       | 7,4                             | 480                       |
| 3         | 8,0        | 524           | 61,19    | 72,44    | 79,50    | 85,30       | 4195                           | 4195                 | 32            | 0,00 %       | 8,6                             | 536                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 566, último 509, mínimo 465, máximo 566.
- Repetição 2 (8 segundos): primeiro segundo 493, último 502, mínimo 389, máximo 512.
- Repetição 3 (8 segundos): primeiro segundo 554, último 514, mínimo 501, máximo 558.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 4149                                              | nenhum           |
| 2         | 200 × 3892                                              | nenhum           |
| 3         | 200 × 4195                                              | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-1 |
| --------- | ------------- | --------------- |
| 1         | 1138,4 / 35,6 | 107,4 / 3,4     |
| 2         | 1218,1 / 38,1 | 105,2 / 3,3     |
| 3         | 1039,1 / 32,5 | 102,6 / 3,2     |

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
| 1         | 4160             | 2,93       | 5,46 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 5              | ≤ 10             | ≤ 10             |
| 2         | 3898             | 3,35       | 6,41 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 5              | ≤ 10             | ≤ 10             |
| 3         | 4203             | 3,11       | 4,95 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 5              | ≤ 5              | ≤ 10             |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 8296              | 10074,00 | 12973,00 | 13267,00 | 13350,00    | 13473             | 12,6                                | inclui o limite do emulador |
| 2         | 7790              | 9338,00  | 11314,00 | 11563,00 | 11617,00    | 11672             | 32,8                                | inclui o limite do emulador |
| 3         | 8382              | 10216,00 | 13276,00 | 13575,00 | 13665,00    | 13742             | 32,9                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 1894 para 8322 na repetição 1; pendentes de 1834 para 7918 na repetição 2; pendentes de 1950 para 8590 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 8322                                      | 8,1                                                             |
| 2         | 7918                                      | 8,2                                                             |
| 3         | 8590                                      | 8,2                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 10254                 | 8296                 | não comparável                     | não comparável   | não comparável   |
| 2         | 9670                  | 7790                 | não comparável                     | não comparável   | não comparável   |
| 3         | 10400                 | 8382                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 1894 pendentes, mais antigo 1,9 s; 1 s → 2780 pendentes, mais antigo 2,6 s; 2 s → 3622 pendentes, mais antigo 3,4 s; 3 s → 4334 pendentes, mais antigo 4,1 s; 4 s → 5110 pendentes, mais antigo 4,9 s; 5 s → 5978 pendentes, mais antigo 5,7 s; 6 s → 6780 pendentes, mais antigo 6,5 s; 7 s → 7548 pendentes, mais antigo 7,3 s; 8 s → 8322 pendentes, mais antigo 8,1 s.
- Repetição 2 (9 leituras): 0 s → 1834 pendentes, mais antigo 1,9 s; 1 s → 2600 pendentes, mais antigo 2,6 s; 2 s → 3358 pendentes, mais antigo 3,4 s; 3 s → 4160 pendentes, mais antigo 4,2 s; 4 s → 4936 pendentes, mais antigo 4,9 s; 5 s → 5540 pendentes, mais antigo 5,7 s; 6 s → 6302 pendentes, mais antigo 6,5 s; 7 s → 7098 pendentes, mais antigo 7,3 s; 8 s → 7918 pendentes, mais antigo 8,2 s.
- Repetição 3 (9 leituras): 0 s → 1950 pendentes, mais antigo 1,8 s; 1 s → 2830 pendentes, mais antigo 2,6 s; 2 s → 3704 pendentes, mais antigo 3,4 s; 3 s → 4532 pendentes, mais antigo 4,2 s; 4 s → 5368 pendentes, mais antigo 5,0 s; 5 s → 6172 pendentes, mais antigo 5,8 s; 6 s → 6964 pendentes, mais antigo 6,5 s; 7 s → 7766 pendentes, mais antigo 7,4 s; 8 s → 8590 pendentes, mais antigo 8,2 s.

### Bloco 3: carteira quente (hot), 1 instância, 32 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 116           | 276,99   | 297,55   | 318,32   | 320,49      | 928                            | 928                  | 32            | 0,00 %       | 2,3                             | 132                       |
| 2         | 8,0        | 111           | 279,69   | 343,39   | 355,67   | 356,77      | 891                            | 891                  | 32            | 0,00 %       | 3,3                             | 136                       |
| 3         | 8,0        | 116           | 276,24   | 298,76   | 314,95   | 320,08      | 927                            | 927                  | 32            | 0,00 %       | 3,7                             | 136                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 116, último 116, mínimo 114, máximo 118.
- Repetição 2 (8 segundos): primeiro segundo 114, último 102, mínimo 95, máximo 118.
- Repetição 3 (8 segundos): primeiro segundo 113, último 117, mínimo 113, máximo 118.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 928                                               | nenhum           |
| 2         | 200 × 891                                               | nenhum           |
| 3         | 200 × 927                                               | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host         | load-instance-1 |
| --------- | ------------ | --------------- |
| 1         | 548,9 / 17,2 | 36,5 / 1,1      |
| 2         | 672,6 / 21,0 | 33,6 / 1,1      |
| 3         | 575,6 / 18,0 | 37,7 / 1,2      |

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
| 1         | 957              | 161,34     | 100,00 %      | 98,12 %        | 0,00 %          | 0,00 %           | ≤ 250            | ≤ 250            | ≤ 250            |
| 2         | 920              | 167,90     | 100,00 %      | 98,91 %        | 0,00 %          | 0,00 %           | ≤ 250            | ≤ 250            | ≤ 250            |
| 3         | 957              | 161,53     | 100,00 %      | 98,64 %        | 0,00 %          | 0,00 %           | ≤ 250            | ≤ 250            | ≤ 250            |

Linha de base, sem disputa por construção (bloco 2, `distinct` com 1 instância e 32 clientes): repetição 1: média 2,93 ms, p99 ≤ 10 ms; repetição 2: média 3,35 ms, p99 ≤ 10 ms; repetição 3: média 3,11 ms, p99 ≤ 10 ms. O que passa disso é disputa pela trava.

Neste bloco todos os clientes disputam uma carteira. Parte da espera de um pedido é pela conexão do pool, que nenhuma métrica separa: a latência do cliente soma as duas esperas, e `wallet_lock_wait_seconds` enxerga só a da trava.

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 1856              | 4130,00  | 6078,00  | 6243,00  | 6316,00     | 1528              | 34,8                                | —          |
| 2         | 1782              | 4389,00  | 6349,00  | 6520,00  | 6569,00     | 1543              | 14,7                                | —          |
| 3         | 1854              | 4275,00  | 6162,00  | 6334,00  | 6394,00     | 1544              | 14,4                                | —          |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 280 para 1440 na repetição 1; pendentes de 324 para 1438 na repetição 2; pendentes de 324 para 1472 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 1440                                      | 6,2                                                             |
| 2         | 1438                                      | 6,5                                                             |
| 3         | 1472                                      | 6,3                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 2200                  | 1856                 | não comparável                     | não comparável   | não comparável   |
| 2         | 2170                  | 1782                 | não comparável                     | não comparável   | não comparável   |
| 3         | 2242                  | 1854                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 280 pendentes, mais antigo 1,2 s; 1 s → 424 pendentes, mais antigo 1,8 s; 2 s → 574 pendentes, mais antigo 2,5 s; 3 s → 712 pendentes, mais antigo 3,1 s; 4 s → 852 pendentes, mais antigo 3,7 s; 5 s → 1006 pendentes, mais antigo 4,4 s; 6 s → 1154 pendentes, mais antigo 5,0 s; 7 s → 1294 pendentes, mais antigo 5,6 s; 8 s → 1440 pendentes, mais antigo 6,2 s.
- Repetição 2 (9 leituras): 0 s → 324 pendentes, mais antigo 1,4 s; 1 s → 464 pendentes, mais antigo 2,0 s; 2 s → 608 pendentes, mais antigo 2,6 s; 3 s → 762 pendentes, mais antigo 3,3 s; 4 s → 900 pendentes, mais antigo 3,9 s; 5 s → 1038 pendentes, mais antigo 4,5 s; 6 s → 1192 pendentes, mais antigo 5,1 s; 7 s → 1312 pendentes, mais antigo 5,9 s; 8 s → 1438 pendentes, mais antigo 6,5 s.
- Repetição 3 (9 leituras): 0 s → 324 pendentes, mais antigo 1,4 s; 1 s → 460 pendentes, mais antigo 2,0 s; 2 s → 606 pendentes, mais antigo 2,7 s; 3 s → 752 pendentes, mais antigo 3,3 s; 4 s → 898 pendentes, mais antigo 3,9 s; 5 s → 1042 pendentes, mais antigo 4,5 s; 6 s → 1186 pendentes, mais antigo 5,1 s; 7 s → 1324 pendentes, mais antigo 5,7 s; 8 s → 1472 pendentes, mais antigo 6,3 s.

### Bloco 4: carteiras frias ao lado de uma quente (hot-cold), 1 instância, 4 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 298           | 12,88    | 17,08    | 20,43    | 31,46       | 2382                           | 2382                 | 4             | 0,00 %       | 5,7                             | 387                       |
| 2         | 8,0        | 287           | 13,38    | 17,90    | 23,29    | 32,26       | 2297                           | 2297                 | 4             | 0,00 %       | 4,7                             | 329                       |
| 3         | 8,0        | 304           | 12,70    | 16,80    | 19,99    | 25,17       | 2434                           | 2434                 | 4             | 0,00 %       | 5,7                             | 340                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 300, último 286, mínimo 286, máximo 312.
- Repetição 2 (8 segundos): primeiro segundo 287, último 280, mínimo 253, máximo 310.
- Repetição 3 (8 segundos): primeiro segundo 298, último 304, mínimo 294, máximo 315.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 2382                                              | nenhum           |
| 2         | 200 × 2297                                              | nenhum           |
| 3         | 200 × 2434                                              | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host         | load-instance-1 |
| --------- | ------------ | --------------- |
| 1         | 806,0 / 25,2 | 80,1 / 2,5      |
| 2         | 932,7 / 29,1 | 77,4 / 2,4      |
| 3         | 775,4 / 24,2 | 76,3 / 2,4      |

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
| 1         | 2382             | 0,98       | 0,21 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 5              |
| 2         | 2297             | 1,00       | 0,00 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 5              |
| 3         | 2434             | 0,94       | 0,04 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 2,5            |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 4762              | 323,00   | 496,00   | 520,00   | 533,00      | 344               | 16,1                                | —          |
| 2         | 4598              | 274,00   | 489,00   | 516,00   | 530,00      | 237               | 20,7                                | —          |
| 3         | 4870              | 386,00   | 515,00   | 528,00   | 537,00      | 440               | 21,5                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 276                                       | 0,5                                                             |
| 2         | 250                                       | 0,4                                                             |
| 3         | 332                                       | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 4796                  | 4762                 | não comparável                     | não comparável   | não comparável   |
| 2         | 4798                  | 4598                 | não comparável                     | não comparável   | não comparável   |
| 3         | 5200                  | 4870                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 26 pendentes, mais antigo 0,0 s; 1 s → 104 pendentes, mais antigo 0,2 s; 2 s → 260 pendentes, mais antigo 0,4 s; 3 s → 22 pendentes, mais antigo 0,0 s; 4 s → 234 pendentes, mais antigo 0,4 s; 5 s → 86 pendentes, mais antigo 0,1 s; 6 s → 276 pendentes, mais antigo 0,5 s; 7 s → 214 pendentes, mais antigo 0,4 s; 8 s → 172 pendentes, mais antigo 0,3 s.
- Repetição 2 (9 leituras): 0 s → 196 pendentes, mais antigo 0,3 s; 1 s → 14 pendentes, mais antigo 0,0 s; 2 s → 180 pendentes, mais antigo 0,3 s; 3 s → 176 pendentes, mais antigo 0,3 s; 4 s → 140 pendentes, mais antigo 0,3 s; 5 s → 70 pendentes, mais antigo 0,1 s; 6 s → 250 pendentes, mais antigo 0,4 s; 7 s → 142 pendentes, mais antigo 0,3 s; 8 s → 86 pendentes, mais antigo 0,2 s.
- Repetição 3 (9 leituras): 0 s → 332 pendentes, mais antigo 0,5 s; 1 s → 136 pendentes, mais antigo 0,2 s; 2 s → 116 pendentes, mais antigo 0,2 s; 3 s → 300 pendentes, mais antigo 0,5 s; 4 s → 118 pendentes, mais antigo 0,2 s; 5 s → 22 pendentes, mais antigo 0,0 s; 6 s → 314 pendentes, mais antigo 0,5 s; 7 s → 270 pendentes, mais antigo 0,5 s; 8 s → 250 pendentes, mais antigo 0,4 s.

### Bloco 5: carteiras frias ao lado de uma quente (hot-cold), 1 instância, 64 clientes

#### Repetições (clientes das carteiras frias)

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 11            | 359,00   | 430,68   | 438,45   | 438,45      | 88                             | 88                   | 4             | 0,00 %       | 3,3                             | 139                       |
| 2         | 8,0        | 12            | 344,99   | 373,15   | 412,75   | 412,75      | 92                             | 92                   | 4             | 0,00 %       | 3,9                             | 141                       |
| 3         | 8,0        | 12            | 350,00   | 374,02   | 403,04   | 403,04      | 92                             | 92                   | 4             | 0,00 %       | 4,9                             | 141                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 8, último 12, mínimo 8, máximo 12.
- Repetição 2 (8 segundos): primeiro segundo 12, último 12, mínimo 8, máximo 12.
- Repetição 3 (8 segundos): primeiro segundo 12, último 12, mínimo 8, máximo 12.

#### Erros por status e código (clientes das carteiras frias)

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 88                                                | nenhum           |
| 2         | 200 × 92                                                | nenhum           |
| 3         | 200 × 92                                                | nenhum           |

#### Carteiras frias com e sem a carteira quente

Mediana das repetições e, entre parênteses, o mínimo e o máximo. A linha de base são os mesmos clientes das frias, nas mesmas instâncias, sem a carteira quente. Num laço fechado a vazão das frias é o número de clientes delas ÷ a latência: ela cai porque cada pedido demora mais.

| Clientes                                     | Bloco | Número de clientes | Vazão (req/s) | p50 (ms)               | p95 (ms)               | p99 (ms)               | Taxa de erro (%) | 503 (total) |
| -------------------------------------------- | ----- | ------------------ | ------------- | ---------------------- | ---------------------- | ---------------------- | ---------------- | ----------- |
| frias, sem a carteira quente (linha de base) | 4     | 4                  | 298 (287–304) | 12,88 (12,70–13,38)    | 17,08 (16,80–17,90)    | 20,43 (19,99–23,29)    | 0,00 (0,00–0,00) | 0           |
| frias, com a carteira quente                 | 5     | 4                  | 12 (11–12)    | 350,00 (344,99–359,00) | 374,02 (373,15–430,68) | 412,75 (403,04–438,45) | 0,00 (0,00–0,00) | 0           |
| carteira quente                              | 5     | 60                 | 120 (114–120) | 502,40 (500,73–517,94) | 547,03 (533,27–623,31) | 578,67 (558,99–646,93) | 0,00 (0,00–0,00) | 0           |

#### Clientes da carteira quente (60)

| Repetição | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | Respostas por status HTTP | Erros por código |
| --------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------- | ---------------- |
| 1         | 114           | 517,94   | 623,31   | 646,93   | 666,46      | 914                            | 914                  | 60            | 0,00 %       | 200 × 914                 | nenhum           |
| 2         | 120           | 500,73   | 533,27   | 558,99   | 582,01      | 958                            | 958                  | 60            | 0,00 %       | 200 × 958                 | nenhum           |
| 3         | 120           | 502,40   | 547,03   | 578,67   | 580,63      | 956                            | 956                  | 60            | 0,00 %       | 200 × 956                 | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host         | load-instance-1 |
| --------- | ------------ | --------------- |
| 1         | 534,8 / 16,7 | 36,7 / 1,1      |
| 2         | 483,3 / 15,1 | 37,3 / 1,2      |
| 3         | 487,6 / 15,2 | 34,4 / 1,1      |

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
| 1         | 1064             | 149,47     | 91,26 %       | 86,75 %        | 0,00 %          | 0,00 %           | ≤ 250            | ≤ 250            | ≤ 250            |
| 2         | 1112             | 142,44     | 91,10 %       | 87,50 %        | 0,00 %          | 0,00 %           | ≤ 250            | ≤ 250            | ≤ 250            |
| 3         | 1110             | 142,80     | 90,99 %       | 86,67 %        | 0,00 %          | 0,00 %           | ≤ 250            | ≤ 250            | ≤ 250            |

Neste bloco as falhas transitórias por motivo e a espera de trava somam as carteiras frias e a quente: as métricas são por instância, não por carteira. Uma carteira fria nunca tem dois pedidos em voo, então um 503 de uma fria não vem de espera pela trava dela: vem do pool (`POOL_EXHAUSTED`) ou do banco. A espera por uma conexão do pool não aparece em nenhuma métrica: está só na latência do cliente.

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 2004              | 5151,00  | 8086,00  | 8398,00  | 8496,00     | 2331              | 20,6                                | —          |
| 2         | 2100              | 5290,00  | 8104,00  | 8420,00  | 8482,00     | 2374              | 12,6                                | —          |
| 3         | 2096              | 5445,00  | 8259,00  | 8508,00  | 8575,00     | 2617              | 12,9                                | —          |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 410 para 2196 na repetição 1; pendentes de 444 para 2316 na repetição 2; pendentes de 514 para 2382 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 2196                                      | 8,9                                                             |
| 2         | 2316                                      | 9,0                                                             |
| 3         | 2382                                      | 9,1                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 2542                  | 2004                 | não comparável                     | não comparável   | não comparável   |
| 2         | 2672                  | 2100                 | não comparável                     | não comparável   | não comparável   |
| 3         | 2738                  | 2096                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 410 pendentes, mais antigo 2,0 s; 1 s → 600 pendentes, mais antigo 2,9 s; 2 s → 820 pendentes, mais antigo 3,7 s; 3 s → 1050 pendentes, mais antigo 4,6 s; 4 s → 1270 pendentes, mais antigo 5,5 s; 5 s → 1500 pendentes, mais antigo 6,4 s; 6 s → 1732 pendentes, mais antigo 7,2 s; 7 s → 1960 pendentes, mais antigo 8,1 s; 8 s → 2196 pendentes, mais antigo 8,9 s.
- Repetição 2 (9 leituras): 0 s → 444 pendentes, mais antigo 2,0 s; 1 s → 676 pendentes, mais antigo 2,9 s; 2 s → 912 pendentes, mais antigo 3,8 s; 3 s → 1144 pendentes, mais antigo 4,7 s; 4 s → 1380 pendentes, mais antigo 5,6 s; 5 s → 1600 pendentes, mais antigo 6,4 s; 6 s → 1836 pendentes, mais antigo 7,3 s; 7 s → 2076 pendentes, mais antigo 8,2 s; 8 s → 2316 pendentes, mais antigo 9,0 s.
- Repetição 3 (9 leituras): 0 s → 514 pendentes, mais antigo 1,9 s; 1 s → 744 pendentes, mais antigo 2,8 s; 2 s → 992 pendentes, mais antigo 3,7 s; 3 s → 1224 pendentes, mais antigo 4,6 s; 4 s → 1434 pendentes, mais antigo 5,5 s; 5 s → 1674 pendentes, mais antigo 6,4 s; 6 s → 1906 pendentes, mais antigo 7,3 s; 7 s → 2146 pendentes, mais antigo 8,2 s; 8 s → 2382 pendentes, mais antigo 9,1 s.

### Bloco 6: mistura com replays, conflitos e reversão (mixed), 1 instância, 32 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (operações/s; um par disputado conta como uma operação) | Pedidos HTTP/s | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------------------------------------------------------- | -------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 566                                                           | 580            | 52,58    | 100,72   | 138,80   | 301,79      | 4526                           | 4526                 | 32            | 0,00 %       | 10,5                            | 602                       |
| 2         | 8,0        | 600                                                           | 616            | 50,07    | 94,20    | 127,59   | 199,13      | 4800                           | 4800                 | 32            | 0,00 %       | 15,2                            | 648                       |
| 3         | 8,0        | 594                                                           | 610            | 51,19    | 95,27    | 124,28   | 190,81      | 4752                           | 4752                 | 32            | 0,00 %       | 10,2                            | 651                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 591, último 615, mínimo 467, máximo 615.
- Repetição 2 (8 segundos): primeiro segundo 608, último 616, mínimo 555, máximo 628.
- Repetição 3 (8 segundos): primeiro segundo 587, último 573, mínimo 573, máximo 606.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código                                                                           |
| --------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 1         | 200 × 3542; 409 × 446; 422 × 538                        | IDEMPOTENCY_KEY_CONFLICT × 446; INSUFFICIENT_FUNDS × 396; REFERENCE_ALREADY_REVERSED × 142 |
| 2         | 200 × 3738; 409 × 476; 422 × 586                        | IDEMPOTENCY_KEY_CONFLICT × 476; INSUFFICIENT_FUNDS × 435; REFERENCE_ALREADY_REVERSED × 151 |
| 3         | 200 × 3691; 409 × 465; 422 × 596                        | IDEMPOTENCY_KEY_CONFLICT × 465; INSUFFICIENT_FUNDS × 441; REFERENCE_ALREADY_REVERSED × 155 |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-1 |
| --------- | ------------- | --------------- |
| 1         | 1177,0 / 36,8 | 109,2 / 3,4     |
| 2         | 1025,3 / 32,0 | 103,1 / 3,2     |
| 3         | 1078,4 / 33,7 | 101,7 / 3,2     |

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
| 1         | 3294             | 15,83      | 52,79 %       | 6,71 %         | 0,00 %          | 0,00 %           | ≤ 10             | ≤ 100            | ≤ 100            |
| 2         | 3497             | 14,86      | 51,93 %       | 5,29 %         | 0,00 %          | 0,00 %           | ≤ 10             | ≤ 100            | ≤ 100            |
| 3         | 3462             | 14,84      | 53,12 %       | 5,34 %         | 0,00 %          | 0,00 %           | ≤ 10             | ≤ 100            | ≤ 100            |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 6085              | 7191,00  | 7628,00  | 7726,00  | 7760,00     | 7851              | 13,1                                | inclui o limite do emulador |
| 2         | 6468              | 7178,00  | 8295,00  | 8451,00  | 8488,00     | 8593              | 24,8                                | inclui o limite do emulador |
| 3         | 6386              | 6961,00  | 7754,00  | 7838,00  | 7868,00     | 7919              | 29,3                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 1292 para 5516 na repetição 1; pendentes de 1263 para 5759 na repetição 2; pendentes de 1123 para 5555 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 5516                                      | 7,3                                                             |
| 2         | 5759                                      | 7,2                                                             |
| 3         | 5555                                      | 7,0                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 7442                  | 6085                 | não comparável                     | não comparável   | não comparável   |
| 2         | 7775                  | 6468                 | não comparável                     | não comparável   | não comparável   |
| 3         | 7559                  | 6386                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 1292 pendentes, mais antigo 1,5 s; 1 s → 1872 pendentes, mais antigo 2,2 s; 2 s → 2422 pendentes, mais antigo 3,0 s; 3 s → 2970 pendentes, mais antigo 3,7 s; 4 s → 3416 pendentes, mais antigo 4,5 s; 5 s → 3892 pendentes, mais antigo 5,2 s; 6 s → 4398 pendentes, mais antigo 5,9 s; 7 s → 4958 pendentes, mais antigo 6,6 s; 8 s → 5516 pendentes, mais antigo 7,3 s.
- Repetição 2 (9 leituras): 0 s → 1263 pendentes, mais antigo 1,5 s; 1 s → 1837 pendentes, mais antigo 2,2 s; 2 s → 2411 pendentes, mais antigo 2,9 s; 3 s → 2981 pendentes, mais antigo 3,6 s; 4 s → 3535 pendentes, mais antigo 4,4 s; 5 s → 4056 pendentes, mais antigo 5,1 s; 6 s → 4623 pendentes, mais antigo 5,7 s; 7 s → 5183 pendentes, mais antigo 6,5 s; 8 s → 5759 pendentes, mais antigo 7,2 s.
- Repetição 3 (9 leituras): 0 s → 1123 pendentes, mais antigo 1,5 s; 1 s → 1672 pendentes, mais antigo 2,2 s; 2 s → 2257 pendentes, mais antigo 2,9 s; 3 s → 2780 pendentes, mais antigo 3,5 s; 4 s → 3384 pendentes, mais antigo 4,2 s; 5 s → 3920 pendentes, mais antigo 4,9 s; 6 s → 4473 pendentes, mais antigo 5,6 s; 7 s → 5014 pendentes, mais antigo 6,2 s; 8 s → 5555 pendentes, mais antigo 7,0 s.

### Bloco 7: entrada pela fila (queue), 1 instância

#### Repetições

| Repetição | Duração (s) | Vazão (msg/s) | Fração não aplicada | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ----------- | ------------- | ------------------- | ------------------------------- | ------------------------- |
| 1         | 7,8         | 256           | 0,00 %              | 5,9                             | 306                       |
| 2         | 8,4         | 238           | 0,00 %              | 5,0                             | 296                       |
| 3         | 8,6         | 233           | 0,00 %              | 4,2                             | 284                       |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host         | load-instance-1 |
| --------- | ------------ | --------------- |
| 1         | 813,4 / 25,4 | 79,1 / 2,5      |
| 2         | 979,9 / 30,6 | 69,8 / 2,2      |
| 3         | 776,8 / 24,3 | 69,9 / 2,2      |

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
| 1         | 2000             | 1,57       | 1,40 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 10             |
| 2         | 2000             | 1,57       | 0,65 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 2,5            | ≤ 5              |
| 3         | 2000             | 1,49       | 0,30 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 2,5            | ≤ 5              |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai da última mensagem aplicada até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 4000              | 314,00   | 517,00   | 535,00   | 545,00      | 487               | 26,1                                | —          |
| 2         | 4000              | 345,00   | 518,00   | 534,00   | 549,00      | 415               | 15,4                                | —          |
| 3         | 4000              | 309,00   | 520,00   | 535,00   | 545,00      | 323               | 18,9                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 290                                       | 0,5                                                             |
| 2         | 256                                       | 0,5                                                             |
| 3         | 266                                       | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |
| 2         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |
| 3         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo, do primeiro envio até a quietude):

- Repetição 1 (9 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 14 pendentes, mais antigo 0,0 s; 2 s → 156 pendentes, mais antigo 0,3 s; 3 s → 290 pendentes, mais antigo 0,5 s; 4 s → 10 pendentes, mais antigo 0,1 s; 5 s → 168 pendentes, mais antigo 0,4 s; 6 s → 184 pendentes, mais antigo 0,3 s; 7 s → 150 pendentes, mais antigo 0,3 s; 8 s → 200 pendentes, mais antigo 0,3 s.
- Repetição 2 (10 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 60 pendentes, mais antigo 0,5 s; 2 s → 218 pendentes, mais antigo 0,4 s; 3 s → 256 pendentes, mais antigo 0,4 s; 4 s → 40 pendentes, mais antigo 0,1 s; 5 s → 190 pendentes, mais antigo 0,4 s; 6 s → 180 pendentes, mais antigo 0,3 s; 7 s → 166 pendentes, mais antigo 0,4 s; 8 s → 108 pendentes, mais antigo 0,2 s; 9 s → 12 pendentes, mais antigo 0,4 s.
- Repetição 3 (10 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 32 pendentes, mais antigo 0,3 s; 2 s → 130 pendentes, mais antigo 0,3 s; 3 s → 230 pendentes, mais antigo 0,4 s; 4 s → 200 pendentes, mais antigo 0,3 s; 5 s → 84 pendentes, mais antigo 0,2 s; 6 s → 266 pendentes, mais antigo 0,5 s; 7 s → 38 pendentes, mais antigo 0,1 s; 8 s → 242 pendentes, mais antigo 0,5 s; 9 s → 0 pendentes, mais antigo 0,0 s.

#### Fila

| Repetição | Mensagens enviadas | Duplicatas enviadas | Entregas duplicadas vistas (`duplicate_deliveries_total`) | Mensagens na DLQ | Retentativas (informativo) | Envio (ms) | Do último envio à última aplicada (ms) |
| --------- | ------------------ | ------------------- | --------------------------------------------------------- | ---------------- | -------------------------- | ---------- | -------------------------------------- |
| 1         | 2000               | 200                 | 200                                                       | 0                | 0                          | 371        | 7429                                   |
| 2         | 2000               | 200                 | 200                                                       | 0                | 0                          | 1024       | 7377                                   |
| 3         | 2000               | 200                 | 200                                                       | 0                | 0                          | 1442       | 7128                                   |

As retentativas de entrega são informativas: registradas, não conferidas. O tempo até aplicar (relógio do host: instante de `processed_at` da inbox menos o envio do lote) é sobretudo tempo em fila, porque a fila é despejada de uma vez. O tratamento por mensagem vem do histograma `queue_message_handling_seconds` e é aproximado pelas faixas.

| Repetição | Mensagens com tempo | Tempo até aplicar p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Tratamento por mensagem, média (ms) | p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | ------------------- | -------------------------- | -------- | -------- | ----------- | ----------------------------------- | ---------------- | ---------------- | ---------------- |
| 1         | 2000                | 3882,00                    | 7166,00  | 7397,00  | 7451,00     | 24,03                               | ≤ 25             | ≤ 50             | ≤ 50             |
| 2         | 2000                | 4134,00                    | 7112,00  | 7373,00  | 7437,00     | 25,12                               | ≤ 25             | ≤ 50             | ≤ 100            |
| 3         | 2000                | 4246,00                    | 6873,00  | 7129,00  | 7194,00     | 24,93                               | ≤ 25             | ≤ 50             | ≤ 100            |

### Bloco 8: carteiras distintas (distinct), 3 instâncias, 64 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 1204          | 52,00    | 67,06    | 75,40    | 99,31       | 9631                           | 9631                 | 64            | 0,00 %       | 14,6                            | 1278                      |
| 2         | 8,0        | 1300          | 48,37    | 61,01    | 70,98    | 96,19       | 10403                          | 10403                | 64            | 0,00 %       | 24,0                            | 1379                      |
| 3         | 8,0        | 1234          | 49,76    | 70,07    | 83,44    | 108,91      | 9873                           | 9873                 | 64            | 0,00 %       | 23,4                            | 1332                      |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 1096, último 1260, mínimo 1096, máximo 1267.
- Repetição 2 (8 segundos): primeiro segundo 1290, último 1261, mínimo 1261, máximo 1361.
- Repetição 3 (8 segundos): primeiro segundo 1272, último 995, mínimo 995, máximo 1318.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 9631                                              | nenhum           |
| 2         | 200 × 10403                                             | nenhum           |
| 3         | 200 × 9873                                              | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------- | --------------- | --------------- | --------------- |
| 1         | 2000,1 / 62,5 | 120,7 / 3,8     | 116,2 / 3,6     | 116,8 / 3,6     |
| 2         | 1966,8 / 61,5 | 110,4 / 3,4     | 110,2 / 3,4     | 110,4 / 3,4     |
| 3         | 2152,0 / 67,2 | 104,0 / 3,3     | 103,8 / 3,2     | 100,7 / 3,1     |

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
| 1         | 9576             | 3,92       | 10,88 %       | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 5              | ≤ 10             | ≤ 10             |
| 2         | 10404            | 3,60       | 7,45 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 5              | ≤ 10             | ≤ 10             |
| 3         | 9873             | 3,78       | 11,05 %       | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 5              | ≤ 10             | ≤ 10             |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 19246             | 13471,00 | 28635,00 | 30472,00 | 30970,00    | 31136             | — (primeira do grupo)               | inclui o limite do emulador |
| 2         | 20824             | 14885,00 | 35991,00 | 38575,00 | 39312,00    | 39488             | 75,4                                | inclui o limite do emulador |
| 3         | 19750             | 14663,00 | 32510,00 | 35059,00 | 35734,00    | 35888             | 67,4                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 3550 para 17326 na repetição 1; pendentes de 3504 para 18828 na repetição 2; pendentes de 3636 para 18222 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 17326                                     | 7,1                                                             |
| 2         | 18828                                     | 7,3                                                             |
| 3         | 18222                                     | 7,4                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 22804                 | 19246                | não comparável                     | não comparável   | não comparável   |
| 2         | 24400                 | 20824                | não comparável                     | não comparável   | não comparável   |
| 3         | 23500                 | 19750                | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 3550 pendentes, mais antigo 1,6 s; 1 s → 4934 pendentes, mais antigo 2,2 s; 2 s → 6396 pendentes, mais antigo 2,9 s; 3 s → 8134 pendentes, mais antigo 3,6 s; 4 s → 9844 pendentes, mais antigo 4,3 s; 5 s → 11592 pendentes, mais antigo 5,0 s; 6 s → 13436 pendentes, mais antigo 5,7 s; 7 s → 15344 pendentes, mais antigo 6,4 s; 8 s → 17326 pendentes, mais antigo 7,1 s.
- Repetição 2 (9 leituras): 0 s → 3504 pendentes, mais antigo 1,4 s; 1 s → 5256 pendentes, mais antigo 2,1 s; 2 s → 7184 pendentes, mais antigo 2,8 s; 3 s → 9050 pendentes, mais antigo 3,5 s; 4 s → 10930 pendentes, mais antigo 4,2 s; 5 s → 12832 pendentes, mais antigo 4,9 s; 6 s → 14800 pendentes, mais antigo 5,7 s; 7 s → 16808 pendentes, mais antigo 6,5 s; 8 s → 18828 pendentes, mais antigo 7,3 s.
- Repetição 3 (9 leituras): 0 s → 3636 pendentes, mais antigo 1,4 s; 1 s → 5418 pendentes, mais antigo 2,1 s; 2 s → 7274 pendentes, mais antigo 2,9 s; 3 s → 9094 pendentes, mais antigo 3,6 s; 4 s → 10994 pendentes, mais antigo 4,3 s; 5 s → 12920 pendentes, mais antigo 5,0 s; 6 s → 14918 pendentes, mais antigo 5,8 s; 7 s → 16652 pendentes, mais antigo 6,6 s; 8 s → 18222 pendentes, mais antigo 7,4 s.

### Bloco 9: carteira quente (hot), 3 instâncias, 64 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 110           | 623,50   | 732,73   | 768,95   | 802,94      | 883                            | 883                  | 64            | 0,00 %       | 1,9                             | 138                       |
| 2         | 8,0        | 113           | 609,51   | 714,37   | 751,44   | 852,17      | 902                            | 902                  | 64            | 0,00 %       | 4,9                             | 138                       |
| 3         | 8,0        | 111           | 615,46   | 740,68   | 780,17   | 853,73      | 886                            | 886                  | 64            | 0,00 %       | 2,0                             | 134                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 106, último 116, mínimo 101, máximo 116.
- Repetição 2 (8 segundos): primeiro segundo 111, último 115, mínimo 109, máximo 116.
- Repetição 3 (8 segundos): primeiro segundo 114, último 111, mínimo 102, máximo 115.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 883                                               | nenhum           |
| 2         | 200 × 902                                               | nenhum           |
| 3         | 200 × 886                                               | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host         | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------ | --------------- | --------------- | --------------- |
| 1         | 645,9 / 20,2 | 14,4 / 0,5      | 13,3 / 0,4      | 16,4 / 0,5      |
| 2         | 607,8 / 19,0 | 16,6 / 0,5      | 18,6 / 0,6      | 17,6 / 0,5      |
| 3         | 561,5 / 17,5 | 14,5 / 0,5      | 14,8 / 0,5      | 17,8 / 0,6      |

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
| 1         | 944              | 532,15     | 100,00 %      | 92,16 %        | 84,00 %         | 0,00 %           | ≤ 1000           | ≤ 1000           | ≤ 1000           |
| 2         | 963              | 520,26     | 100,00 %      | 91,90 %        | 85,25 %         | 0,00 %           | ≤ 1000           | ≤ 1000           | ≤ 1000           |
| 3         | 947              | 529,02     | 100,00 %      | 92,29 %        | 85,01 %         | 0,00 %           | ≤ 1000           | ≤ 1000           | ≤ 1000           |

Linha de base, sem disputa por construção (bloco 8, `distinct` com 3 instâncias e 64 clientes): repetição 1: média 3,92 ms, p99 ≤ 10 ms; repetição 2: média 3,60 ms, p99 ≤ 10 ms; repetição 3: média 3,78 ms, p99 ≤ 10 ms. O que passa disso é disputa pela trava.

Neste bloco todos os clientes disputam uma carteira. Parte da espera de um pedido é pela conexão do pool, que nenhuma métrica separa: a latência do cliente soma as duas esperas, e `wallet_lock_wait_seconds` enxerga só a da trava.

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 1766              | 201,00   | 470,00   | 496,00   | 520,00      | 623               | 62,6                                | —          |
| 2         | 1804              | 162,00   | 453,00   | 497,00   | 516,00      | 630               | 13,2                                | —          |
| 3         | 1772              | 194,00   | 462,00   | 506,00   | 525,00      | 658               | 17,8                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 80                                        | 0,4                                                             |
| 2         | 50                                        | 0,2                                                             |
| 3         | 106                                       | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 1952                  | 1766                 | não comparável                     | não comparável   | não comparável   |
| 2         | 1940                  | 1804                 | não comparável                     | não comparável   | não comparável   |
| 3         | 1898                  | 1772                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 58 pendentes, mais antigo 0,3 s; 1 s → 14 pendentes, mais antigo 0,1 s; 2 s → 58 pendentes, mais antigo 0,3 s; 3 s → 76 pendentes, mais antigo 0,3 s; 4 s → 80 pendentes, mais antigo 0,4 s; 5 s → 2 pendentes, mais antigo 0,0 s; 6 s → 12 pendentes, mais antigo 0,1 s; 7 s → 32 pendentes, mais antigo 0,1 s; 8 s → 44 pendentes, mais antigo 0,2 s.
- Repetição 2 (9 leituras): 0 s → 8 pendentes, mais antigo 0,0 s; 1 s → 22 pendentes, mais antigo 0,1 s; 2 s → 36 pendentes, mais antigo 0,2 s; 3 s → 50 pendentes, mais antigo 0,2 s; 4 s → 4 pendentes, mais antigo 0,0 s; 5 s → 10 pendentes, mais antigo 0,0 s; 6 s → 32 pendentes, mais antigo 0,1 s; 7 s → 24 pendentes, mais antigo 0,1 s; 8 s → 8 pendentes, mais antigo 0,0 s.
- Repetição 3 (9 leituras): 0 s → 4 pendentes, mais antigo 0,0 s; 1 s → 96 pendentes, mais antigo 0,4 s; 2 s → 106 pendentes, mais antigo 0,5 s; 3 s → 56 pendentes, mais antigo 0,3 s; 4 s → 18 pendentes, mais antigo 0,1 s; 5 s → 28 pendentes, mais antigo 0,2 s; 6 s → 42 pendentes, mais antigo 0,2 s; 7 s → 52 pendentes, mais antigo 0,2 s; 8 s → 38 pendentes, mais antigo 0,2 s.

### Bloco 10: carteiras frias ao lado de uma quente (hot-cold), 3 instâncias, 4 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 320           | 12,16    | 15,11    | 17,62    | 27,28       | 2558                           | 2558                 | 4             | 0,00 %       | 4,1                             | 385                       |
| 2         | 8,0        | 311           | 12,44    | 15,72    | 19,45    | 31,76       | 2486                           | 2486                 | 4             | 0,00 %       | 8,6                             | 360                       |
| 3         | 8,0        | 314           | 12,31    | 15,42    | 18,98    | 35,89       | 2510                           | 2510                 | 4             | 0,00 %       | 6,7                             | 391                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 319, último 316, mínimo 313, máximo 326.
- Repetição 2 (8 segundos): primeiro segundo 312, último 315, mínimo 272, máximo 325.
- Repetição 3 (8 segundos): primeiro segundo 311, último 311, mínimo 311, máximo 323.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 2558                                              | nenhum           |
| 2         | 200 × 2486                                              | nenhum           |
| 3         | 200 × 2510                                              | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------- | --------------- | --------------- | --------------- |
| 1         | 857,4 / 26,8  | 51,4 / 1,6      | 32,7 / 1,0      | 36,8 / 1,1      |
| 2         | 1022,0 / 31,9 | 48,6 / 1,5      | 34,0 / 1,1      | 33,2 / 1,0      |
| 3         | 901,7 / 28,2  | 49,4 / 1,5      | 30,8 / 1,0      | 32,1 / 1,0      |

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
| 1         | 2556             | 0,95       | 0,12 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 2,5            |
| 2         | 2483             | 0,97       | 0,12 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 2,5            |
| 3         | 2507             | 0,96       | 0,12 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 2,5            |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 5116              | 289,00   | 492,00   | 510,00   | 528,00      | 362               | 12,4                                | inclui o limite do emulador |
| 2         | 4968              | 279,00   | 496,00   | 515,00   | 531,00      | 369               | 21,8                                | —                           |
| 3         | 5024              | 279,00   | 491,00   | 512,00   | 526,00      | 260               | 26,3                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 76 para 302 na repetição 1. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 302                                       | 0,5                                                             |
| 2         | 228                                       | 0,4                                                             |
| 3         | 270                                       | 0,4                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 5140                  | 5116                 | não comparável                     | não comparável   | não comparável   |
| 2         | 4972                  | 4968                 | não comparável                     | não comparável   | não comparável   |
| 3         | 5054                  | 5024                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 76 pendentes, mais antigo 0,1 s; 1 s → 220 pendentes, mais antigo 0,3 s; 2 s → 8 pendentes, mais antigo 0,0 s; 3 s → 204 pendentes, mais antigo 0,3 s; 4 s → 240 pendentes, mais antigo 0,4 s; 5 s → 42 pendentes, mais antigo 0,1 s; 6 s → 172 pendentes, mais antigo 0,3 s; 7 s → 284 pendentes, mais antigo 0,5 s; 8 s → 302 pendentes, mais antigo 0,5 s.
- Repetição 2 (9 leituras): 0 s → 40 pendentes, mais antigo 0,1 s; 1 s → 228 pendentes, mais antigo 0,4 s; 2 s → 16 pendentes, mais antigo 0,0 s; 3 s → 210 pendentes, mais antigo 0,3 s; 4 s → 178 pendentes, mais antigo 0,3 s; 5 s → 74 pendentes, mais antigo 0,1 s; 6 s → 200 pendentes, mais antigo 0,3 s; 7 s → 162 pendentes, mais antigo 0,3 s; 8 s → 226 pendentes, mais antigo 0,4 s.
- Repetição 3 (9 leituras): 0 s → 28 pendentes, mais antigo 0,1 s; 1 s → 270 pendentes, mais antigo 0,4 s; 2 s → 60 pendentes, mais antigo 0,1 s; 3 s → 270 pendentes, mais antigo 0,4 s; 4 s → 84 pendentes, mais antigo 0,2 s; 5 s → 110 pendentes, mais antigo 0,2 s; 6 s → 254 pendentes, mais antigo 0,4 s; 7 s → 256 pendentes, mais antigo 0,4 s; 8 s → 232 pendentes, mais antigo 0,4 s.

### Bloco 11: carteiras frias ao lado de uma quente (hot-cold), 3 instâncias, 64 clientes

#### Repetições (clientes das carteiras frias)

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 95            | 33,80    | 101,72   | 244,64   | 315,31      | 759                            | 759                  | 4             | 0,00 %       | 5,3                             | 251                       |
| 2         | 8,0        | 105           | 32,25    | 89,63    | 178,61   | 289,55      | 836                            | 836                  | 4             | 0,00 %       | 5,9                             | 266                       |
| 3         | 8,0        | 105           | 33,08    | 83,84    | 145,43   | 191,09      | 842                            | 842                  | 4             | 0,00 %       | 4,7                             | 282                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 83, último 98, mínimo 83, máximo 104.
- Repetição 2 (8 segundos): primeiro segundo 103, último 104, mínimo 93, máximo 113.
- Repetição 3 (8 segundos): primeiro segundo 104, último 104, mínimo 98, máximo 114.

#### Erros por status e código (clientes das carteiras frias)

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 759                                               | nenhum           |
| 2         | 200 × 836                                               | nenhum           |
| 3         | 200 × 842                                               | nenhum           |

#### Carteiras frias com e sem a carteira quente

Mediana das repetições e, entre parênteses, o mínimo e o máximo. A linha de base são os mesmos clientes das frias, nas mesmas instâncias, sem a carteira quente. Num laço fechado a vazão das frias é o número de clientes delas ÷ a latência: ela cai porque cada pedido demora mais.

| Clientes                                     | Bloco | Número de clientes | Vazão (req/s) | p50 (ms)            | p95 (ms)                  | p99 (ms)                  | Taxa de erro (%) | 503 (total) |
| -------------------------------------------- | ----- | ------------------ | ------------- | ------------------- | ------------------------- | ------------------------- | ---------------- | ----------- |
| frias, sem a carteira quente (linha de base) | 10    | 4                  | 314 (311–320) | 12,31 (12,16–12,44) | 15,42 (15,11–15,72)       | 18,98 (17,62–19,45)       | 0,00 (0,00–0,00) | 0           |
| frias, com a carteira quente                 | 11    | 4                  | 105 (95–105)  | 33,08 (32,25–33,80) | 89,63 (83,84–101,72)      | 178,61 (145,43–244,64)    | 0,00 (0,00–0,00) | 0           |
| carteira quente                              | 11    | 60                 | 115 (109–116) | 57,34 (54,30–61,06) | 1820,38 (1612,43–1884,11) | 1996,69 (1858,18–2091,24) | 0,00 (0,00–0,00) | 0           |

#### Clientes da carteira quente (60)

| Repetição | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | Respostas por status HTTP | Erros por código |
| --------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------- | ---------------- |
| 1         | 109           | 57,34    | 1820,38  | 1996,69  | 2223,09     | 868                            | 868                  | 60            | 0,00 %       | 200 × 868                 | nenhum           |
| 2         | 115           | 54,30    | 1884,11  | 2091,24  | 2321,18     | 920                            | 920                  | 60            | 0,00 %       | 200 × 920                 | nenhum           |
| 3         | 116           | 61,06    | 1612,43  | 1858,18  | 2384,01     | 928                            | 928                  | 60            | 0,00 %       | 200 × 928                 | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host         | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------ | --------------- | --------------- | --------------- |
| 1         | 661,3 / 20,7 | 28,9 / 0,9      | 24,5 / 0,8      | 21,7 / 0,7      |
| 2         | 735,6 / 23,0 | 27,4 / 0,9      | 23,3 / 0,7      | 23,9 / 0,7      |
| 3         | 653,4 / 20,4 | 28,7 / 0,9      | 24,8 / 0,8      | 22,3 / 0,7      |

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
| 1         | 1687             | 311,17     | 54,77 %       | 25,84 %        | 19,62 %         | 0,00 %           | ≤ 25             | ≤ 2500           | ≤ 2500           |
| 2         | 1814             | 281,82     | 53,53 %       | 24,26 %        | 18,80 %         | 0,00 %           | ≤ 25             | ≤ 2500           | ≤ 2500           |
| 3         | 1829             | 282,71     | 53,69 %       | 26,46 %        | 20,89 %         | 0,00 %           | ≤ 25             | ≤ 2500           | ≤ 2500           |

Neste bloco as falhas transitórias por motivo e a espera de trava somam as carteiras frias e a quente: as métricas são por instância, não por carteira. Uma carteira fria nunca tem dois pedidos em voo, então um 503 de uma fria não vem de espera pela trava dela: vem do pool (`POOL_EXHAUSTED`) ou do banco. A espera por uma conexão do pool não aparece em nenhuma métrica: está só na latência do cliente.

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 3252              | 206,00   | 487,00   | 522,00   | 541,00      | 584               | 20,7                                | —          |
| 2         | 3514              | 174,00   | 416,00   | 485,00   | 505,00      | 719               | 15,9                                | —          |
| 3         | 3540              | 207,00   | 477,00   | 500,00   | 520,00      | 717               | 22,8                                | —          |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 26 para 160 na repetição 2. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 208                                       | 0,5                                                             |
| 2         | 160                                       | 0,4                                                             |
| 3         | 228                                       | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 3408                  | 3252                 | não comparável                     | não comparável   | não comparável   |
| 2         | 3654                  | 3514                 | não comparável                     | não comparável   | não comparável   |
| 3         | 3870                  | 3540                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 30 pendentes, mais antigo 0,1 s; 1 s → 114 pendentes, mais antigo 0,3 s; 2 s → 88 pendentes, mais antigo 0,2 s; 3 s → 120 pendentes, mais antigo 0,3 s; 4 s → 82 pendentes, mais antigo 0,2 s; 5 s → 172 pendentes, mais antigo 0,4 s; 6 s → 208 pendentes, mais antigo 0,5 s; 7 s → 18 pendentes, mais antigo 0,0 s; 8 s → 22 pendentes, mais antigo 0,1 s.
- Repetição 2 (9 leituras): 0 s → 26 pendentes, mais antigo 0,1 s; 1 s → 36 pendentes, mais antigo 0,1 s; 2 s → 46 pendentes, mais antigo 0,1 s; 3 s → 82 pendentes, mais antigo 0,2 s; 4 s → 30 pendentes, mais antigo 0,1 s; 5 s → 146 pendentes, mais antigo 0,3 s; 6 s → 150 pendentes, mais antigo 0,3 s; 7 s → 142 pendentes, mais antigo 0,3 s; 8 s → 160 pendentes, mais antigo 0,4 s.
- Repetição 3 (9 leituras): 0 s → 222 pendentes, mais antigo 0,5 s; 1 s → 106 pendentes, mais antigo 0,2 s; 2 s → 228 pendentes, mais antigo 0,5 s; 3 s → 190 pendentes, mais antigo 0,4 s; 4 s → 36 pendentes, mais antigo 0,1 s; 5 s → 78 pendentes, mais antigo 0,2 s; 6 s → 58 pendentes, mais antigo 0,1 s; 7 s → 38 pendentes, mais antigo 0,1 s; 8 s → 128 pendentes, mais antigo 0,3 s.

### Bloco 12: mistura com replays, conflitos e reversão (mixed), 3 instâncias, 64 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (operações/s; um par disputado conta como uma operação) | Pedidos HTTP/s | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------------------------------------------------------- | -------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 1305                                                          | 1340           | 35,83    | 141,97   | 260,17   | 537,34      | 10438                          | 10438                | 64            | 0,00 %       | 23,8                            | 1479                      |
| 2         | 8,0        | 1327                                                          | 1363           | 34,68    | 143,35   | 253,74   | 475,83      | 10617                          | 10617                | 64            | 0,00 %       | 26,4                            | 1516                      |
| 3         | 8,0        | 1257                                                          | 1290           | 36,02    | 158,37   | 255,11   | 435,54      | 10055                          | 10055                | 64            | 0,00 %       | 26,9                            | 1415                      |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 1306, último 1308, mínimo 1263, máximo 1366.
- Repetição 2 (8 segundos): primeiro segundo 1381, último 1336, mínimo 1278, máximo 1381.
- Repetição 3 (8 segundos): primeiro segundo 1236, último 1283, mínimo 1178, máximo 1324.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código                                                                             |
| --------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 1         | 200 × 7819; 409 × 1060; 422 × 1559                      | IDEMPOTENCY_KEY_CONFLICT × 1060; INSUFFICIENT_FUNDS × 1209; REFERENCE_ALREADY_REVERSED × 350 |
| 2         | 200 × 7931; 409 × 1057; 422 × 1629                      | IDEMPOTENCY_KEY_CONFLICT × 1057; INSUFFICIENT_FUNDS × 1259; REFERENCE_ALREADY_REVERSED × 370 |
| 3         | 200 × 7542; 409 × 1005; 422 × 1508                      | IDEMPOTENCY_KEY_CONFLICT × 1005; INSUFFICIENT_FUNDS × 1172; REFERENCE_ALREADY_REVERSED × 336 |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------- | --------------- | --------------- | --------------- |
| 1         | 1736,6 / 54,3 | 97,2 / 3,0      | 93,3 / 2,9      | 97,8 / 3,1      |
| 2         | 1656,7 / 51,8 | 97,9 / 3,1      | 95,9 / 3,0      | 94,4 / 2,9      |
| 3         | 1744,3 / 54,5 | 94,9 / 3,0      | 91,9 / 2,9      | 92,9 / 2,9      |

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
| 1         | 7592             | 39,94      | 81,03 %       | 24,80 %        | 0,03 %          | 0,00 %           | ≤ 25             | ≤ 250            | ≤ 500            |
| 2         | 7749             | 39,23      | 80,07 %       | 23,77 %        | 0,00 %          | 0,00 %           | ≤ 25             | ≤ 250            | ≤ 500            |
| 3         | 7322             | 41,66      | 79,96 %       | 25,73 %        | 0,00 %          | 0,00 %           | ≤ 25             | ≤ 250            | ≤ 250            |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 13865             | 4643,00  | 10110,00 | 10745,00 | 10883,00    | 11033             | 18,8                                | inclui o limite do emulador |
| 2         | 14085             | 4851,00  | 9908,00  | 10530,00 | 10690,00    | 10881             | 41,6                                | inclui o limite do emulador |
| 3         | 13382             | 4608,00  | 9504,00  | 10071,00 | 10250,00    | 10436             | 42,9                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 538 para 7545 na repetição 1; pendentes de 1043 para 7879 na repetição 2; pendentes de 983 para 7312 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 7545                                      | 4,4                                                             |
| 2         | 7879                                      | 4,5                                                             |
| 3         | 7312                                      | 4,3                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 14460                 | 13865                | não comparável                     | não comparável   | não comparável   |
| 2         | 15219                 | 14085                | não comparável                     | não comparável   | não comparável   |
| 3         | 14451                 | 13382                | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 538 pendentes, mais antigo 0,3 s; 1 s → 1018 pendentes, mais antigo 0,6 s; 2 s → 1711 pendentes, mais antigo 1,0 s; 3 s → 2533 pendentes, mais antigo 1,4 s; 4 s → 3411 pendentes, mais antigo 2,0 s; 5 s → 4362 pendentes, mais antigo 2,5 s; 6 s → 5341 pendentes, mais antigo 3,1 s; 7 s → 6419 pendentes, mais antigo 3,7 s; 8 s → 7545 pendentes, mais antigo 4,4 s.
- Repetição 2 (9 leituras): 0 s → 1043 pendentes, mais antigo 0,6 s; 1 s → 1545 pendentes, mais antigo 0,9 s; 2 s → 2179 pendentes, mais antigo 1,2 s; 3 s → 2877 pendentes, mais antigo 1,7 s; 4 s → 3706 pendentes, mais antigo 2,1 s; 5 s → 4638 pendentes, mais antigo 2,7 s; 6 s → 5660 pendentes, mais antigo 3,2 s; 7 s → 6728 pendentes, mais antigo 3,9 s; 8 s → 7879 pendentes, mais antigo 4,5 s.
- Repetição 3 (9 leituras): 0 s → 983 pendentes, mais antigo 0,7 s; 1 s → 1378 pendentes, mais antigo 0,9 s; 2 s → 1887 pendentes, mais antigo 1,2 s; 3 s → 2487 pendentes, mais antigo 1,5 s; 4 s → 3335 pendentes, mais antigo 2,0 s; 5 s → 4181 pendentes, mais antigo 2,5 s; 6 s → 5187 pendentes, mais antigo 3,1 s; 7 s → 6202 pendentes, mais antigo 3,7 s; 8 s → 7312 pendentes, mais antigo 4,3 s.

### Bloco 13: entrada pela fila (queue), 3 instâncias

#### Repetições

| Repetição | Duração (s) | Vazão (msg/s) | Fração não aplicada | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ----------- | ------------- | ------------------- | ------------------------------- | ------------------------- |
| 1         | 3,7         | 538           | 0,00 %              | 8,3                             | 556                       |
| 2         | 4,4         | 451           | 0,00 %              | 4,9                             | 538                       |
| 3         | 5,1         | 394           | 0,00 %              | 9,4                             | 464                       |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------- | --------------- | --------------- | --------------- |
| 1         | 1291,2 / 40,4 | 69,6 / 2,2      | 65,3 / 2,0      | 69,2 / 2,2      |
| 2         | 1306,7 / 40,8 | 52,3 / 1,6      | 55,2 / 1,7      | 51,0 / 1,6      |
| 3         | 1104,6 / 34,5 | 44,1 / 1,4      | 46,1 / 1,4      | 43,8 / 1,4      |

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
| 1         | 2000             | 1,87       | 1,65 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 10             |
| 2         | 2000             | 1,96       | 2,70 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 10             |
| 3         | 2000             | 1,86       | 1,40 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 10             |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai da última mensagem aplicada até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 4000              | 263,00   | 524,00   | 536,00   | 549,00      | 428               | 41,3                                | —          |
| 2         | 4000              | 204,00   | 507,00   | 530,00   | 541,00      | 537               | 15,5                                | —          |
| 3         | 4000              | 286,00   | 515,00   | 535,00   | 617,00      | 409               | 16,2                                | —          |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 100 para 712 na repetição 1. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 712                                       | 0,5                                                             |
| 2         | 530                                       | 0,5                                                             |
| 3         | 420                                       | 0,4                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |
| 2         | 4000                  | 4000                 | ≤ 250                              | ≤ 1000           | ≤ 1000           |
| 3         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo, do primeiro envio até a quietude):

- Repetição 1 (5 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 290 pendentes, mais antigo 0,2 s; 2 s → 142 pendentes, mais antigo 0,1 s; 3 s → 166 pendentes, mais antigo 0,2 s; 4 s → 712 pendentes, mais antigo 0,5 s.
- Repetição 2 (6 leituras): 0 s → 0 pendentes, mais antigo 0,0 s; 1 s → 50 pendentes, mais antigo 0,1 s; 2 s → 530 pendentes, mais antigo 0,4 s; 3 s → 124 pendentes, mais antigo 0,1 s; 4 s → 50 pendentes, mais antigo 0,1 s; 5 s → 254 pendentes, mais antigo 0,5 s.
- Repetição 3 (6 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 50 pendentes, mais antigo 0,2 s; 2 s → 100 pendentes, mais antigo 0,4 s; 3 s → 420 pendentes, mais antigo 0,4 s; 4 s → 248 pendentes, mais antigo 0,2 s; 5 s → 164 pendentes, mais antigo 0,1 s.

#### Fila

| Repetição | Mensagens enviadas | Duplicatas enviadas | Entregas duplicadas vistas (`duplicate_deliveries_total`) | Mensagens na DLQ | Retentativas (informativo) | Envio (ms) | Do último envio à última aplicada (ms) |
| --------- | ------------------ | ------------------- | --------------------------------------------------------- | ---------------- | -------------------------- | ---------- | -------------------------------------- |
| 1         | 2000               | 200                 | 200                                                       | 0                | 0                          | 505        | 3210                                   |
| 2         | 2000               | 200                 | 200                                                       | 0                | 0                          | 1135       | 3302                                   |
| 3         | 2000               | 200                 | 200                                                       | 0                | 0                          | 1719       | 3359                                   |

As retentativas de entrega são informativas: registradas, não conferidas. O tempo até aplicar (relógio do host: instante de `processed_at` da inbox menos o envio do lote) é sobretudo tempo em fila, porque a fila é despejada de uma vez. O tratamento por mensagem vem do histograma `queue_message_handling_seconds` e é aproximado pelas faixas.

| Repetição | Mensagens com tempo | Tempo até aplicar p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Tratamento por mensagem, média (ms) | p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | ------------------- | -------------------------- | -------- | -------- | ----------- | ----------------------------------- | ---------------- | ---------------- | ---------------- |
| 1         | 2000                | 1920,00                    | 3122,00  | 3230,00  | 3236,00     | 31,57                               | ≤ 50             | ≤ 50             | ≤ 100            |
| 2         | 2000                | 2024,00                    | 3270,00  | 3344,00  | 3360,00     | 34,89                               | ≤ 50             | ≤ 100            | ≤ 100            |
| 3         | 2000                | 2466,00                    | 3381,00  | 3422,00  | 3442,00     | 37,81                               | ≤ 50             | ≤ 100            | ≤ 100            |

## 6. Corretude

✓ a conferência passou; ✗ falhou; — não rodou nessa repetição (o bloco não chegou lá). O detalhe traz só contagens e ids de carteira, nunca valores; "not exercised" quer dizer que a conferência não teve nenhum caso para olhar, e isso é falha.

Nenhuma falha.

### Bloco 1: carteiras distintas (distinct), 1 instância, 1 cliente

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                    |
| ---------------------------------------- | ------ | ------ | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| requests in the window                   | ✓      | ✓      | ✓      | 617 started in the window (latency and outcomes), 617 finished in it (throughput), 1 in flight at its end, 763 sent                                               |
| requests answered as expected            | ✓      | ✓      | ✓      | 617 of 617 requests started in the window had the success their operation expects; at least 50% required                                                          |
| instances running                        | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                             |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                   |
| balance equals ledger                    | ✓      | ✓      | ✓      | 4 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 4 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                | ✓      | ✓      | ✓      | 4 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 767 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                         |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                        |
| outbox published                         | ✓      | ✓      | ✓      | 1534 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once            | ✓      | ✓      | ✓      | 1534 events for 767 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                       |
| at least one transaction applied         | ✓      | ✓      | ✓      | 763 transactions PROCESSED on 4 wallets                                                                                                                           |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                         |
| answers as their operation expects       | ✓      | ✓      | ✓      | 763 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database               | ✓      | ✓      | ✓      | 763 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 763 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 4 wallets, 0 differ                                                                                                                                               |
| instance metrics read                    | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                 |

### Bloco 2: carteiras distintas (distinct), 1 instância, 32 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                      |
| ---------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| requests in the window                   | ✓      | ✓      | ✓      | 4149 started in the window (latency and outcomes), 4149 finished in it (throughput), 32 in flight at its end, 5204 sent                                             |
| requests answered as expected            | ✓      | ✓      | ✓      | 4149 of 4149 requests started in the window had the success their operation expects; at least 50% required                                                          |
| instances running                        | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                               |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                     |
| balance equals ledger                    | ✓      | ✓      | ✓      | 128 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 128 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                | ✓      | ✓      | ✓      | 128 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 5332 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                  |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                  |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                           |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                          |
| outbox published                         | ✓      | ✓      | ✓      | 15632 outbox rows, 0 unpublished                                                                                                                                    |
| outbox holds every event once            | ✓      | ✓      | ✓      | 10664 events for 5332 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                         |
| at least one transaction applied         | ✓      | ✓      | ✓      | 5204 transactions PROCESSED on 128 wallets                                                                                                                          |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                           |
| answers as their operation expects       | ✓      | ✓      | ✓      | 5204 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                   |
| answers match the database               | ✓      | ✓      | ✓      | 5204 answers compared, 0 differ                                                                                                                                     |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 5204 stored, 0 not sent                                                                                                                                             |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 128 wallets, 0 differ                                                                                                                                               |
| instance metrics read                    | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                   |

### Bloco 3: carteira quente (hot), 1 instância, 32 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ---------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                   | ✓      | ✓      | ✓      | 928 started in the window (latency and outcomes), 928 finished in it (throughput), 32 in flight at its end, 1174 sent                                              |
| requests answered as expected            | ✓      | ✓      | ✓      | 928 of 928 requests started in the window had the success their operation expects; at least 50% required                                                           |
| instances running                        | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                              |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                    | ✓      | ✓      | ✓      | 1 wallets, 0 differ                                                                                                                                                |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 1 wallets, 0 broken                                                                                                                                                |
| reconciliation consistent                | ✓      | ✓      | ✓      | 1 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                        |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 1175 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                         | ✓      | ✓      | ✓      | 38982 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once            | ✓      | ✓      | ✓      | 2350 events for 1175 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied         | ✓      | ✓      | ✓      | 1174 transactions PROCESSED on 1 wallets                                                                                                                           |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers as their operation expects       | ✓      | ✓      | ✓      | 1174 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database               | ✓      | ✓      | ✓      | 1174 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 1174 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 1 wallets, 0 differ                                                                                                                                                |
| instance metrics read                    | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 4: carteiras frias ao lado de uma quente (hot-cold), 1 instância, 4 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ---------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                   | ✓      | ✓      | ✓      | 2382 started in the window (latency and outcomes), 2382 finished in it (throughput), 4 in flight at its end, 2980 sent                                             |
| requests answered as expected            | ✓      | ✓      | ✓      | 2382 of 2382 requests started in the window had the success their operation expects; at least 50% required                                                         |
| instances running                        | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                              |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                    | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 16 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                | ✓      | ✓      | ✓      | 16 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 2996 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                         | ✓      | ✓      | ✓      | 49676 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once            | ✓      | ✓      | ✓      | 5992 events for 2996 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied         | ✓      | ✓      | ✓      | 2980 transactions PROCESSED on 16 wallets                                                                                                                          |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers as their operation expects       | ✓      | ✓      | ✓      | 2980 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database               | ✓      | ✓      | ✓      | 2980 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 2980 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                               |
| instance metrics read                    | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 5: carteiras frias ao lado de uma quente (hot-cold), 1 instância, 64 clientes

| Conferência                                | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ------------------------------------------ | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                     | ✓      | ✓      | ✓      | 88 started in the window (latency and outcomes), 88 finished in it (throughput), 4 in flight at its end, 112 sent                                                  |
| requests answered as expected              | ✓      | ✓      | ✓      | 88 of 88 requests started in the window had the success their operation expects; at least 50% required                                                             |
| requests in the window (hot wallet)        | ✓      | ✓      | ✓      | 914 started in the window (latency and outcomes), 914 finished in it (throughput), 60 in flight at its end, 1162 sent                                              |
| requests answered as expected (hot wallet) | ✓      | ✓      | ✓      | 914 of 914 requests started in the window had the success their operation expects; at least 50% required                                                           |
| instances running                          | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                              |
| quiet after the load                       | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                      | ✓      | ✓      | ✓      | 17 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                      | ✓      | ✓      | ✓      | 17 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                  | ✓      | ✓      | ✓      | 17 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction   | ✓      | ✓      | ✓      | 1291 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                        | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                        | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced                | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                           | ✓      | ✓      | ✓      | 64284 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once              | ✓      | ✓      | ✓      | 2582 events for 1291 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                                | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied           | ✓      | ✓      | ✓      | 1274 transactions PROCESSED on 17 wallets                                                                                                                          |
| unknown outcomes resolved                  | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers as their operation expects         | ✓      | ✓      | ✓      | 1274 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database                 | ✓      | ✓      | ✓      | 1274 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send     | ✓      | ✓      | ✓      | 1274 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums           | ✓      | ✓      | ✓      | 17 wallets, 0 differ                                                                                                                                               |
| instance metrics read                      | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 6: mistura com replays, conflitos e reversão (mixed), 1 instância, 32 clientes

| Conferência                                          | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ---------------------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                               | ✓      | ✓      | ✓      | 4526 started in the window (latency and outcomes), 4526 finished in it (throughput), 32 in flight at its end, 5762 sent                                            |
| requests answered as expected                        | ✓      | ✓      | ✓      | 4526 of 4526 requests started in the window had the success their operation expects; at least 50% required                                                         |
| instances running                                    | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                              |
| quiet after the load                                 | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                                | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                                | ✓      | ✓      | ✓      | 16 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                            | ✓      | ✓      | ✓      | 16 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction             | ✓      | ✓      | ✓      | 4212 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                                  | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                                  | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced                          | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                                     | ✓      | ✓      | ✓      | 77696 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once                        | ✓      | ✓      | ✓      | 7912 events for 4212 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                                          | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied                     | ✓      | ✓      | ✓      | 3684 transactions PROCESSED on 16 wallets                                                                                                                          |
| unknown outcomes resolved                            | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers match the database                           | ✓      | ✓      | ✓      | 4196 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send               | ✓      | ✓      | ✓      | 4196 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums                     | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                               |
| answers as their operation expects                   | ✓      | ✓      | ✓      | 3886 new transactions settled, 0 unlike their kind expects; 0 first answers marked as replays                                                                      |
| replays return the original                          | ✓      | ✓      | ✓      | 1155 replays compared, 0 differ, 0 without an answer                                                                                                               |
| key conflicts applied nothing                        | ✓      | ✓      | ✓      | 566 conflicts, 0 not answered 409 IDEMPOTENCY_KEY_CONFLICT, 0 without an answer; 0 keys no longer holding the original transaction                                 |
| contested refunds: one applied, one already reversed | ✓      | ✓      | ✓      | 155 refunds sent twice at once: 155 with one applied and one rejected as already reversed, 0 otherwise, 0 with a request never stored, 0 unresolved                |
| no reference reversed twice                          | ✓      | ✓      | ✓      | 558 processed reversals, 0 references reversed more than once                                                                                                      |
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
| outbox published                         | ✓      | ✓      | ✓      | 98060 outbox rows, 0 unpublished                                                                                                                                   |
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
| requests in the window                   | ✓      | ✓      | ✓      | 9631 started in the window (latency and outcomes), 9631 finished in it (throughput), 64 in flight at its end, 11801 sent                                             |
| requests answered as expected            | ✓      | ✓      | ✓      | 9631 of 9631 requests started in the window had the success their operation expects; at least 50% required                                                           |
| instances running                        | ✓      | ✓      | ✓      | 3 instances, 0 exited                                                                                                                                                |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                      |
| balance equals ledger                    | ✓      | ✓      | ✓      | 256 wallets, 0 differ                                                                                                                                                |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 256 wallets, 0 broken                                                                                                                                                |
| reconciliation consistent                | ✓      | ✓      | ✓      | 256 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                        |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 12057 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                  |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                   |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                            |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                           |
| outbox published                         | ✓      | ✓      | ✓      | 130374 outbox rows, 0 unpublished                                                                                                                                    |
| outbox holds every event once            | ✓      | ✓      | ✓      | 24114 events for 12057 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                          |
| at least one transaction applied         | ✓      | ✓      | ✓      | 11801 transactions PROCESSED on 256 wallets                                                                                                                          |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                            |
| answers as their operation expects       | ✓      | ✓      | ✓      | 11801 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                   |
| answers match the database               | ✓      | ✓      | ✓      | 11801 answers compared, 0 differ                                                                                                                                     |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 11801 stored, 0 not sent                                                                                                                                             |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 256 wallets, 0 differ                                                                                                                                                |
| instance metrics read                    | ✓      | ✓      | ✓      | 3 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                    |

### Bloco 9: carteira quente (hot), 3 instâncias, 64 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ---------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                   | ✓      | ✓      | ✓      | 883 started in the window (latency and outcomes), 883 finished in it (throughput), 64 in flight at its end, 1124 sent                                              |
| requests answered as expected            | ✓      | ✓      | ✓      | 883 of 883 requests started in the window had the success their operation expects; at least 50% required                                                           |
| instances running                        | ✓      | ✓      | ✓      | 3 instances, 0 exited                                                                                                                                              |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                    | ✓      | ✓      | ✓      | 1 wallets, 0 differ                                                                                                                                                |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 1 wallets, 0 broken                                                                                                                                                |
| reconciliation consistent                | ✓      | ✓      | ✓      | 1 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                        |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 1125 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                         | ✓      | ✓      | ✓      | 184404 outbox rows, 0 unpublished                                                                                                                                  |
| outbox holds every event once            | ✓      | ✓      | ✓      | 2250 events for 1125 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied         | ✓      | ✓      | ✓      | 1124 transactions PROCESSED on 1 wallets                                                                                                                           |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers as their operation expects       | ✓      | ✓      | ✓      | 1124 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database               | ✓      | ✓      | ✓      | 1124 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 1124 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 1 wallets, 0 differ                                                                                                                                                |
| instance metrics read                    | ✓      | ✓      | ✓      | 3 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 10: carteiras frias ao lado de uma quente (hot-cold), 3 instâncias, 4 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ---------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                   | ✓      | ✓      | ✓      | 2558 started in the window (latency and outcomes), 2558 finished in it (throughput), 4 in flight at its end, 3197 sent                                             |
| requests answered as expected            | ✓      | ✓      | ✓      | 2558 of 2558 requests started in the window had the success their operation expects; at least 50% required                                                         |
| instances running                        | ✓      | ✓      | ✓      | 3 instances, 0 exited                                                                                                                                              |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                    | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 16 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                | ✓      | ✓      | ✓      | 16 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 3213 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                         | ✓      | ✓      | ✓      | 195538 outbox rows, 0 unpublished                                                                                                                                  |
| outbox holds every event once            | ✓      | ✓      | ✓      | 6426 events for 3213 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied         | ✓      | ✓      | ✓      | 3197 transactions PROCESSED on 16 wallets                                                                                                                          |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers as their operation expects       | ✓      | ✓      | ✓      | 3197 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database               | ✓      | ✓      | ✓      | 3197 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 3197 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                               |
| instance metrics read                    | ✓      | ✓      | ✓      | 3 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 11: carteiras frias ao lado de uma quente (hot-cold), 3 instâncias, 64 clientes

| Conferência                                | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ------------------------------------------ | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                     | ✓      | ✓      | ✓      | 759 started in the window (latency and outcomes), 759 finished in it (throughput), 4 in flight at its end, 919 sent                                                |
| requests answered as expected              | ✓      | ✓      | ✓      | 759 of 759 requests started in the window had the success their operation expects; at least 50% required                                                           |
| requests in the window (hot wallet)        | ✓      | ✓      | ✓      | 868 started in the window (latency and outcomes), 868 finished in it (throughput), 60 in flight at its end, 1095 sent                                              |
| requests answered as expected (hot wallet) | ✓      | ✓      | ✓      | 868 of 868 requests started in the window had the success their operation expects; at least 50% required                                                           |
| instances running                          | ✓      | ✓      | ✓      | 3 instances, 0 exited                                                                                                                                              |
| quiet after the load                       | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                      | ✓      | ✓      | ✓      | 17 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                      | ✓      | ✓      | ✓      | 17 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                  | ✓      | ✓      | ✓      | 17 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction   | ✓      | ✓      | ✓      | 2031 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                        | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                        | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced                | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                           | ✓      | ✓      | ✓      | 212210 outbox rows, 0 unpublished                                                                                                                                  |
| outbox holds every event once              | ✓      | ✓      | ✓      | 4062 events for 2031 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                                | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied           | ✓      | ✓      | ✓      | 2014 transactions PROCESSED on 17 wallets                                                                                                                          |
| unknown outcomes resolved                  | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers as their operation expects         | ✓      | ✓      | ✓      | 2014 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database                 | ✓      | ✓      | ✓      | 2014 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send     | ✓      | ✓      | ✓      | 2014 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums           | ✓      | ✓      | ✓      | 17 wallets, 0 differ                                                                                                                                               |
| instance metrics read                      | ✓      | ✓      | ✓      | 3 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 12: mistura com replays, conflitos e reversão (mixed), 3 instâncias, 64 clientes

| Conferência                                          | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                      |
| ---------------------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| requests in the window                               | ✓      | ✓      | ✓      | 10438 started in the window (latency and outcomes), 10438 finished in it (throughput), 64 in flight at its end, 12938 sent                                          |
| requests answered as expected                        | ✓      | ✓      | ✓      | 10438 of 10438 requests started in the window had the success their operation expects; at least 50% required                                                        |
| instances running                                    | ✓      | ✓      | ✓      | 3 instances, 0 exited                                                                                                                                               |
| quiet after the load                                 | ✓      | ✓      | ✓      |                                                                                                                                                                     |
| balance equals ledger                                | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                                |
| ledger chain unbroken                                | ✓      | ✓      | ✓      | 16 wallets, 0 broken                                                                                                                                                |
| reconciliation consistent                            | ✓      | ✓      | ✓      | 16 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                        |
| one ledger entry per applied transaction             | ✓      | ✓      | ✓      | 9429 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                  |
| no duplicated debit                                  | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                  |
| no negative balance                                  | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                           |
| double-entry books balanced                          | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                          |
| outbox published                                     | ✓      | ✓      | ✓      | 238746 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once                        | ✓      | ✓      | ✓      | 17420 events for 9429 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                                          | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                         |
| at least one transaction applied                     | ✓      | ✓      | ✓      | 7975 transactions PROCESSED on 16 wallets                                                                                                                           |
| unknown outcomes resolved                            | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                           |
| answers match the database                           | ✓      | ✓      | ✓      | 9413 answers compared, 0 differ                                                                                                                                     |
| no transaction the client did not send               | ✓      | ✓      | ✓      | 9413 stored, 0 not sent                                                                                                                                             |
| balances equal the client's sums                     | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                                |
| answers as their operation expects                   | ✓      | ✓      | ✓      | 8727 new transactions settled, 0 unlike their kind expects; 0 first answers marked as replays                                                                       |
| replays return the original                          | ✓      | ✓      | ✓      | 2577 replays compared, 0 differ, 0 without an answer                                                                                                                |
| key conflicts applied nothing                        | ✓      | ✓      | ✓      | 1291 conflicts, 0 not answered 409 IDEMPOTENCY_KEY_CONFLICT, 0 without an answer; 0 keys no longer holding the original transaction                                 |
| contested refunds: one applied, one already reversed | ✓      | ✓      | ✓      | 343 refunds sent twice at once: 343 with one applied and one rejected as already reversed, 0 otherwise, 0 with a request never stored, 0 unresolved                 |
| no reference reversed twice                          | ✓      | ✓      | ✓      | 1281 processed reversals, 0 references reversed more than once                                                                                                      |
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
| outbox published                         | ✓      | ✓      | ✓      | 276876 outbox rows, 0 unpublished                                                                                                                                  |
| outbox holds every event once            | ✓      | ✓      | ✓      | 4100 events for 2050 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied         | ✓      | ✓      | ✓      | 2000 transactions PROCESSED on 50 wallets                                                                                                                          |
| every message applied once               | ✓      | ✓      | ✓      | 2000 messages: 0 not processed in the inbox, 0 without exactly one transaction, 0 not PROCESSED                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 2000 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 50 wallets, 0 differ                                                                                                                                               |
| no message dead-lettered                 | ✓      | ✓      | ✓      | 0 more in the dead-letter queue than before the repetition, 0 in it; queue_messages_dead_lettered_total grew by 0                                                  |
| duplicate deliveries counted             | ✓      | ✓      | ✓      | 200 duplicates sent, 200 counted by duplicate_deliveries_total                                                                                                     |
| instance metrics read                    | ✓      | ✓      | ✓      | 3 instances scraped when the interval opened and once quiet after it; 5 gauge readings, 0 missing                                                                  |

### Conferências finais (banco inteiro)

| Conferência                              | Resultado | Detalhe                                                                                                                                                                |
| ---------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| quiet after the group of 1 instances     | ✓         |                                                                                                                                                                        |
| quiet after the group of 3 instances     | ✓         |                                                                                                                                                                        |
| balance equals ledger                    | ✓         | 1764 wallets, 0 differ                                                                                                                                                 |
| ledger chain unbroken                    | ✓         | 1764 wallets, 0 broken                                                                                                                                                 |
| one ledger entry per applied transaction | ✓         | 145465 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                   |
| no duplicated debit                      | ✓         | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                     |
| no negative balance                      | ✓         | 0 wallets went below zero                                                                                                                                              |
| double-entry books balanced              | ✓         | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                             |
| outbox published                         | ✓         | 285076 outbox rows, 0 unpublished                                                                                                                                      |
| outbox holds every event once            | ✓         | 285076 events for 145465 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓         | 0 deadlocks                                                                                                                                                            |
| no reference reversed twice              | ✓         | 5496 processed reversals, 0 references reversed more than once                                                                                                         |
| nothing left pending                     | ✓         | 0 transactions PENDING or PENDING_REFERENCE                                                                                                                            |
| inbox processed                          | ✓         | 12000 inbox messages, 0 not processed                                                                                                                                  |
