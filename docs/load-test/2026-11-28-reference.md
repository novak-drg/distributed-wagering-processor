# Relatório do teste de carga

- **Execução:** `096b033c`
- **Início:** 2026-11-28T13:54:41.949Z
- **Fim:** 2026-11-28T14:05:40.606Z (duração: 659 s)
- **Código:** commit `1cf6ca2`, árvore limpa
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
| Ida e volta ao banco               | 0,61 ms (mediana de `SELECT 1` a partir do gerador)                                            |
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

| Bloco | Cenário          | Instâncias | Clientes | Repetições | Vazão (req/s; operações/s no mixed; msg/s na fila) | p50 (ms)               | p95 (ms)               | p99 (ms)               | Taxa de erro (%; na fila, fração não aplicada) | 503 (total) | LOCK_TIMEOUT (total) | Deadlocks (total, aprox.) | Outbox lag p99 (ms)                               | Esvaziamento da outbox (ms) | Corretude |
| ----- | ---------------- | ---------- | -------- | ---------- | -------------------------------------------------- | ---------------------- | ---------------------- | ---------------------- | ---------------------------------------------- | ----------- | -------------------- | ------------------------- | ------------------------------------------------- | --------------------------- | --------- |
| 1     | distinct         | 1          | 1        | 3          | 87 (82–87)                                         | 11,24 (11,23–11,84)    | 13,28 (13,24–14,49)    | 15,61 (14,96–17,32)    | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 514 (514–516)                                     | 338 (219–478)               | ✓         |
| 2     | distinct         | 1          | 32       | 3          | 651 (633–670)                                      | 49,42 (47,87–49,61)    | 64,12 (62,96–68,51)    | 70,83 (70,04–76,72)    | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 18355 (17143–19211) (inclui o limite do emulador) | 18594 (17425–19473)         | ✓         |
| 3     | hot              | 1          | 32       | 3          | 116 (112–116)                                      | 274,13 (273,47–284,27) | 298,54 (285,21–310,90) | 311,80 (287,77–316,92) | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 516 (515–517)                                     | 553 (440–605)               | ✓         |
| 4     | hot-cold         | 1          | 4        | 3          | 298 (270–300)                                      | 12,86 (12,75–13,03)    | 17,12 (17,05–18,20)    | 21,81 (21,72–27,50)    | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 527 (515–801)                                     | 233 (227–282)               | ✓         |
| 5     | hot-cold: frias  | 1          | 4        | 3          | 254 (241–270)                                      | 15,16 (14,06–16,15)    | 20,31 (19,20–21,06)    | 25,13 (22,82–25,24)    | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 1011 (794–1111) (inclui o limite do emulador)     | 1247 (1030–1305)            | ✓         |
| 5     | hot-cold: quente | 1          | 60       | 3          | 87 (79–94)                                         | 656,23 (634,03–767,89) | 777,96 (686,99–800,23) | 788,91 (695,69–811,89) | 0,00 (0,00–0,00)                               | 0           | —                    | —                         | —                                                 | —                           | —         |
| 6     | mixed            | 1          | 32       | 3          | 739 (686–748)                                      | 40,09 (39,36–43,10)    | 82,40 (81,25–90,86)    | 109,42 (107,99–117,39) | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 10353 (10240–10420) (inclui o limite do emulador) | 10499 (10390–10582)         | ✓         |
| 7     | queue            | 1          | —        | 3          | 252 (238–265)                                      | sem amostra            | sem amostra            | sem amostra            | 0,00 (0,00–0,00)                               | —           | 0                    | 0                         | 538 (531–550)                                     | 520 (351–530)               | ✓         |
| 8     | distinct         | 3          | 64       | 3          | 1466 (1429–1493)                                   | 42,62 (41,99–43,61)    | 55,61 (54,67–58,01)    | 66,86 (63,96–70,58)    | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 47049 (39956–48805) (inclui o limite do emulador) | 48096 (40869–49847)         | ✓         |
| 9     | hot              | 3          | 64       | 3          | 116 (116–116)                                      | 548,45 (540,70–548,77) | 608,30 (603,48–612,90) | 632,89 (617,13–637,52) | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 507 (505–510)                                     | 1021 (972–1033)             | ✓         |
| 10    | hot-cold         | 3          | 4        | 3          | 326 (325–326)                                      | 11,88 (11,80–11,90)    | 14,86 (14,76–14,88)    | 19,07 (18,08–20,20)    | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 513 (512–514) (inclui o limite do emulador)       | 309 (245–438)               | ✓         |
| 11    | hot-cold: frias  | 3          | 4        | 3          | 308 (304–313)                                      | 12,67 (12,42–12,74)    | 15,65 (15,54–16,16)    | 19,74 (18,71–20,20)    | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 513 (512–516) (inclui o limite do emulador)       | 848 (789–1018)              | ✓         |
| 11    | hot-cold: quente | 3          | 60       | 3          | 105 (104–106)                                      | 574,03 (567,90–577,87) | 633,34 (613,36–647,56) | 647,97 (638,44–685,93) | 0,00 (0,00–0,00)                               | 0           | —                    | —                         | —                                                 | —                           | —         |
| 12    | mixed            | 3          | 64       | 3          | 1283 (1142–1322)                                   | 33,79 (33,29–37,72)    | 162,60 (150,83–188,98) | 270,09 (241,16–313,22) | 0,00 (0,00–0,00)                               | 0           | 0                    | 0                         | 9603 (7525–10332) (inclui o limite do emulador)   | 9900 (7692–10637)           | ✓         |
| 13    | queue            | 3          | —        | 3          | 486 (395–545)                                      | sem amostra            | sem amostra            | sem amostra            | 0,00 (0,00–0,00)                               | —           | 0                    | 0                         | 522 (463–529)                                     | 341 (334–345)               | ✓         |

Na fila, a vazão é de mensagens por segundo e não há latência de pedido nem 503: o tempo até aplicar fica na seção do bloco. As latências de blocos saturados incluem a fila dos clientes (laço fechado, seção 3).

No `hot-cold`, um bloco com carteira quente tem duas linhas: "frias" com os clientes das carteiras frias e "quente" com os da carteira quente, cada uma com os próprios pedidos e 503. `LOCK_TIMEOUT`, deadlocks, outbox e corretude são do bloco inteiro e ficam na linha "frias".

## 5. Blocos

### Bloco 1: carteiras distintas (distinct), 1 instância, 1 cliente

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 82            | 11,84    | 14,49    | 17,32    | 30,55       | 655                            | 655                  | 1             | 0,00 %       | 2,5                             | 95                        |
| 2         | 8,0        | 87            | 11,23    | 13,24    | 14,96    | 38,60       | 694                            | 694                  | 1             | 0,00 %       | 2,5                             | 118                       |
| 3         | 8,0        | 87            | 11,24    | 13,28    | 15,61    | 19,69       | 694                            | 694                  | 1             | 0,00 %       | 1,2                             | 112                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 78, último 83, mínimo 78, máximo 86.
- Repetição 2 (8 segundos): primeiro segundo 85, último 87, mínimo 85, máximo 90.
- Repetição 3 (8 segundos): primeiro segundo 84, último 85, mínimo 84, máximo 89.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 655                                               | nenhum           |
| 2         | 200 × 694                                               | nenhum           |
| 3         | 200 × 694                                               | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host         | load-instance-1 |
| --------- | ------------ | --------------- |
| 1         | 418,5 / 13,1 | 45,9 / 1,4      |
| 2         | 374,3 / 11,7 | 34,9 / 1,1      |
| 3         | 400,8 / 12,5 | 31,1 / 1,0      |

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
| 1         | 655              | 0,93       | 0,00 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 2,5            |
| 2         | 694              | 0,88       | 0,14 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 2,5            |
| 3         | 694              | 0,87       | 0,00 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 2,5            |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 1310              | 262,00   | 491,00   | 514,00   | 521,00      | 219               | — (primeira do grupo)               | —          |
| 2         | 1390              | 275,00   | 491,00   | 516,00   | 521,00      | 338               | 12,2                                | —          |
| 3         | 1388              | 263,00   | 491,00   | 514,00   | 521,00      | 478               | 12,7                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 84                                        | 0,5                                                             |
| 2         | 84                                        | 0,5                                                             |
| 3         | 90                                        | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 1356                  | 1310                 | não comparável                     | não comparável   | não comparável   |
| 2         | 1390                  | 1390                 | ≤ 500                              | ≤ 500            | ≤ 1000           |
| 3         | 1462                  | 1388                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 46 pendentes, mais antigo 0,3 s; 1 s → 16 pendentes, mais antigo 0,1 s; 2 s → 84 pendentes, mais antigo 0,5 s; 3 s → 54 pendentes, mais antigo 0,3 s; 4 s → 26 pendentes, mais antigo 0,2 s; 5 s → 36 pendentes, mais antigo 0,2 s; 6 s → 66 pendentes, mais antigo 0,4 s; 7 s → 32 pendentes, mais antigo 0,2 s; 8 s → 10 pendentes, mais antigo 0,1 s.
- Repetição 2 (9 leituras): 0 s → 10 pendentes, mais antigo 0,1 s; 1 s → 72 pendentes, mais antigo 0,4 s; 2 s → 44 pendentes, mais antigo 0,3 s; 3 s → 12 pendentes, mais antigo 0,1 s; 4 s → 82 pendentes, mais antigo 0,5 s; 5 s → 48 pendentes, mais antigo 0,3 s; 6 s → 16 pendentes, mais antigo 0,1 s; 7 s → 84 pendentes, mais antigo 0,5 s; 8 s → 48 pendentes, mais antigo 0,3 s.
- Repetição 3 (9 leituras): 0 s → 72 pendentes, mais antigo 0,4 s; 1 s → 42 pendentes, mais antigo 0,2 s; 2 s → 10 pendentes, mais antigo 0,1 s; 3 s → 80 pendentes, mais antigo 0,5 s; 4 s → 50 pendentes, mais antigo 0,3 s; 5 s → 18 pendentes, mais antigo 0,1 s; 6 s → 90 pendentes, mais antigo 0,5 s; 7 s → 48 pendentes, mais antigo 0,3 s; 8 s → 16 pendentes, mais antigo 0,1 s.

### Bloco 2: carteiras distintas (distinct), 1 instância, 32 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 651           | 49,42    | 64,12    | 70,83    | 81,40       | 5204                           | 5204                 | 32            | 0,00 %       | 12,5                            | 661                       |
| 2         | 8,0        | 633           | 49,61    | 68,51    | 76,72    | 107,69      | 5060                           | 5060                 | 32            | 0,00 %       | 13,1                            | 650                       |
| 3         | 8,0        | 670           | 47,87    | 62,96    | 70,04    | 80,12       | 5362                           | 5362                 | 32            | 0,00 %       | 11,3                            | 698                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 621, último 642, mínimo 621, máximo 684.
- Repetição 2 (8 segundos): primeiro segundo 640, último 618, mínimo 587, máximo 692.
- Repetição 3 (8 segundos): primeiro segundo 673, último 680, mínimo 635, máximo 692.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 5204                                              | nenhum           |
| 2         | 200 × 5060                                              | nenhum           |
| 3         | 200 × 5362                                              | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-1 |
| --------- | ------------- | --------------- |
| 1         | 1057,2 / 33,0 | 111,5 / 3,5     |
| 2         | 1037,9 / 32,4 | 107,2 / 3,3     |
| 3         | 1088,6 / 34,0 | 104,3 / 3,3     |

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
| 1         | 5213             | 2,51       | 3,80 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 10             |
| 2         | 5071             | 2,42       | 4,50 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 10             |
| 3         | 5366             | 2,40       | 2,66 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 10             |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 10408             | 10990,00 | 16537,00 | 17143,00 | 17293,00    | 17425             | 12,4                                | inclui o limite do emulador |
| 2         | 10128             | 12275,00 | 17792,00 | 18355,00 | 18515,00    | 18594             | 35,9                                | inclui o limite do emulador |
| 3         | 10728             | 11952,00 | 18519,00 | 19211,00 | 19386,00    | 19473             | 35,3                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 2172 para 10226 na repetição 1; pendentes de 2268 para 10110 na repetição 2; pendentes de 2344 para 10648 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 10226                                     | 7,9                                                             |
| 2         | 10110                                     | 8,0                                                             |
| 3         | 10648                                     | 8,0                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 12624                 | 10408                | não comparável                     | não comparável   | não comparável   |
| 2         | 12448                 | 10128                | não comparável                     | não comparável   | não comparável   |
| 3         | 13118                 | 10728                | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 2172 pendentes, mais antigo 1,8 s; 1 s → 3138 pendentes, mais antigo 2,5 s; 2 s → 4112 pendentes, mais antigo 3,3 s; 3 s → 5140 pendentes, mais antigo 4,0 s; 4 s → 6136 pendentes, mais antigo 4,8 s; 5 s → 7222 pendentes, mais antigo 5,6 s; 6 s → 8240 pendentes, mais antigo 6,3 s; 7 s → 9216 pendentes, mais antigo 7,1 s; 8 s → 10226 pendentes, mais antigo 7,9 s.
- Repetição 2 (9 leituras): 0 s → 2268 pendentes, mais antigo 1,7 s; 1 s → 3276 pendentes, mais antigo 2,5 s; 2 s → 4328 pendentes, mais antigo 3,3 s; 3 s → 5354 pendentes, mais antigo 4,1 s; 4 s → 6384 pendentes, mais antigo 4,8 s; 5 s → 7348 pendentes, mais antigo 5,6 s; 6 s → 8252 pendentes, mais antigo 6,4 s; 7 s → 9162 pendentes, mais antigo 7,2 s; 8 s → 10110 pendentes, mais antigo 8,0 s.
- Repetição 3 (9 leituras): 0 s → 2344 pendentes, mais antigo 1,8 s; 1 s → 3368 pendentes, mais antigo 2,5 s; 2 s → 4388 pendentes, mais antigo 3,3 s; 3 s → 5484 pendentes, mais antigo 4,1 s; 4 s → 6534 pendentes, mais antigo 4,8 s; 5 s → 7536 pendentes, mais antigo 5,6 s; 6 s → 8542 pendentes, mais antigo 6,4 s; 7 s → 9578 pendentes, mais antigo 7,2 s; 8 s → 10648 pendentes, mais antigo 8,0 s.

### Bloco 3: carteira quente (hot), 1 instância, 32 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 116           | 274,13   | 285,21   | 287,77   | 293,23      | 930                            | 930                  | 32            | 0,00 %       | 2,2                             | 263                       |
| 2         | 8,0        | 116           | 273,47   | 298,54   | 311,80   | 322,60      | 930                            | 930                  | 32            | 0,00 %       | 2,9                             | 270                       |
| 3         | 8,0        | 112           | 284,27   | 310,90   | 316,92   | 322,52      | 897                            | 897                  | 32            | 0,00 %       | 4,9                             | 257                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 116, último 118, mínimo 115, máximo 119.
- Repetição 2 (8 segundos): primeiro segundo 118, último 116, mínimo 110, máximo 119.
- Repetição 3 (8 segundos): primeiro segundo 107, último 112, mínimo 107, máximo 118.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 930                                               | nenhum           |
| 2         | 200 × 930                                               | nenhum           |
| 3         | 200 × 897                                               | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host         | load-instance-1 |
| --------- | ------------ | --------------- |
| 1         | 456,3 / 14,3 | 43,4 / 1,4      |
| 2         | 465,0 / 14,5 | 45,5 / 1,4      |
| 3         | 556,5 / 17,4 | 41,2 / 1,3      |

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
| 1         | 1917             | 130,43     | 100,00 %      | 49,92 %        | 0,00 %          | 0,00 %           | ≤ 50             | ≤ 250            | ≤ 500            |
| 2         | 1915             | 130,56     | 100,00 %      | 49,92 %        | 0,00 %          | 0,00 %           | ≤ 50             | ≤ 500            | ≤ 500            |
| 3         | 1843             | 135,47     | 100,00 %      | 49,92 %        | 0,00 %          | 0,00 %           | ≤ 50             | ≤ 500            | ≤ 500            |

Linha de base, sem disputa por construção (bloco 2, `distinct` com 1 instância e 32 clientes): repetição 1: média 2,51 ms, p99 ≤ 10 ms; repetição 2: média 2,42 ms, p99 ≤ 10 ms; repetição 3: média 2,40 ms, p99 ≤ 10 ms. O que passa disso é disputa pela trava.

Neste bloco todos os clientes disputam uma carteira. Parte da espera de um pedido é pela conexão do pool, que nenhuma métrica separa: a latência do cliente soma as duas esperas, e `wallet_lock_wait_seconds` enxerga só a da trava.

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 1862              | 275,00   | 490,00   | 515,00   | 521,00      | 440               | 40,2                                | —          |
| 2         | 1860              | 257,00   | 490,00   | 516,00   | 522,00      | 605               | 19,9                                | —          |
| 3         | 1794              | 262,00   | 492,00   | 517,00   | 523,00      | 553               | 14,1                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 114                                       | 0,5                                                             |
| 2         | 110                                       | 0,5                                                             |
| 3         | 116                                       | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 1958                  | 1862                 | não comparável                     | não comparável   | não comparável   |
| 2         | 2012                  | 1860                 | não comparável                     | não comparável   | não comparável   |
| 3         | 1922                  | 1794                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 44 pendentes, mais antigo 0,2 s; 1 s → 80 pendentes, mais antigo 0,3 s; 2 s → 16 pendentes, mais antigo 0,1 s; 3 s → 104 pendentes, mais antigo 0,4 s; 4 s → 40 pendentes, mais antigo 0,2 s; 5 s → 114 pendentes, mais antigo 0,5 s; 6 s → 50 pendentes, mais antigo 0,2 s; 7 s → 90 pendentes, mais antigo 0,4 s; 8 s → 56 pendentes, mais antigo 0,2 s.
- Repetição 2 (9 leituras): 0 s → 90 pendentes, mais antigo 0,4 s; 1 s → 32 pendentes, mais antigo 0,1 s; 2 s → 110 pendentes, mais antigo 0,5 s; 3 s → 54 pendentes, mais antigo 0,3 s; 4 s → 28 pendentes, mais antigo 0,1 s; 5 s → 76 pendentes, mais antigo 0,3 s; 6 s → 4 pendentes, mais antigo 0,0 s; 7 s → 82 pendentes, mais antigo 0,4 s; 8 s → 8 pendentes, mais antigo 0,0 s.
- Repetição 3 (9 leituras): 0 s → 66 pendentes, mais antigo 0,4 s; 1 s → 30 pendentes, mais antigo 0,1 s; 2 s → 116 pendentes, mais antigo 0,5 s; 3 s → 54 pendentes, mais antigo 0,2 s; 4 s → 24 pendentes, mais antigo 0,1 s; 5 s → 76 pendentes, mais antigo 0,3 s; 6 s → 2 pendentes, mais antigo 0,0 s; 7 s → 80 pendentes, mais antigo 0,4 s; 8 s → 12 pendentes, mais antigo 0,1 s.

### Bloco 4: carteiras frias ao lado de uma quente (hot-cold), 1 instância, 4 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 298           | 12,86    | 17,12    | 21,81    | 33,05       | 2384                           | 2384                 | 4             | 0,00 %       | 6,6                             | 348                       |
| 2         | 8,0        | 300           | 12,75    | 17,05    | 21,72    | 32,97       | 2402                           | 2402                 | 4             | 0,00 %       | 5,7                             | 381                       |
| 3         | 8,0        | 270           | 13,03    | 18,20    | 27,50    | 575,17      | 2160                           | 2160                 | 4             | 0,00 %       | 5,5                             | 335                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 297, último 293, mínimo 292, máximo 312.
- Repetição 2 (8 segundos): primeiro segundo 293, último 300, mínimo 292, máximo 309.
- Repetição 3 (8 segundos): primeiro segundo 302, último 284, mínimo 84, máximo 319.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 2384                                              | nenhum           |
| 2         | 200 × 2402                                              | nenhum           |
| 3         | 200 × 2160                                              | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-1 |
| --------- | ------------- | --------------- |
| 1         | 773,3 / 24,2  | 79,2 / 2,5      |
| 2         | 721,0 / 22,5  | 77,6 / 2,4      |
| 3         | 1063,0 / 33,2 | 71,1 / 2,2      |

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
| 1         | 2384             | 0,97       | 0,21 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 5              |
| 2         | 2402             | 0,95       | 0,21 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 5              |
| 3         | 2160             | 1,10       | 0,32 %        | 0,14 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 5              |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 4768              | 290,00   | 504,00   | 527,00   | 532,00      | 282               | 13,9                                | —          |
| 2         | 4804              | 278,00   | 491,00   | 515,00   | 529,00      | 227               | 20,4                                | —          |
| 3         | 4322              | 295,00   | 507,00   | 801,00   | 819,00      | 233               | 23,6                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 272                                       | 0,5                                                             |
| 2         | 246                                       | 0,4                                                             |
| 3         | 330                                       | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 4830                  | 4768                 | não comparável                     | não comparável   | não comparável   |
| 2         | 5032                  | 4804                 | não comparável                     | não comparável   | não comparável   |
| 3         | 4658                  | 4322                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 54 pendentes, mais antigo 0,1 s; 1 s → 98 pendentes, mais antigo 0,2 s; 2 s → 266 pendentes, mais antigo 0,4 s; 3 s → 22 pendentes, mais antigo 0,0 s; 4 s → 232 pendentes, mais antigo 0,4 s; 5 s → 76 pendentes, mais antigo 0,1 s; 6 s → 272 pendentes, mais antigo 0,5 s; 7 s → 186 pendentes, mais antigo 0,3 s; 8 s → 140 pendentes, mais antigo 0,3 s.
- Repetição 2 (9 leituras): 0 s → 220 pendentes, mais antigo 0,3 s; 1 s → 14 pendentes, mais antigo 0,0 s; 2 s → 182 pendentes, mais antigo 0,3 s; 3 s → 192 pendentes, mais antigo 0,3 s; 4 s → 174 pendentes, mais antigo 0,3 s; 5 s → 28 pendentes, mais antigo 0,1 s; 6 s → 246 pendentes, mais antigo 0,4 s; 7 s → 148 pendentes, mais antigo 0,3 s; 8 s → 118 pendentes, mais antigo 0,2 s.
- Repetição 3 (9 leituras): 0 s → 330 pendentes, mais antigo 0,5 s; 1 s → 110 pendentes, mais antigo 0,2 s; 2 s → 120 pendentes, mais antigo 0,2 s; 3 s → 308 pendentes, mais antigo 0,5 s; 4 s → 120 pendentes, mais antigo 0,2 s; 5 s → 58 pendentes, mais antigo 0,1 s; 6 s → 290 pendentes, mais antigo 0,5 s; 7 s → 188 pendentes, mais antigo 0,3 s; 8 s → 84 pendentes, mais antigo 0,2 s.

### Bloco 5: carteiras frias ao lado de uma quente (hot-cold), 1 instância, 64 clientes

#### Repetições (clientes das carteiras frias)

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 241           | 16,15    | 21,06    | 25,24    | 47,88       | 1926                           | 1926                 | 4             | 0,00 %       | 3,3                             | 463                       |
| 2         | 8,0        | 254           | 15,16    | 20,31    | 25,13    | 36,54       | 2028                           | 2028                 | 4             | 0,00 %       | 5,7                             | 488                       |
| 3         | 8,0        | 270           | 14,06    | 19,20    | 22,82    | 35,91       | 2162                           | 2162                 | 4             | 0,00 %       | 6,1                             | 500                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 259, último 234, mínimo 232, máximo 259.
- Repetição 2 (8 segundos): primeiro segundo 231, último 273, mínimo 231, máximo 276.
- Repetição 3 (8 segundos): primeiro segundo 265, último 273, mínimo 255, máximo 280.

#### Erros por status e código (clientes das carteiras frias)

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 1926                                              | nenhum           |
| 2         | 200 × 2028                                              | nenhum           |
| 3         | 200 × 2162                                              | nenhum           |

#### Carteiras frias com e sem a carteira quente

Mediana das repetições e, entre parênteses, o mínimo e o máximo. A linha de base são os mesmos clientes das frias, nas mesmas instâncias, sem a carteira quente. Num laço fechado a vazão das frias é o número de clientes delas ÷ a latência: ela cai porque cada pedido demora mais.

| Clientes                                     | Bloco | Número de clientes | Vazão (req/s) | p50 (ms)               | p95 (ms)               | p99 (ms)               | Taxa de erro (%) | 503 (total) |
| -------------------------------------------- | ----- | ------------------ | ------------- | ---------------------- | ---------------------- | ---------------------- | ---------------- | ----------- |
| frias, sem a carteira quente (linha de base) | 4     | 4                  | 298 (270–300) | 12,86 (12,75–13,03)    | 17,12 (17,05–18,20)    | 21,81 (21,72–27,50)    | 0,00 (0,00–0,00) | 0           |
| frias, com a carteira quente                 | 5     | 4                  | 254 (241–270) | 15,16 (14,06–16,15)    | 20,31 (19,20–21,06)    | 25,13 (22,82–25,24)    | 0,00 (0,00–0,00) | 0           |
| carteira quente                              | 5     | 60                 | 87 (79–94)    | 656,23 (634,03–767,89) | 777,96 (686,99–800,23) | 788,91 (695,69–811,89) | 0,00 (0,00–0,00) | 0           |

#### Clientes da carteira quente (60)

| Repetição | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | Respostas por status HTTP | Erros por código |
| --------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------- | ---------------- |
| 1         | 79            | 767,89   | 800,23   | 811,89   | 829,91      | 632                            | 632                  | 60            | 0,00 %       | 200 × 632                 | nenhum           |
| 2         | 87            | 656,23   | 777,96   | 788,91   | 797,31      | 698                            | 698                  | 60            | 0,00 %       | 200 × 698                 | nenhum           |
| 3         | 94            | 634,03   | 686,99   | 695,69   | 700,60      | 752                            | 752                  | 60            | 0,00 %       | 200 × 752                 | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host         | load-instance-1 |
| --------- | ------------ | --------------- |
| 1         | 723,8 / 22,6 | 84,8 / 2,7      |
| 2         | 973,3 / 30,4 | 87,1 / 2,7      |
| 3         | 849,4 / 26,5 | 95,0 / 3,0      |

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
| 1         | 3303             | 152,89     | 41,87 %       | 21,25 %        | 20,80 %         | 0,00 %           | ≤ 2,5            | ≤ 1000           | ≤ 1000           |
| 2         | 3537             | 142,67     | 42,86 %       | 21,35 %        | 21,29 %         | 0,00 %           | ≤ 2,5            | ≤ 1000           | ≤ 1000           |
| 3         | 3777             | 132,30     | 42,97 %       | 21,53 %        | 21,23 %         | 0,00 %           | ≤ 2,5            | ≤ 1000           | ≤ 1000           |

Neste bloco as falhas transitórias por motivo e a espera de trava somam as carteiras frias e a quente: as métricas são por instância, não por carteira. Uma carteira fria nunca tem dois pedidos em voo, então um 503 de uma fria não vem de espera pela trava dela: vem do pool (`POOL_EXHAUSTED`) ou do banco. A espera por uma conexão do pool não aparece em nenhuma métrica: está só na latência do cliente.

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 5122              | 536,00   | 993,00   | 1011,00  | 1020,00     | 1247              | 22,8                                | inclui o limite do emulador |
| 2         | 5450              | 217,00   | 748,00   | 794,00   | 816,00      | 1030              | 22,4                                | inclui o limite do emulador |
| 3         | 5826              | 489,00   | 1084,00  | 1111,00  | 1126,00     | 1305              | 22,9                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 98 para 578 na repetição 1; pendentes de 292 para 496 na repetição 2; pendentes de 144 para 730 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 578                                       | 0,9                                                             |
| 2         | 496                                       | 0,7                                                             |
| 3         | 730                                       | 1,0                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 5332                  | 5122                 | não comparável                     | não comparável   | não comparável   |
| 2         | 5862                  | 5450                 | não comparável                     | não comparável   | não comparável   |
| 3         | 6086                  | 5826                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 98 pendentes, mais antigo 0,1 s; 1 s → 358 pendentes, mais antigo 0,5 s; 2 s → 300 pendentes, mais antigo 0,5 s; 3 s → 288 pendentes, mais antigo 0,5 s; 4 s → 300 pendentes, mais antigo 0,5 s; 5 s → 348 pendentes, mais antigo 0,6 s; 6 s → 392 pendentes, mais antigo 0,7 s; 7 s → 472 pendentes, mais antigo 0,7 s; 8 s → 578 pendentes, mais antigo 0,9 s.
- Repetição 2 (9 leituras): 0 s → 292 pendentes, mais antigo 0,5 s; 1 s → 170 pendentes, mais antigo 0,3 s; 2 s → 102 pendentes, mais antigo 0,2 s; 3 s → 88 pendentes, mais antigo 0,1 s; 4 s → 90 pendentes, mais antigo 0,1 s; 5 s → 132 pendentes, mais antigo 0,2 s; 6 s → 192 pendentes, mais antigo 0,3 s; 7 s → 330 pendentes, mais antigo 0,5 s; 8 s → 496 pendentes, mais antigo 0,7 s.
- Repetição 3 (9 leituras): 0 s → 144 pendentes, mais antigo 0,2 s; 1 s → 182 pendentes, mais antigo 0,2 s; 2 s → 312 pendentes, mais antigo 0,4 s; 3 s → 296 pendentes, mais antigo 0,4 s; 4 s → 316 pendentes, mais antigo 0,4 s; 5 s → 372 pendentes, mais antigo 0,5 s; 6 s → 438 pendentes, mais antigo 0,6 s; 7 s → 568 pendentes, mais antigo 0,8 s; 8 s → 730 pendentes, mais antigo 1,0 s.

### Bloco 6: mistura com replays, conflitos e reversão (mixed), 1 instância, 32 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (operações/s; um par disputado conta como uma operação) | Pedidos HTTP/s | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------------------------------------------------------- | -------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 739                                                           | 758            | 40,09    | 82,40    | 107,99   | 177,19      | 5914                           | 5914                 | 32            | 0,00 %       | 11,3                            | 850                       |
| 2         | 8,0        | 748                                                           | 767            | 39,36    | 81,25    | 109,42   | 162,30      | 5987                           | 5987                 | 32            | 0,00 %       | 12,3                            | 868                       |
| 3         | 8,0        | 686                                                           | 703            | 43,10    | 90,86    | 117,39   | 173,13      | 5485                           | 5485                 | 32            | 0,00 %       | 11,7                            | 798                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 737, último 764, mínimo 713, máximo 764.
- Repetição 2 (8 segundos): primeiro segundo 712, último 785, mínimo 683, máximo 789.
- Repetição 3 (8 segundos): primeiro segundo 738, último 705, mínimo 614, máximo 738.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código                                                                           |
| --------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 1         | 200 × 4563; 409 × 587; 422 × 764                        | IDEMPOTENCY_KEY_CONFLICT × 587; INSUFFICIENT_FUNDS × 574; REFERENCE_ALREADY_REVERSED × 190 |
| 2         | 200 × 4604; 409 × 597; 422 × 786                        | IDEMPOTENCY_KEY_CONFLICT × 597; INSUFFICIENT_FUNDS × 596; REFERENCE_ALREADY_REVERSED × 190 |
| 3         | 200 × 4228; 409 × 544; 422 × 713                        | IDEMPOTENCY_KEY_CONFLICT × 544; INSUFFICIENT_FUNDS × 536; REFERENCE_ALREADY_REVERSED × 177 |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-1 |
| --------- | ------------- | --------------- |
| 1         | 983,0 / 30,7  | 106,5 / 3,3     |
| 2         | 998,1 / 31,2  | 110,5 / 3,5     |
| 3         | 1126,6 / 35,2 | 107,1 / 3,3     |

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
| 1         | 4537             | 10,60      | 51,18 %       | 0,51 %         | 0,00 %          | 0,00 %           | ≤ 10             | ≤ 50             | ≤ 50             |
| 2         | 4619             | 10,47      | 50,75 %       | 0,50 %         | 0,00 %          | 0,00 %           | ≤ 10             | ≤ 50             | ≤ 50             |
| 3         | 4210             | 11,77      | 54,09 %       | 1,09 %         | 0,00 %          | 0,00 %           | ≤ 10             | ≤ 50             | ≤ 100            |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 7989              | 7826,00  | 10155,00 | 10420,00 | 10484,00    | 10582             | 23,2                                | inclui o limite do emulador |
| 2         | 8063              | 7834,00  | 10085,00 | 10353,00 | 10414,00    | 10499             | 30,0                                | inclui o limite do emulador |
| 3         | 7401              | 8332,00  | 10047,00 | 10240,00 | 10302,00    | 10390             | 28,7                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 1461 para 7036 na repetição 1; pendentes de 1452 para 7053 na repetição 2; pendentes de 1507 para 6668 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 7036                                      | 7,1                                                             |
| 2         | 7053                                      | 7,0                                                             |
| 3         | 6668                                      | 7,3                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 9494                  | 7989                 | não comparável                     | não comparável   | não comparável   |
| 2         | 9568                  | 8063                 | não comparável                     | não comparável   | não comparável   |
| 3         | 8952                  | 7401                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 1461 pendentes, mais antigo 1,4 s; 1 s → 2194 pendentes, mais antigo 2,1 s; 2 s → 2891 pendentes, mais antigo 2,8 s; 3 s → 3584 pendentes, mais antigo 3,5 s; 4 s → 4252 pendentes, mais antigo 4,2 s; 5 s → 4953 pendentes, mais antigo 5,0 s; 6 s → 5603 pendentes, mais antigo 5,7 s; 7 s → 6302 pendentes, mais antigo 6,4 s; 8 s → 7036 pendentes, mais antigo 7,1 s.
- Repetição 2 (9 leituras): 0 s → 1452 pendentes, mais antigo 1,5 s; 1 s → 2143 pendentes, mais antigo 2,2 s; 2 s → 2841 pendentes, mais antigo 2,8 s; 3 s → 3534 pendentes, mais antigo 3,5 s; 4 s → 4216 pendentes, mais antigo 4,2 s; 5 s → 4923 pendentes, mais antigo 4,9 s; 6 s → 5665 pendentes, mais antigo 5,6 s; 7 s → 6318 pendentes, mais antigo 6,3 s; 8 s → 7053 pendentes, mais antigo 7,0 s.
- Repetição 3 (9 leituras): 0 s → 1507 pendentes, mais antigo 1,4 s; 1 s → 2223 pendentes, mais antigo 2,1 s; 2 s → 2789 pendentes, mais antigo 2,9 s; 3 s → 3436 pendentes, mais antigo 3,6 s; 4 s → 4058 pendentes, mais antigo 4,3 s; 5 s → 4681 pendentes, mais antigo 5,1 s; 6 s → 5311 pendentes, mais antigo 5,8 s; 7 s → 5975 pendentes, mais antigo 6,6 s; 8 s → 6668 pendentes, mais antigo 7,3 s.

### Bloco 7: entrada pela fila (queue), 1 instância

#### Repetições

| Repetição | Duração (s) | Vazão (msg/s) | Fração não aplicada | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ----------- | ------------- | ------------------- | ------------------------------- | ------------------------- |
| 1         | 7,5         | 265           | 0,00 %              | 5,1                             | 331                       |
| 2         | 7,9         | 252           | 0,00 %              | 3,7                             | 308                       |
| 3         | 8,4         | 238           | 0,00 %              | 4,4                             | 298                       |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host         | load-instance-1 |
| --------- | ------------ | --------------- |
| 1         | 702,3 / 21,9 | 78,6 / 2,5      |
| 2         | 840,4 / 26,3 | 73,9 / 2,3      |
| 3         | 755,2 / 23,6 | 72,0 / 2,3      |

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
| 1         | 2000             | 1,53       | 0,90 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 2,5            | ≤ 5              |
| 2         | 2000             | 1,56       | 1,60 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 2,5            | ≤ 10             |
| 3         | 2000             | 1,46       | 0,15 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 2,5            | ≤ 5              |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai da última mensagem aplicada até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 4000              | 304,00   | 514,00   | 531,00   | 540,00      | 530               | 26,1                                | —          |
| 2         | 4000              | 328,00   | 524,00   | 538,00   | 545,00      | 520               | 15,9                                | —          |
| 3         | 4000              | 324,00   | 532,00   | 550,00   | 568,00      | 351               | 17,0                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 306                                       | 0,5                                                             |
| 2         | 298                                       | 0,5                                                             |
| 3         | 290                                       | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |
| 2         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |
| 3         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo, do primeiro envio até a quietude):

- Repetição 1 (9 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 72 pendentes, mais antigo 0,1 s; 2 s → 102 pendentes, mais antigo 0,2 s; 3 s → 248 pendentes, mais antigo 0,4 s; 4 s → 164 pendentes, mais antigo 0,3 s; 5 s → 110 pendentes, mais antigo 0,2 s; 6 s → 306 pendentes, mais antigo 0,5 s; 7 s → 104 pendentes, mais antigo 0,2 s; 8 s → 162 pendentes, mais antigo 0,5 s.
- Repetição 2 (9 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 30 pendentes, mais antigo 0,2 s; 2 s → 158 pendentes, mais antigo 0,3 s; 3 s → 298 pendentes, mais antigo 0,5 s; 4 s → 46 pendentes, mais antigo 0,1 s; 5 s → 212 pendentes, mais antigo 0,4 s; 6 s → 162 pendentes, mais antigo 0,3 s; 7 s → 160 pendentes, mais antigo 0,4 s; 8 s → 164 pendentes, mais antigo 0,2 s.
- Repetição 3 (10 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 32 pendentes, mais antigo 0,3 s; 2 s → 160 pendentes, mais antigo 0,3 s; 3 s → 268 pendentes, mais antigo 0,5 s; 4 s → 110 pendentes, mais antigo 0,2 s; 5 s → 134 pendentes, mais antigo 0,3 s; 6 s → 290 pendentes, mais antigo 0,5 s; 7 s → 126 pendentes, mais antigo 0,2 s; 8 s → 258 pendentes, mais antigo 0,4 s; 9 s → 0 pendentes, mais antigo 0,0 s.

#### Fila

| Repetição | Mensagens enviadas | Duplicatas enviadas | Entregas duplicadas vistas (`duplicate_deliveries_total`) | Mensagens na DLQ | Retentativas (informativo) | Envio (ms) | Do último envio à última aplicada (ms) |
| --------- | ------------------ | ------------------- | --------------------------------------------------------- | ---------------- | -------------------------- | ---------- | -------------------------------------- |
| 1         | 2000               | 200                 | 200                                                       | 0                | 0                          | 347        | 7201                                   |
| 2         | 2000               | 200                 | 200                                                       | 0                | 0                          | 822        | 7115                                   |
| 3         | 2000               | 200                 | 200                                                       | 0                | 0                          | 1446       | 6967                                   |

As retentativas de entrega são informativas: registradas, não conferidas. O tempo até aplicar (relógio do host: instante de `processed_at` da inbox menos o envio do lote) é sobretudo tempo em fila, porque a fila é despejada de uma vez. O tratamento por mensagem vem do histograma `queue_message_handling_seconds` e é aproximado pelas faixas.

| Repetição | Mensagens com tempo | Tempo até aplicar p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Tratamento por mensagem, média (ms) | p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | ------------------- | -------------------------- | -------- | -------- | ----------- | ----------------------------------- | ---------------- | ---------------- | ---------------- |
| 1         | 2000                | 3755,00                    | 6910,00  | 7166,00  | 7220,00     | 23,59                               | ≤ 25             | ≤ 50             | ≤ 50             |
| 2         | 2000                | 3909,00                    | 6892,00  | 7109,00  | 7154,00     | 24,13                               | ≤ 25             | ≤ 50             | ≤ 100            |
| 3         | 2000                | 4223,00                    | 6723,00  | 6964,00  | 7028,00     | 24,61                               | ≤ 25             | ≤ 50             | ≤ 100            |

### Bloco 8: carteiras distintas (distinct), 3 instâncias, 64 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 1429          | 43,61    | 58,01    | 66,86    | 81,69       | 11430                          | 11430                | 64            | 0,00 %       | 24,0                            | 1510                      |
| 2         | 8,0        | 1493          | 41,99    | 54,67    | 63,96    | 78,30       | 11945                          | 11945                | 64            | 0,00 %       | 25,0                            | 1566                      |
| 3         | 8,0        | 1466          | 42,62    | 55,61    | 70,58    | 118,39      | 11727                          | 11727                | 64            | 0,00 %       | 25,6                            | 1549                      |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 1307, último 1467, mínimo 1307, máximo 1496.
- Repetição 2 (8 segundos): primeiro segundo 1472, último 1531, mínimo 1463, máximo 1543.
- Repetição 3 (8 segundos): primeiro segundo 1459, último 1482, mínimo 1362, máximo 1508.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 11430                                             | nenhum           |
| 2         | 200 × 11945                                             | nenhum           |
| 3         | 200 × 11727                                             | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------- | --------------- | --------------- | --------------- |
| 1         | 2058,4 / 64,3 | 121,4 / 3,8     | 131,3 / 4,1     | 121,6 / 3,8     |
| 2         | 2051,3 / 64,1 | 111,5 / 3,5     | 109,5 / 3,4     | 111,7 / 3,5     |
| 3         | 2095,2 / 65,5 | 107,1 / 3,3     | 107,5 / 3,4     | 107,1 / 3,3     |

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
| 1         | 11374            | 3,21       | 5,57 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 5              | ≤ 10             | ≤ 10             |
| 2         | 11943            | 3,01       | 5,38 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 5              | ≤ 10             | ≤ 10             |
| 3         | 11727            | 2,93       | 4,51 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 5              | ≤ 5              | ≤ 10             |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 22856             | 15335,00 | 37021,00 | 39956,00 | 40683,00    | 40869             | — (primeira do grupo)               | inclui o limite do emulador |
| 2         | 23898             | 18198,00 | 45346,00 | 48805,00 | 49635,00    | 49847             | 64,6                                | inclui o limite do emulador |
| 3         | 23448             | 17780,00 | 43788,00 | 47049,00 | 47886,00    | 48096             | 71,9                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 3832 para 20718 na repetição 1; pendentes de 4356 para 22462 na repetição 2; pendentes de 4502 para 22226 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 20718                                     | 7,2                                                             |
| 2         | 22462                                     | 7,5                                                             |
| 3         | 22226                                     | 7,6                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 26680                 | 22856                | não comparável                     | não comparável   | não comparável   |
| 2         | 28332                 | 23898                | não comparável                     | não comparável   | não comparável   |
| 3         | 28026                 | 23448                | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 3832 pendentes, mais antigo 1,6 s; 1 s → 5506 pendentes, mais antigo 2,2 s; 2 s → 7458 pendentes, mais antigo 2,8 s; 3 s → 9474 pendentes, mais antigo 3,5 s; 4 s → 11572 pendentes, mais antigo 4,2 s; 5 s → 13778 pendentes, mais antigo 4,9 s; 6 s → 16048 pendentes, mais antigo 5,7 s; 7 s → 18366 pendentes, mais antigo 6,4 s; 8 s → 20718 pendentes, mais antigo 7,2 s.
- Repetição 2 (9 leituras): 0 s → 4356 pendentes, mais antigo 1,5 s; 1 s → 6452 pendentes, mais antigo 2,2 s; 2 s → 8550 pendentes, mais antigo 2,9 s; 3 s → 10736 pendentes, mais antigo 3,7 s; 4 s → 12924 pendentes, mais antigo 4,4 s; 5 s → 15148 pendentes, mais antigo 5,2 s; 6 s → 17572 pendentes, mais antigo 5,9 s; 7 s → 19952 pendentes, mais antigo 6,7 s; 8 s → 22462 pendentes, mais antigo 7,5 s.
- Repetição 3 (9 leituras): 0 s → 4502 pendentes, mais antigo 1,6 s; 1 s → 6538 pendentes, mais antigo 2,3 s; 2 s → 8546 pendentes, mais antigo 3,0 s; 3 s → 10694 pendentes, mais antigo 3,8 s; 4 s → 12936 pendentes, mais antigo 4,5 s; 5 s → 15150 pendentes, mais antigo 5,2 s; 6 s → 17458 pendentes, mais antigo 6,0 s; 7 s → 19846 pendentes, mais antigo 6,8 s; 8 s → 22226 pendentes, mais antigo 7,6 s.

### Bloco 9: carteira quente (hot), 3 instâncias, 64 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 116           | 548,77   | 603,48   | 617,13   | 626,34      | 926                            | 926                  | 64            | 0,00 %       | 2,7                             | 295                       |
| 2         | 8,0        | 116           | 548,45   | 608,30   | 632,89   | 643,16      | 924                            | 924                  | 64            | 0,00 %       | 1,4                             | 281                       |
| 3         | 8,0        | 116           | 540,70   | 612,90   | 637,52   | 643,97      | 927                            | 927                  | 64            | 0,00 %       | 3,3                             | 279                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 113, último 115, mínimo 113, máximo 118.
- Repetição 2 (8 segundos): primeiro segundo 113, último 116, mínimo 113, máximo 117.
- Repetição 3 (8 segundos): primeiro segundo 113, último 116, mínimo 113, máximo 120.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 926                                               | nenhum           |
| 2         | 200 × 924                                               | nenhum           |
| 3         | 200 × 927                                               | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host         | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------ | --------------- | --------------- | --------------- |
| 1         | 500,3 / 15,6 | 19,1 / 0,6      | 18,9 / 0,6      | 18,7 / 0,6      |
| 2         | 496,7 / 15,5 | 20,9 / 0,7      | 20,7 / 0,6      | 17,8 / 0,6      |
| 3         | 488,6 / 15,3 | 18,0 / 0,6      | 14,5 / 0,5      | 20,5 / 0,6      |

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
| 1         | 1963             | 268,54     | 100,00 %      | 99,69 %        | 2,14 %          | 0,00 %           | ≤ 250            | ≤ 500            | ≤ 1000           |
| 2         | 1961             | 268,85     | 100,00 %      | 99,49 %        | 2,60 %          | 0,00 %           | ≤ 250            | ≤ 500            | ≤ 1000           |
| 3         | 1965             | 268,26     | 100,00 %      | 99,85 %        | 3,87 %          | 0,00 %           | ≤ 250            | ≤ 500            | ≤ 1000           |

Linha de base, sem disputa por construção (bloco 8, `distinct` com 3 instâncias e 64 clientes): repetição 1: média 3,21 ms, p99 ≤ 10 ms; repetição 2: média 3,01 ms, p99 ≤ 10 ms; repetição 3: média 2,93 ms, p99 ≤ 10 ms. O que passa disso é disputa pela trava.

Neste bloco todos os clientes disputam uma carteira. Parte da espera de um pedido é pela conexão do pool, que nenhuma métrica separa: a latência do cliente soma as duas esperas, e `wallet_lock_wait_seconds` enxerga só a da trava.

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 1852              | 256,00   | 486,00   | 505,00   | 512,00      | 1021              | 72,9                                | —          |
| 2         | 1848              | 256,00   | 488,00   | 510,00   | 518,00      | 972               | 13,1                                | —          |
| 3         | 1854              | 257,00   | 487,00   | 507,00   | 515,00      | 1033              | 13,5                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 102                                       | 0,4                                                             |
| 2         | 112                                       | 0,5                                                             |
| 3         | 120                                       | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 2034                  | 1852                 | não comparável                     | não comparável   | não comparável   |
| 2         | 2040                  | 1848                 | não comparável                     | não comparável   | não comparável   |
| 3         | 2032                  | 1854                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 54 pendentes, mais antigo 0,2 s; 1 s → 38 pendentes, mais antigo 0,2 s; 2 s → 16 pendentes, mais antigo 0,1 s; 3 s → 46 pendentes, mais antigo 0,2 s; 4 s → 102 pendentes, mais antigo 0,4 s; 5 s → 84 pendentes, mais antigo 0,4 s; 6 s → 64 pendentes, mais antigo 0,3 s; 7 s → 40 pendentes, mais antigo 0,2 s; 8 s → 20 pendentes, mais antigo 0,1 s.
- Repetição 2 (9 leituras): 0 s → 64 pendentes, mais antigo 0,3 s; 1 s → 42 pendentes, mais antigo 0,2 s; 2 s → 22 pendentes, mais antigo 0,1 s; 3 s → 4 pendentes, mais antigo 0,0 s; 4 s → 112 pendentes, mais antigo 0,5 s; 5 s → 92 pendentes, mais antigo 0,4 s; 6 s → 70 pendentes, mais antigo 0,3 s; 7 s → 44 pendentes, mais antigo 0,2 s; 8 s → 22 pendentes, mais antigo 0,1 s.
- Repetição 3 (9 leituras): 0 s → 50 pendentes, mais antigo 0,2 s; 1 s → 30 pendentes, mais antigo 0,1 s; 2 s → 12 pendentes, mais antigo 0,1 s; 3 s → 120 pendentes, mais antigo 0,5 s; 4 s → 102 pendentes, mais antigo 0,4 s; 5 s → 80 pendentes, mais antigo 0,3 s; 6 s → 58 pendentes, mais antigo 0,2 s; 7 s → 38 pendentes, mais antigo 0,2 s; 8 s → 12 pendentes, mais antigo 0,1 s.

### Bloco 10: carteiras frias ao lado de uma quente (hot-cold), 3 instâncias, 4 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 326           | 11,80    | 14,86    | 20,20    | 31,20       | 2605                           | 2605                 | 4             | 0,00 %       | 5,5                             | 423                       |
| 2         | 8,0        | 325           | 11,90    | 14,88    | 18,08    | 36,13       | 2598                           | 2598                 | 4             | 0,00 %       | 6,8                             | 393                       |
| 3         | 8,0        | 326           | 11,88    | 14,76    | 19,07    | 31,75       | 2611                           | 2611                 | 4             | 0,00 %       | 6,0                             | 385                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 328, último 308, mínimo 308, máximo 340.
- Repetição 2 (8 segundos): primeiro segundo 333, último 331, mínimo 289, máximo 337.
- Repetição 3 (8 segundos): primeiro segundo 331, último 327, mínimo 309, máximo 343.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 2605                                              | nenhum           |
| 2         | 200 × 2598                                              | nenhum           |
| 3         | 200 × 2611                                              | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host         | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------ | --------------- | --------------- | --------------- |
| 1         | 767,3 / 24,0 | 50,0 / 1,6      | 32,9 / 1,0      | 27,8 / 0,9      |
| 2         | 893,4 / 27,9 | 50,7 / 1,6      | 32,8 / 1,0      | 33,0 / 1,0      |
| 3         | 791,8 / 24,7 | 47,5 / 1,5      | 32,2 / 1,0      | 28,1 / 0,9      |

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
| 1         | 2604             | 0,91       | 0,08 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 2,5            |
| 2         | 2596             | 0,91       | 0,00 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 2,5            |
| 3         | 2609             | 0,91       | 0,00 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 1              | ≤ 2,5            | ≤ 2,5            |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 5212              | 280,00   | 492,00   | 514,00   | 530,00      | 438               | 12,6                                | inclui o limite do emulador |
| 2         | 5190              | 288,00   | 493,00   | 513,00   | 526,00      | 309               | 23,0                                | inclui o limite do emulador |
| 3         | 5222              | 281,00   | 492,00   | 512,00   | 521,00      | 245               | 21,4                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 44 para 344 na repetição 2. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 292                                       | 0,4                                                             |
| 2         | 344                                       | 0,5                                                             |
| 3         | 356                                       | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 5338                  | 5212                 | não comparável                     | não comparável   | não comparável   |
| 2         | 5246                  | 5190                 | não comparável                     | não comparável   | não comparável   |
| 3         | 5294                  | 5222                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 180 pendentes, mais antigo 0,3 s; 1 s → 190 pendentes, mais antigo 0,3 s; 2 s → 86 pendentes, mais antigo 0,1 s; 3 s → 166 pendentes, mais antigo 0,3 s; 4 s → 292 pendentes, mais antigo 0,4 s; 5 s → 48 pendentes, mais antigo 0,1 s; 6 s → 142 pendentes, mais antigo 0,2 s; 7 s → 216 pendentes, mais antigo 0,3 s; 8 s → 108 pendentes, mais antigo 0,2 s.
- Repetição 2 (9 leituras): 0 s → 44 pendentes, mais antigo 0,1 s; 1 s → 296 pendentes, mais antigo 0,4 s; 2 s → 72 pendentes, mais antigo 0,1 s; 3 s → 282 pendentes, mais antigo 0,4 s; 4 s → 156 pendentes, mais antigo 0,2 s; 5 s → 94 pendentes, mais antigo 0,1 s; 6 s → 196 pendentes, mais antigo 0,3 s; 7 s → 264 pendentes, mais antigo 0,4 s; 8 s → 344 pendentes, mais antigo 0,5 s.
- Repetição 3 (9 leituras): 0 s → 64 pendentes, mais antigo 0,1 s; 1 s → 308 pendentes, mais antigo 0,5 s; 2 s → 90 pendentes, mais antigo 0,1 s; 3 s → 314 pendentes, mais antigo 0,5 s; 4 s → 20 pendentes, mais antigo 0,0 s; 5 s → 176 pendentes, mais antigo 0,3 s; 6 s → 356 pendentes, mais antigo 0,5 s; 7 s → 204 pendentes, mais antigo 0,3 s; 8 s → 170 pendentes, mais antigo 0,3 s.

### Bloco 11: carteiras frias ao lado de uma quente (hot-cold), 3 instâncias, 64 clientes

#### Repetições (clientes das carteiras frias)

| Repetição | Janela (s) | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 313           | 12,42    | 15,54    | 19,74    | 31,91       | 2503                           | 2503                 | 4             | 0,00 %       | 8,0                             | 624                       |
| 2         | 8,0        | 304           | 12,74    | 16,16    | 20,20    | 34,20       | 2432                           | 2432                 | 4             | 0,00 %       | 9,0                             | 627                       |
| 3         | 8,0        | 308           | 12,67    | 15,65    | 18,71    | 31,14       | 2464                           | 2464                 | 4             | 0,00 %       | 8,2                             | 637                       |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 317, último 316, mínimo 306, máximo 319.
- Repetição 2 (8 segundos): primeiro segundo 311, último 307, mínimo 275, máximo 316.
- Repetição 3 (8 segundos): primeiro segundo 308, último 303, mínimo 303, máximo 316.

#### Erros por status e código (clientes das carteiras frias)

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código |
| --------- | ------------------------------------------------------- | ---------------- |
| 1         | 200 × 2503                                              | nenhum           |
| 2         | 200 × 2432                                              | nenhum           |
| 3         | 200 × 2464                                              | nenhum           |

#### Carteiras frias com e sem a carteira quente

Mediana das repetições e, entre parênteses, o mínimo e o máximo. A linha de base são os mesmos clientes das frias, nas mesmas instâncias, sem a carteira quente. Num laço fechado a vazão das frias é o número de clientes delas ÷ a latência: ela cai porque cada pedido demora mais.

| Clientes                                     | Bloco | Número de clientes | Vazão (req/s) | p50 (ms)               | p95 (ms)               | p99 (ms)               | Taxa de erro (%) | 503 (total) |
| -------------------------------------------- | ----- | ------------------ | ------------- | ---------------------- | ---------------------- | ---------------------- | ---------------- | ----------- |
| frias, sem a carteira quente (linha de base) | 10    | 4                  | 326 (325–326) | 11,88 (11,80–11,90)    | 14,86 (14,76–14,88)    | 19,07 (18,08–20,20)    | 0,00 (0,00–0,00) | 0           |
| frias, com a carteira quente                 | 11    | 4                  | 308 (304–313) | 12,67 (12,42–12,74)    | 15,65 (15,54–16,16)    | 19,74 (18,71–20,20)    | 0,00 (0,00–0,00) | 0           |
| carteira quente                              | 11    | 60                 | 105 (104–106) | 574,03 (567,90–577,87) | 633,34 (613,36–647,56) | 647,97 (638,44–685,93) | 0,00 (0,00–0,00) | 0           |

#### Clientes da carteira quente (60)

| Repetição | Vazão (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | Respostas por status HTTP | Erros por código |
| --------- | ------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------- | ---------------- |
| 1         | 106           | 567,90   | 613,36   | 638,44   | 669,23      | 850                            | 850                  | 60            | 0,00 %       | 200 × 850                 | nenhum           |
| 2         | 104           | 577,87   | 647,56   | 685,93   | 698,11      | 832                            | 832                  | 60            | 0,00 %       | 200 × 832                 | nenhum           |
| 3         | 105           | 574,03   | 633,34   | 647,97   | 658,10      | 837                            | 837                  | 60            | 0,00 %       | 200 × 837                 | nenhum           |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------- | --------------- | --------------- | --------------- |
| 1         | 958,1 / 29,9  | 56,1 / 1,8      | 43,4 / 1,4      | 43,6 / 1,4      |
| 2         | 1071,0 / 33,5 | 59,2 / 1,8      | 43,9 / 1,4      | 45,9 / 1,4      |
| 3         | 950,6 / 29,7  | 59,0 / 1,8      | 42,7 / 1,3      | 45,1 / 1,4      |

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
| 1         | 4309             | 115,29     | 42,03 %       | 40,75 %        | 0,42 %          | 0,00 %           | ≤ 2,5            | ≤ 500            | ≤ 500            |
| 2         | 4199             | 118,12     | 42,20 %       | 41,13 %        | 1,91 %          | 0,00 %           | ≤ 2,5            | ≤ 500            | ≤ 1000           |
| 3         | 4237             | 116,98     | 42,03 %       | 41,02 %        | 1,51 %          | 0,00 %           | ≤ 2,5            | ≤ 500            | ≤ 1000           |

Neste bloco as falhas transitórias por motivo e a espera de trava somam as carteiras frias e a quente: as métricas são por instância, não por carteira. Uma carteira fria nunca tem dois pedidos em voo, então um 503 de uma fria não vem de espera pela trava dela: vem do pool (`POOL_EXHAUSTED`) ou do banco. A espera por uma conexão do pool não aparece em nenhuma métrica: está só na latência do cliente.

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 6706              | 264,00   | 497,00   | 516,00   | 530,00      | 1018              | 21,5                                | inclui o limite do emulador |
| 2         | 6528              | 193,00   | 488,00   | 513,00   | 529,00      | 789               | 25,6                                | inclui o limite do emulador |
| 3         | 6596              | 242,00   | 488,00   | 512,00   | 523,00      | 848               | 24,6                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 34 para 428 na repetição 1. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 428                                       | 0,5                                                             |
| 2         | 392                                       | 0,5                                                             |
| 3         | 378                                       | 0,4                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 6862                  | 6706                 | não comparável                     | não comparável   | não comparável   |
| 2         | 6706                  | 6528                 | não comparável                     | não comparável   | não comparável   |
| 3         | 6836                  | 6596                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 34 pendentes, mais antigo 0,1 s; 1 s → 310 pendentes, mais antigo 0,3 s; 2 s → 378 pendentes, mais antigo 0,4 s; 3 s → 152 pendentes, mais antigo 0,2 s; 4 s → 50 pendentes, mais antigo 0,1 s; 5 s → 80 pendentes, mais antigo 0,1 s; 6 s → 224 pendentes, mais antigo 0,3 s; 7 s → 154 pendentes, mais antigo 0,2 s; 8 s → 428 pendentes, mais antigo 0,5 s.
- Repetição 2 (9 leituras): 0 s → 90 pendentes, mais antigo 0,1 s; 1 s → 184 pendentes, mais antigo 0,2 s; 2 s → 392 pendentes, mais antigo 0,5 s; 3 s → 358 pendentes, mais antigo 0,5 s; 4 s → 368 pendentes, mais antigo 0,5 s; 5 s → 86 pendentes, mais antigo 0,1 s; 6 s → 68 pendentes, mais antigo 0,1 s; 7 s → 184 pendentes, mais antigo 0,2 s; 8 s → 136 pendentes, mais antigo 0,2 s.
- Repetição 3 (9 leituras): 0 s → 156 pendentes, mais antigo 0,2 s; 1 s → 180 pendentes, mais antigo 0,2 s; 2 s → 378 pendentes, mais antigo 0,4 s; 3 s → 318 pendentes, mais antigo 0,4 s; 4 s → 180 pendentes, mais antigo 0,2 s; 5 s → 166 pendentes, mais antigo 0,2 s; 6 s → 104 pendentes, mais antigo 0,1 s; 7 s → 316 pendentes, mais antigo 0,4 s; 8 s → 104 pendentes, mais antigo 0,1 s.

### Bloco 12: mistura com replays, conflitos e reversão (mixed), 3 instâncias, 64 clientes

#### Repetições

| Repetição | Janela (s) | Vazão (operações/s; um par disputado conta como uma operação) | Pedidos HTTP/s | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Iniciados na janela (amostras) | Concluídos na janela | Em voo no fim | Taxa de erro | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ---------- | ------------------------------------------------------------- | -------------- | -------- | -------- | -------- | ----------- | ------------------------------ | -------------------- | ------------- | ------------ | ------------------------------- | ------------------------- |
| 1         | 8,0        | 1142                                                          | 1173           | 37,72    | 188,98   | 313,22   | 508,88      | 9136                           | 9136                 | 64            | 0,00 %       | 21,7                            | 1415                      |
| 2         | 8,0        | 1322                                                          | 1358           | 33,79    | 150,83   | 241,16   | 384,31      | 10578                          | 10578                | 64            | 0,00 %       | 24,2                            | 1601                      |
| 3         | 8,0        | 1283                                                          | 1318           | 33,29    | 162,60   | 270,09   | 540,72      | 10262                          | 10262                | 64            | 0,00 %       | 29,5                            | 1544                      |

#### Vazão por segundo da janela

Pedidos (no mixed, operações) concluídos em cada segundo da janela: mostra se o aquecimento bastou e se a vazão derivou ao longo dela. A série inteira está no `report.json`.

- Repetição 1 (8 segundos): primeiro segundo 1238, último 998, mínimo 998, máximo 1238.
- Repetição 2 (8 segundos): primeiro segundo 1341, último 1294, mínimo 1258, máximo 1382.
- Repetição 3 (8 segundos): primeiro segundo 1239, último 1324, mínimo 1129, máximo 1373.

#### Erros por status e código

| Repetição | Respostas por status HTTP (pedidos iniciados na janela) | Erros por código                                                                             |
| --------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 1         | 200 × 6796; 409 × 940; 422 × 1400                       | IDEMPOTENCY_KEY_CONFLICT × 940; INSUFFICIENT_FUNDS × 1088; REFERENCE_ALREADY_REVERSED × 312  |
| 2         | 200 × 7891; 409 × 1053; 422 × 1634                      | IDEMPOTENCY_KEY_CONFLICT × 1053; INSUFFICIENT_FUNDS × 1257; REFERENCE_ALREADY_REVERSED × 377 |
| 3         | 200 × 7634; 409 × 1027; 422 × 1601                      | IDEMPOTENCY_KEY_CONFLICT × 1027; INSUFFICIENT_FUNDS × 1247; REFERENCE_ALREADY_REVERSED × 354 |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------- | --------------- | --------------- | --------------- |
| 1         | 1537,2 / 48,0 | 85,6 / 2,7      | 82,4 / 2,6      | 88,7 / 2,8      |
| 2         | 1697,5 / 53,0 | 100,0 / 3,1     | 94,8 / 3,0      | 98,2 / 3,1      |
| 3         | 1860,1 / 58,1 | 97,0 / 3,0      | 94,4 / 3,0      | 96,2 / 3,0      |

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
| 1         | 7044             | 46,66      | 82,65 %       | 29,39 %        | 0,00 %          | 0,00 %           | ≤ 50             | ≤ 250            | ≤ 500            |
| 2         | 8145             | 38,52      | 80,22 %       | 25,61 %        | 0,00 %          | 0,00 %           | ≤ 25             | ≤ 250            | ≤ 250            |
| 3         | 7892             | 40,25      | 79,23 %       | 25,89 %        | 0,00 %          | 0,00 %           | ≤ 25             | ≤ 250            | ≤ 250            |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai do fim da janela (passando pelo último pedido em voo, que termina depois dela) até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação                  |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | --------------------------- |
| 1         | 12109             | 3411,00  | 7136,00  | 7525,00  | 7629,00     | 7692              | 23,5                                | inclui o limite do emulador |
| 2         | 14076             | 4597,00  | 9691,00  | 10332,00 | 10489,00    | 10637             | 40,8                                | inclui o limite do emulador |
| 3         | 13600             | 4257,00  | 9007,00  | 9603,00  | 9760,00     | 9900              | 41,5                                | inclui o limite do emulador |

**Atenção:** o publisher não acompanhou a vazão de escrita neste bloco: pendentes de 1056 para 5632 na repetição 1; pendentes de 763 para 7644 na repetição 2; pendentes de 652 para 7187 na repetição 3. Nesse regime o lag da outbox depende da duração da janela, não só do sistema: uma janela mais longa dá um lag maior.

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 5632                                      | 3,9                                                             |
| 2         | 7644                                      | 4,4                                                             |
| 3         | 7187                                      | 4,1                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 13237                 | 12109                | não comparável                     | não comparável   | não comparável   |
| 2         | 14921                 | 14076                | não comparável                     | não comparável   | não comparável   |
| 3         | 14332                 | 13600                | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo de janela):

- Repetição 1 (9 leituras): 0 s → 1056 pendentes, mais antigo 0,7 s; 1 s → 1358 pendentes, mais antigo 0,9 s; 2 s → 1689 pendentes, mais antigo 1,1 s; 3 s → 2259 pendentes, mais antigo 1,4 s; 4 s → 2890 pendentes, mais antigo 1,9 s; 5 s → 3530 pendentes, mais antigo 2,3 s; 6 s → 4267 pendentes, mais antigo 2,7 s; 7 s → 4954 pendentes, mais antigo 3,3 s; 8 s → 5632 pendentes, mais antigo 3,9 s.
- Repetição 2 (9 leituras): 0 s → 763 pendentes, mais antigo 0,5 s; 1 s → 1301 pendentes, mais antigo 0,8 s; 2 s → 1913 pendentes, mais antigo 1,1 s; 3 s → 2708 pendentes, mais antigo 1,6 s; 4 s → 3571 pendentes, mais antigo 2,1 s; 5 s → 4419 pendentes, mais antigo 2,6 s; 6 s → 5435 pendentes, mais antigo 3,2 s; 7 s → 6525 pendentes, mais antigo 3,7 s; 8 s → 7644 pendentes, mais antigo 4,4 s.
- Repetição 3 (9 leituras): 0 s → 652 pendentes, mais antigo 0,4 s; 1 s → 1159 pendentes, mais antigo 0,7 s; 2 s → 1770 pendentes, mais antigo 1,2 s; 3 s → 2452 pendentes, mais antigo 1,5 s; 4 s → 3200 pendentes, mais antigo 1,9 s; 5 s → 4104 pendentes, mais antigo 2,4 s; 6 s → 5048 pendentes, mais antigo 2,9 s; 7 s → 6071 pendentes, mais antigo 3,5 s; 8 s → 7187 pendentes, mais antigo 4,1 s.

### Bloco 13: entrada pela fila (queue), 3 instâncias

#### Repetições

| Repetição | Duração (s) | Vazão (msg/s) | Fração não aplicada | CPU do gerador (% de um núcleo) | Transações SQL/s (aprox.) |
| --------- | ----------- | ------------- | ------------------- | ------------------------------- | ------------------------- |
| 1         | 3,7         | 545           | 0,00 %              | 7,1                             | 565                       |
| 2         | 4,1         | 486           | 0,00 %              | 5,2                             | 562                       |
| 3         | 5,1         | 395           | 0,00 %              | 6,1                             | 481                       |

#### CPU durante a medição

Em % de um núcleo / % da máquina, entre a leitura do início e a do fim do intervalo medido.

| Repetição | Host          | load-instance-2 | load-instance-3 | load-instance-4 |
| --------- | ------------- | --------------- | --------------- | --------------- |
| 1         | 1212,3 / 37,9 | 59,7 / 1,9      | 70,7 / 2,2      | 64,8 / 2,0      |
| 2         | 1065,4 / 33,3 | 59,5 / 1,9      | 54,6 / 1,7      | 59,9 / 1,9      |
| 3         | 1236,9 / 38,7 | 49,6 / 1,6      | 46,7 / 1,5      | 47,3 / 1,5      |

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
| 1         | 2000             | 1,81       | 1,70 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 10             |
| 2         | 2000             | 1,75       | 1,95 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 10             |
| 3         | 2000             | 1,82       | 0,65 %        | 0,00 %         | 0,00 %          | 0,00 %           | ≤ 2,5            | ≤ 5              | ≤ 5              |

#### Outbox

Lag exato pelo banco (`published_at − occurred_at` dos eventos da janela, lido depois de o sistema ficar quieto). O esvaziamento vai da última mensagem aplicada até não restar evento sem publicar:

| Repetição | Eventos na janela | p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Esvaziamento (ms) | Fila de eventos recriada antes (ms) | Observação |
| --------- | ----------------- | -------- | -------- | -------- | ----------- | ----------------- | ----------------------------------- | ---------- |
| 1         | 4000              | 177,00   | 296,00   | 463,00   | 504,00      | 334               | 45,9                                | —          |
| 2         | 4000              | 388,00   | 516,00   | 522,00   | 534,00      | 345               | 15,7                                | —          |
| 3         | 4000              | 336,00   | 518,00   | 529,00   | 537,00      | 341               | 16,0                                | —          |

Gauges lidos a cada 1 s (o máximo é o das leituras):

| Repetição | Pendentes, máximo das leituras a cada 1 s | Evento pendente mais antigo, máximo das leituras a cada 1 s (s) |
| --------- | ----------------------------------------- | --------------------------------------------------------------- |
| 1         | 278                                       | 0,2                                                             |
| 2         | 638                                       | 0,5                                                             |
| 3         | 694                                       | 0,5                                                             |

Histograma `outbox_publish_lag_seconds`, da abertura da janela até a quietude depois dela (aproximado, pelas faixas). Ele conta outros eventos além dos do lag exato (os do aquecimento publicados depois da abertura e os dos pedidos que terminaram depois da janela); quando as contagens diferem, os quantis dele não limitam o lag exato e não são mostrados:

| Repetição | Eventos no histograma | Eventos do lag exato | Lag de publicação p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | --------------------- | -------------------- | ---------------------------------- | ---------------- | ---------------- |
| 1         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |
| 2         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |
| 3         | 4100                  | 4000                 | não comparável                     | não comparável   | não comparável   |

Série dos gauges (uma leitura por segundo, do primeiro envio até a quietude):

- Repetição 1 (5 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 272 pendentes, mais antigo 0,2 s; 2 s → 238 pendentes, mais antigo 0,2 s; 3 s → 278 pendentes, mais antigo 0,2 s; 4 s → 196 pendentes, mais antigo 0,2 s.
- Repetição 2 (5 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 120 pendentes, mais antigo 0,3 s; 2 s → 638 pendentes, mais antigo 0,5 s; 3 s → 44 pendentes, mais antigo 0,0 s; 4 s → 476 pendentes, mais antigo 0,5 s.
- Repetição 3 (6 leituras): 0 s → 100 pendentes, mais antigo 0,1 s; 1 s → 70 pendentes, mais antigo 0,2 s; 2 s → 166 pendentes, mais antigo 0,1 s; 3 s → 212 pendentes, mais antigo 0,3 s; 4 s → 694 pendentes, mais antigo 0,5 s; 5 s → 204 pendentes, mais antigo 0,2 s.

#### Fila

| Repetição | Mensagens enviadas | Duplicatas enviadas | Entregas duplicadas vistas (`duplicate_deliveries_total`) | Mensagens na DLQ | Retentativas (informativo) | Envio (ms) | Do último envio à última aplicada (ms) |
| --------- | ------------------ | ------------------- | --------------------------------------------------------- | ---------------- | -------------------------- | ---------- | -------------------------------------- |
| 1         | 2000               | 200                 | 200                                                       | 0                | 0                          | 496        | 3177                                   |
| 2         | 2000               | 200                 | 200                                                       | 0                | 0                          | 1053       | 3063                                   |
| 3         | 2000               | 200                 | 200                                                       | 0                | 0                          | 1616       | 3449                                   |

As retentativas de entrega são informativas: registradas, não conferidas. O tempo até aplicar (relógio do host: instante de `processed_at` da inbox menos o envio do lote) é sobretudo tempo em fila, porque a fila é despejada de uma vez. O tratamento por mensagem vem do histograma `queue_message_handling_seconds` e é aproximado pelas faixas.

| Repetição | Mensagens com tempo | Tempo até aplicar p50 (ms) | p95 (ms) | p99 (ms) | Máximo (ms) | Tratamento por mensagem, média (ms) | p50 (ms, aprox.) | p95 (ms, aprox.) | p99 (ms, aprox.) |
| --------- | ------------------- | -------------------------- | -------- | -------- | ----------- | ----------------------------------- | ---------------- | ---------------- | ---------------- |
| 1         | 2000                | 1697,00                    | 3097,00  | 3202,00  | 3205,00     | 30,71                               | ≤ 50             | ≤ 50             | ≤ 100            |
| 2         | 2000                | 1958,00                    | 2970,00  | 3080,00  | 3111,00     | 32,24                               | ≤ 50             | ≤ 100            | ≤ 100            |
| 3         | 2000                | 2595,00                    | 3404,00  | 3515,00  | 3540,00     | 37,97                               | ≤ 50             | ≤ 100            | ≤ 100            |

## 6. Corretude

✓ a conferência passou; ✗ falhou; — não rodou nessa repetição (o bloco não chegou lá). O detalhe traz só contagens e ids de carteira, nunca valores; "not exercised" quer dizer que a conferência não teve nenhum caso para olhar, e isso é falha.

Nenhuma falha.

### Bloco 1: carteiras distintas (distinct), 1 instância, 1 cliente

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                    |
| ---------------------------------------- | ------ | ------ | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| requests in the window                   | ✓      | ✓      | ✓      | 655 started in the window (latency and outcomes), 655 finished in it (throughput), 1 in flight at its end, 799 sent                                               |
| requests answered as expected            | ✓      | ✓      | ✓      | 655 of 655 requests started in the window had the success their operation expects; at least 50% required                                                          |
| instances running                        | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                             |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                   |
| balance equals ledger                    | ✓      | ✓      | ✓      | 4 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 4 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                | ✓      | ✓      | ✓      | 4 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 803 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                         |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                        |
| outbox published                         | ✓      | ✓      | ✓      | 1606 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once            | ✓      | ✓      | ✓      | 1606 events for 803 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                       |
| at least one transaction applied         | ✓      | ✓      | ✓      | 799 transactions PROCESSED on 4 wallets                                                                                                                           |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                         |
| answers as their operation expects       | ✓      | ✓      | ✓      | 799 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database               | ✓      | ✓      | ✓      | 799 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 799 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 4 wallets, 0 differ                                                                                                                                               |
| instance metrics read                    | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                 |

### Bloco 2: carteiras distintas (distinct), 1 instância, 32 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                      |
| ---------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| requests in the window                   | ✓      | ✓      | ✓      | 5204 started in the window (latency and outcomes), 5204 finished in it (throughput), 32 in flight at its end, 6444 sent                                             |
| requests answered as expected            | ✓      | ✓      | ✓      | 5204 of 5204 requests started in the window had the success their operation expects; at least 50% required                                                          |
| instances running                        | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                               |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                     |
| balance equals ledger                    | ✓      | ✓      | ✓      | 128 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 128 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                | ✓      | ✓      | ✓      | 128 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 6572 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                  |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                  |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                           |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                          |
| outbox published                         | ✓      | ✓      | ✓      | 18190 outbox rows, 0 unpublished                                                                                                                                    |
| outbox holds every event once            | ✓      | ✓      | ✓      | 13144 events for 6572 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                         |
| at least one transaction applied         | ✓      | ✓      | ✓      | 6444 transactions PROCESSED on 128 wallets                                                                                                                          |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                           |
| answers as their operation expects       | ✓      | ✓      | ✓      | 6444 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                   |
| answers match the database               | ✓      | ✓      | ✓      | 6444 answers compared, 0 differ                                                                                                                                     |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 6444 stored, 0 not sent                                                                                                                                             |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 128 wallets, 0 differ                                                                                                                                               |
| instance metrics read                    | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                   |

### Bloco 3: carteira quente (hot), 1 instância, 32 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ---------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                   | ✓      | ✓      | ✓      | 930 started in the window (latency and outcomes), 930 finished in it (throughput), 32 in flight at its end, 1177 sent                                              |
| requests answered as expected            | ✓      | ✓      | ✓      | 930 of 930 requests started in the window had the success their operation expects; at least 50% required                                                           |
| instances running                        | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                              |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                    | ✓      | ✓      | ✓      | 1 wallets, 0 differ                                                                                                                                                |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 1 wallets, 0 broken                                                                                                                                                |
| reconciliation consistent                | ✓      | ✓      | ✓      | 1 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                        |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 1178 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                         | ✓      | ✓      | ✓      | 47292 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once            | ✓      | ✓      | ✓      | 2356 events for 1178 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied         | ✓      | ✓      | ✓      | 1177 transactions PROCESSED on 1 wallets                                                                                                                           |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers as their operation expects       | ✓      | ✓      | ✓      | 1177 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database               | ✓      | ✓      | ✓      | 1177 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 1177 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 1 wallets, 0 differ                                                                                                                                                |
| instance metrics read                    | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 4: carteiras frias ao lado de uma quente (hot-cold), 1 instância, 4 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ---------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                   | ✓      | ✓      | ✓      | 2384 started in the window (latency and outcomes), 2384 finished in it (throughput), 4 in flight at its end, 2979 sent                                             |
| requests answered as expected            | ✓      | ✓      | ✓      | 2384 of 2384 requests started in the window had the success their operation expects; at least 50% required                                                         |
| instances running                        | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                              |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                    | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 16 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                | ✓      | ✓      | ✓      | 16 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 2995 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                         | ✓      | ✓      | ✓      | 57970 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once            | ✓      | ✓      | ✓      | 5990 events for 2995 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied         | ✓      | ✓      | ✓      | 2979 transactions PROCESSED on 16 wallets                                                                                                                          |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers as their operation expects       | ✓      | ✓      | ✓      | 2979 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database               | ✓      | ✓      | ✓      | 2979 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 2979 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                               |
| instance metrics read                    | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 5: carteiras frias ao lado de uma quente (hot-cold), 1 instância, 64 clientes

| Conferência                                | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ------------------------------------------ | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                     | ✓      | ✓      | ✓      | 1926 started in the window (latency and outcomes), 1926 finished in it (throughput), 4 in flight at its end, 2446 sent                                             |
| requests answered as expected              | ✓      | ✓      | ✓      | 1926 of 1926 requests started in the window had the success their operation expects; at least 50% required                                                         |
| requests in the window (hot wallet)        | ✓      | ✓      | ✓      | 632 started in the window (latency and outcomes), 632 finished in it (throughput), 60 in flight at its end, 872 sent                                               |
| requests answered as expected (hot wallet) | ✓      | ✓      | ✓      | 632 of 632 requests started in the window had the success their operation expects; at least 50% required                                                           |
| instances running                          | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                              |
| quiet after the load                       | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                      | ✓      | ✓      | ✓      | 17 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                      | ✓      | ✓      | ✓      | 17 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                  | ✓      | ✓      | ✓      | 17 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction   | ✓      | ✓      | ✓      | 3335 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                        | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                        | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced                | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                           | ✓      | ✓      | ✓      | 76240 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once              | ✓      | ✓      | ✓      | 6670 events for 3335 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                                | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied           | ✓      | ✓      | ✓      | 3318 transactions PROCESSED on 17 wallets                                                                                                                          |
| unknown outcomes resolved                  | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers as their operation expects         | ✓      | ✓      | ✓      | 3318 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database                 | ✓      | ✓      | ✓      | 3318 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send     | ✓      | ✓      | ✓      | 3318 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums           | ✓      | ✓      | ✓      | 17 wallets, 0 differ                                                                                                                                               |
| instance metrics read                      | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 6: mistura com replays, conflitos e reversão (mixed), 1 instância, 32 clientes

| Conferência                                          | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                      |
| ---------------------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| requests in the window                               | ✓      | ✓      | ✓      | 5914 started in the window (latency and outcomes), 5914 finished in it (throughput), 32 in flight at its end, 7368 sent                                             |
| requests answered as expected                        | ✓      | ✓      | ✓      | 5914 of 5914 requests started in the window had the success their operation expects; at least 50% required                                                          |
| instances running                                    | ✓      | ✓      | ✓      | 1 instances, 0 exited                                                                                                                                               |
| quiet after the load                                 | ✓      | ✓      | ✓      |                                                                                                                                                                     |
| balance equals ledger                                | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                                |
| ledger chain unbroken                                | ✓      | ✓      | ✓      | 16 wallets, 0 broken                                                                                                                                                |
| reconciliation consistent                            | ✓      | ✓      | ✓      | 16 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                        |
| one ledger entry per applied transaction             | ✓      | ✓      | ✓      | 5394 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                  |
| no duplicated debit                                  | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                  |
| no negative balance                                  | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                           |
| double-entry books balanced                          | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                          |
| outbox published                                     | ✓      | ✓      | ✓      | 100664 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once                        | ✓      | ✓      | ✓      | 10084 events for 5394 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                                          | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                         |
| at least one transaction applied                     | ✓      | ✓      | ✓      | 4674 transactions PROCESSED on 16 wallets                                                                                                                           |
| unknown outcomes resolved                            | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                           |
| answers match the database                           | ✓      | ✓      | ✓      | 5378 answers compared, 0 differ                                                                                                                                     |
| no transaction the client did not send               | ✓      | ✓      | ✓      | 5378 stored, 0 not sent                                                                                                                                             |
| balances equal the client's sums                     | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                                |
| answers as their operation expects                   | ✓      | ✓      | ✓      | 4996 new transactions settled, 0 unlike their kind expects; 0 first answers marked as replays                                                                       |
| replays return the original                          | ✓      | ✓      | ✓      | 1453 replays compared, 0 differ, 0 without an answer                                                                                                                |
| key conflicts applied nothing                        | ✓      | ✓      | ✓      | 728 conflicts, 0 not answered 409 IDEMPOTENCY_KEY_CONFLICT, 0 without an answer; 0 keys no longer holding the original transaction                                  |
| contested refunds: one applied, one already reversed | ✓      | ✓      | ✓      | 191 refunds sent twice at once: 191 with one applied and one rejected as already reversed, 0 otherwise, 0 with a request never stored, 0 unresolved                 |
| no reference reversed twice                          | ✓      | ✓      | ✓      | 712 processed reversals, 0 references reversed more than once                                                                                                       |
| instance metrics read                                | ✓      | ✓      | ✓      | 1 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                   |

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
| outbox published                         | ✓      | ✓      | ✓      | 124494 outbox rows, 0 unpublished                                                                                                                                  |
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
| requests in the window                   | ✓      | ✓      | ✓      | 11430 started in the window (latency and outcomes), 11430 finished in it (throughput), 64 in flight at its end, 13804 sent                                           |
| requests answered as expected            | ✓      | ✓      | ✓      | 11430 of 11430 requests started in the window had the success their operation expects; at least 50% required                                                         |
| instances running                        | ✓      | ✓      | ✓      | 3 instances, 0 exited                                                                                                                                                |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                      |
| balance equals ledger                    | ✓      | ✓      | ✓      | 256 wallets, 0 differ                                                                                                                                                |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 256 wallets, 0 broken                                                                                                                                                |
| reconciliation consistent                | ✓      | ✓      | ✓      | 256 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                        |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 14060 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                  |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                   |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                            |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                           |
| outbox published                         | ✓      | ✓      | ✓      | 160814 outbox rows, 0 unpublished                                                                                                                                    |
| outbox holds every event once            | ✓      | ✓      | ✓      | 28120 events for 14060 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                          |
| at least one transaction applied         | ✓      | ✓      | ✓      | 13804 transactions PROCESSED on 256 wallets                                                                                                                          |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                            |
| answers as their operation expects       | ✓      | ✓      | ✓      | 13804 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                   |
| answers match the database               | ✓      | ✓      | ✓      | 13804 answers compared, 0 differ                                                                                                                                     |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 13804 stored, 0 not sent                                                                                                                                             |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 256 wallets, 0 differ                                                                                                                                                |
| instance metrics read                    | ✓      | ✓      | ✓      | 3 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                    |

### Bloco 9: carteira quente (hot), 3 instâncias, 64 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ---------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                   | ✓      | ✓      | ✓      | 926 started in the window (latency and outcomes), 926 finished in it (throughput), 64 in flight at its end, 1206 sent                                              |
| requests answered as expected            | ✓      | ✓      | ✓      | 926 of 926 requests started in the window had the success their operation expects; at least 50% required                                                           |
| instances running                        | ✓      | ✓      | ✓      | 3 instances, 0 exited                                                                                                                                              |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                    | ✓      | ✓      | ✓      | 1 wallets, 0 differ                                                                                                                                                |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 1 wallets, 0 broken                                                                                                                                                |
| reconciliation consistent                | ✓      | ✓      | ✓      | 1 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                        |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 1207 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                         | ✓      | ✓      | ✓      | 223326 outbox rows, 0 unpublished                                                                                                                                  |
| outbox holds every event once            | ✓      | ✓      | ✓      | 2414 events for 1207 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied         | ✓      | ✓      | ✓      | 1206 transactions PROCESSED on 1 wallets                                                                                                                           |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers as their operation expects       | ✓      | ✓      | ✓      | 1206 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database               | ✓      | ✓      | ✓      | 1206 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 1206 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 1 wallets, 0 differ                                                                                                                                                |
| instance metrics read                    | ✓      | ✓      | ✓      | 3 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 10: carteiras frias ao lado de uma quente (hot-cold), 3 instâncias, 4 clientes

| Conferência                              | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ---------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                   | ✓      | ✓      | ✓      | 2605 started in the window (latency and outcomes), 2605 finished in it (throughput), 4 in flight at its end, 3268 sent                                             |
| requests answered as expected            | ✓      | ✓      | ✓      | 2605 of 2605 requests started in the window had the success their operation expects; at least 50% required                                                         |
| instances running                        | ✓      | ✓      | ✓      | 3 instances, 0 exited                                                                                                                                              |
| quiet after the load                     | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                    | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                    | ✓      | ✓      | ✓      | 16 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                | ✓      | ✓      | ✓      | 16 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction | ✓      | ✓      | ✓      | 3284 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                      | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                      | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced              | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                         | ✓      | ✓      | ✓      | 234740 outbox rows, 0 unpublished                                                                                                                                  |
| outbox holds every event once            | ✓      | ✓      | ✓      | 6568 events for 3284 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied         | ✓      | ✓      | ✓      | 3268 transactions PROCESSED on 16 wallets                                                                                                                          |
| unknown outcomes resolved                | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers as their operation expects       | ✓      | ✓      | ✓      | 3268 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database               | ✓      | ✓      | ✓      | 3268 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send   | ✓      | ✓      | ✓      | 3268 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums         | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                               |
| instance metrics read                    | ✓      | ✓      | ✓      | 3 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 11: carteiras frias ao lado de uma quente (hot-cold), 3 instâncias, 64 clientes

| Conferência                                | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                     |
| ------------------------------------------ | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| requests in the window                     | ✓      | ✓      | ✓      | 2503 started in the window (latency and outcomes), 2503 finished in it (throughput), 4 in flight at its end, 3128 sent                                             |
| requests answered as expected              | ✓      | ✓      | ✓      | 2503 of 2503 requests started in the window had the success their operation expects; at least 50% required                                                         |
| requests in the window (hot wallet)        | ✓      | ✓      | ✓      | 850 started in the window (latency and outcomes), 850 finished in it (throughput), 60 in flight at its end, 1121 sent                                              |
| requests answered as expected (hot wallet) | ✓      | ✓      | ✓      | 850 of 850 requests started in the window had the success their operation expects; at least 50% required                                                           |
| instances running                          | ✓      | ✓      | ✓      | 3 instances, 0 exited                                                                                                                                              |
| quiet after the load                       | ✓      | ✓      | ✓      |                                                                                                                                                                    |
| balance equals ledger                      | ✓      | ✓      | ✓      | 17 wallets, 0 differ                                                                                                                                               |
| ledger chain unbroken                      | ✓      | ✓      | ✓      | 17 wallets, 0 broken                                                                                                                                               |
| reconciliation consistent                  | ✓      | ✓      | ✓      | 17 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                       |
| one ledger entry per applied transaction   | ✓      | ✓      | ✓      | 4266 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                 |
| no duplicated debit                        | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                 |
| no negative balance                        | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                          |
| double-entry books balanced                | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                         |
| outbox published                           | ✓      | ✓      | ✓      | 256454 outbox rows, 0 unpublished                                                                                                                                  |
| outbox holds every event once              | ✓      | ✓      | ✓      | 8532 events for 4266 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                                | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                        |
| at least one transaction applied           | ✓      | ✓      | ✓      | 4249 transactions PROCESSED on 17 wallets                                                                                                                          |
| unknown outcomes resolved                  | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                          |
| answers as their operation expects         | ✓      | ✓      | ✓      | 4249 BETs settled, 0 not PROCESSED (or looked up as never stored)                                                                                                  |
| answers match the database                 | ✓      | ✓      | ✓      | 4249 answers compared, 0 differ                                                                                                                                    |
| no transaction the client did not send     | ✓      | ✓      | ✓      | 4249 stored, 0 not sent                                                                                                                                            |
| balances equal the client's sums           | ✓      | ✓      | ✓      | 17 wallets, 0 differ                                                                                                                                               |
| instance metrics read                      | ✓      | ✓      | ✓      | 3 instances scraped when the interval opened and once quiet after it; 9 gauge readings, 0 missing                                                                  |

### Bloco 12: mistura com replays, conflitos e reversão (mixed), 3 instâncias, 64 clientes

| Conferência                                          | Rep. 1 | Rep. 2 | Rep. 3 | Detalhe (da primeira repetição que falhou; sem falha, da primeira com detalhe)                                                                                      |
| ---------------------------------------------------- | ------ | ------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| requests in the window                               | ✓      | ✓      | ✓      | 9136 started in the window (latency and outcomes), 9136 finished in it (throughput), 64 in flight at its end, 11465 sent                                            |
| requests answered as expected                        | ✓      | ✓      | ✓      | 9136 of 9136 requests started in the window had the success their operation expects; at least 50% required                                                          |
| instances running                                    | ✓      | ✓      | ✓      | 3 instances, 0 exited                                                                                                                                               |
| quiet after the load                                 | ✓      | ✓      | ✓      |                                                                                                                                                                     |
| balance equals ledger                                | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                                |
| ledger chain unbroken                                | ✓      | ✓      | ✓      | 16 wallets, 0 broken                                                                                                                                                |
| reconciliation consistent                            | ✓      | ✓      | ✓      | 16 wallets, 0 not consistent, 0 with another stored balance or entry count than the database                                                                        |
| one ledger entry per applied transaction             | ✓      | ✓      | ✓      | 8362 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                  |
| no duplicated debit                                  | ✓      | ✓      | ✓      | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                  |
| no negative balance                                  | ✓      | ✓      | ✓      | 0 wallets went below zero                                                                                                                                           |
| double-entry books balanced                          | ✓      | ✓      | ✓      | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                          |
| outbox published                                     | ✓      | ✓      | ✓      | 288663 outbox rows, 0 unpublished                                                                                                                                   |
| outbox holds every event once                        | ✓      | ✓      | ✓      | 15447 events for 8362 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                                          | ✓      | ✓      | ✓      | 0 deadlocks                                                                                                                                                         |
| at least one transaction applied                     | ✓      | ✓      | ✓      | 7069 transactions PROCESSED on 16 wallets                                                                                                                           |
| unknown outcomes resolved                            | ✓      | ✓      | ✓      | 0 answers without a known outcome: 0 stored, 0 never stored, 0 unresolved                                                                                           |
| answers match the database                           | ✓      | ✓      | ✓      | 8346 answers compared, 0 differ                                                                                                                                     |
| no transaction the client did not send               | ✓      | ✓      | ✓      | 8346 stored, 0 not sent                                                                                                                                             |
| balances equal the client's sums                     | ✓      | ✓      | ✓      | 16 wallets, 0 differ                                                                                                                                                |
| answers as their operation expects                   | ✓      | ✓      | ✓      | 7732 new transactions settled, 0 unlike their kind expects; 0 first answers marked as replays                                                                       |
| replays return the original                          | ✓      | ✓      | ✓      | 2271 replays compared, 0 differ, 0 without an answer                                                                                                                |
| key conflicts applied nothing                        | ✓      | ✓      | ✓      | 1155 conflicts, 0 not answered 409 IDEMPOTENCY_KEY_CONFLICT, 0 without an answer; 0 keys no longer holding the original transaction                                 |
| contested refunds: one applied, one already reversed | ✓      | ✓      | ✓      | 307 refunds sent twice at once: 307 with one applied and one rejected as already reversed, 0 otherwise, 0 with a request never stored, 0 unresolved                 |
| no reference reversed twice                          | ✓      | ✓      | ✓      | 1134 processed reversals, 0 references reversed more than once                                                                                                      |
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
| outbox published                         | ✓      | ✓      | ✓      | 327696 outbox rows, 0 unpublished                                                                                                                                  |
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
| one ledger entry per applied transaction | ✓         | 171131 transactions, 0 applied without exactly one entry, 0 not applied with entries                                                                                   |
| no duplicated debit                      | ✓         | 0 wallets with debits unlike their debiting transactions; 0 provider transactions and 0 keys stored more than once                                                     |
| no negative balance                      | ✓         | 0 wallets went below zero                                                                                                                                              |
| double-entry books balanced              | ✓         | 1 currencies, 0 entries without counterpart, 0 not closing                                                                                                             |
| outbox published                         | ✓         | 335896 outbox rows, 0 unpublished                                                                                                                                      |
| outbox holds every event once            | ✓         | 335896 events for 171131 settled transactions: 0 transactions without exactly their events, 0 with an event repeated, 0 events of no transaction, 0 of an unknown type |
| no deadlock                              | ✓         | 0 deadlocks                                                                                                                                                            |
| no reference reversed twice              | ✓         | 5831 processed reversals, 0 references reversed more than once                                                                                                         |
| nothing left pending                     | ✓         | 0 transactions PENDING or PENDING_REFERENCE                                                                                                                            |
| inbox processed                          | ✓         | 12000 inbox messages, 0 not processed                                                                                                                                  |
