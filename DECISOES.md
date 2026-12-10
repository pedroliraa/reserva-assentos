# Decisões

Formato de cada decisão: contexto, opções, escolha, custo que aceito.

## 1. Fila: RabbitMQ

**Contexto.** A API publica um evento por reserva e 2 workers consomem, com 3 réplicas da API e uma máquina de 2 vCPUs e 7 GB.

**Opções.** RabbitMQ, Kafka, Redis Streams, NATS, Azure Service Bus.

**Escolha.** RabbitMQ: ack e reentrega nativos, prefetch distribui o trabalho entre os workers, DLQ por dead-letter exchange, e é leve.

**Custo.** Sem replay do histórico de mensagens e sem ordem global. Cada reserva é independente, então não preciso de ordem.

## 2. Atomicidade no MongoDB: assentos em um documento por evento

**Contexto.** Um assento nunca pode ser vendido duas vezes, a reserva de vários assentos é tudo-ou-nada, e a API roda com 3 réplicas, então nenhuma garantia pode depender de estado em memória.

**Opções.** (A) transação multi-documento, (B) update condicional por assento com compensação, (C) mapa de assentos em um único documento por evento.

**Escolha.** C, com o mapa de assentos em um documento separado do documento do evento. Um único `updateOne` condicional (todos os assentos pedidos estão AVAILABLE) altera tudo de uma vez, então o tudo-ou-nada vem do próprio banco, sem transação, sem replica set e sem compensação. Separar do evento evita que reservas mexam na `version` usada pelo `If-Match`.

**Custo que aceito.** Todas as reservas do mesmo evento disputam um único documento. Com no máximo 2.600 assentos (26 x 100) o tamanho fica muito abaixo do limite de 16 MB, e a contenção é aceitável para a escala do teste. Plano B: opção A, que exige o Mongo em replica set.

## 3. Observabilidade: `grafana/otel-lgtm` tudo-em-um

**Escolha.** Um serviço `lgtm` no compose, com a imagem `grafana/otel-lgtm`: Grafana, Prometheus (métricas), Tempo (traces), Loki (logs) e OpenTelemetry Collector no mesmo contêiner. A API e o worker enviam OTLP/HTTP para `http://lgtm:4318` (variável `OTEL_EXPORTER_OTLP_ENDPOINT`, já no compose; a instrumentação é a Fase 4). O Grafana sai em `:3000`, com acesso anônimo como Admin, então não há login.

**Provisionamento por arquivo.** As fontes de dados Prometheus, Tempo e Loki já vêm provisionadas pela imagem, com os links trace↔log e exemplars. Nós só montamos `observabilidade/dashboards.yaml` (provedor) e `observabilidade/dashboards/*.json` (dashboard versionado). O enunciado exige isso sem cliques.

**Por que não componentes separados.** Prometheus + Loki + Tempo + collector + Grafana seriam 5 contêineres, 5 configs e ~1 GB a mais de overhead num orçamento de 2 vCPUs e 7 GB. O tudo-em-um mede ~1 GB em repouso e ~1,5 GB sob carga, num contêiner só, e o enunciado aceita explicitamente.

**Custo que aceito.** A imagem não é de produção (um processo só, sem alta disponibilidade, retenção local em volume `lgtm-data`). Em produção eu separaria os componentes e usaria armazenamento de objetos. A tag é `latest` por simplicidade; fixar a versão seria mais reprodutível.

## 8. Orçamento de recursos: 2 vCPUs e 7 GB

Cada serviço tem `limits` (teto) e `reservations` (garantido) em `deploy.resources`, que o Compose v2 aplica fora do Swarm. Soma dos limites de memória: ~4,4 GB (folga de ~2,6 GB para o SO e o Docker). Soma das reservas de CPU: 1,8 vCPU. Os limites de CPU somam mais que 2 de propósito: são tetos, e nem todos os serviços picam juntos.

| Serviço | CPU limit / reserva | Memória limit / reserva | Medido (docker stats) |
|---|---|---|---|
| mongo (cache WiredTiger 0,5 GB) | 1,0 / 0,3 | 1 GB / 512 MB | ~380 MB sob carga |
| rabbitmq | 0,5 / 0,2 | 512 MB / 256 MB | ~205 MB |
| api (x3) | 0,4 / 0,2 | 256 MB / 128 MB (heap 192 MB) | ~65 MB cada |
| worker (x2) | 0,2 / 0,1 | 192 MB / 96 MB (heap 160 MB) | ~47 MB cada |
| nginx | 0,2 / 0,1 | 64 MB / 32 MB | ~7 MB |
| lgtm | 1,0 / 0,4 | 1,5 GB / 768 MB | ~980 MB |

O Mongo precisa de `--wiredTigerCacheSizeGB`: sem ele o WiredTiger dimensiona o cache pela RAM do host, ignorando o limite do contêiner. Os valores foram medidos com os cenários do k6 e o `chaos.sh` rodando; os de pico de CPU ficaram bem abaixo dos tetos. Se o Mongo virar gargalo em carga maior, é o primeiro candidato a ganhar CPU, tirando de `lgtm`.

## 9. Telemetria: OpenTelemetry por pacotes soltos, amostragem de 25% e propagação manual na fila

**Escolha.** API e worker enviam traces, métricas e logs por OTLP/HTTP para o `lgtm` (decisão 3). A configuração fica em `src/telemetry/start-telemetry.ts` e roda como **primeiro import** do `main.ts` (`src/api/otel.ts`, `src/worker/otel.ts`), porque as instrumentações trocam as funções de `http`, `express` e `mongodb` no momento do `require`. Sem `OTEL_EXPORTER_OTLP_ENDPOINT` nada liga (testes e `start:dev` sem Grafana).

**Por que pacotes soltos e não `@opentelemetry/sdk-node` + auto-instrumentations.** O pacote de auto-instrumentação carrega dezenas de instrumentações (DNS, fs, net, ...); cada uma consome memória e CPU num orçamento de 256 MB e 0,4 vCPU por réplica da API. Instalei só `http`, `express` e `mongodb`, que são o que o enunciado pede ver no trace. Express só emite o span do handler (sem um span por middleware).

**Amostragem.** `ParentBased(TraceIdRatio(0,25))`, ajustável por `OTEL_TRACES_SAMPLE_RATIO`. A API decide e o worker segue a decisão que viaja no `traceparent`, então um trace nunca fica pela metade. Métricas e logs não são amostrados (são agregados / baratos). Rotas `/health/*` ficam fora de traces, métricas e logs, porque o nginx e o Docker as chamam a cada poucos segundos. Em demonstração, `OTEL_TRACES_SAMPLE_RATIO=1 docker compose up -d` mostra todos.

**Propagação API -> RabbitMQ -> worker.** A instrumentação oficial do amqplib não cobre a versão 2 do pacote, então a propagação é manual e pequena (`src/telemetry/amqp-tracing.ts`): o publisher abre um span PRODUCER e injeta o `traceparent` nos headers da mensagem; o consumidor extrai e abre um span CONSUMER filho. Mensagens republicadas pela varredura não têm contexto e abrem um trace novo (a requisição original já terminou). Coberto por teste unitário.

**Métrica HTTP própria.** O `instrumentation-http` não rotula a rota do Express (viraria `GET` sem caminho, ou o caminho cru com cardinalidade infinita). Um middleware (`http-metrics.ts`) mede a latência com `req.route.path` (`/events/:id`; rota inexistente vira `UNMATCHED`) e as métricas do instrumentation-http são descartadas por uma view. Nada fica em memória do processo além dos acumuladores do SDK, que o Prometheus soma entre réplicas.

**Métricas de negócio.** `reservations.created` (só reserva nova, não reenvio), `reservations.decided{status}` (só quem ganha a transição condicional conta, então reentrega não conta em dobro), `reservations.expired`, `reservations.decision.duration` (criação -> decisão), `app.errors{code}` (conflitos por código do contrato) e `reservations.queue.depth{queue}`. A profundidade da fila vem da API de gestão do RabbitMQ (`:15672`), não de um `checkQueue` AMQP: este fecharia o canal do consumidor se a fila não existisse.

**Logs.** `JsonLogger` (Nest `LoggerService`) escreve uma linha JSON por evento no stdout e envia o mesmo texto ao Loki por OTLP, com `trace_id` e `span_id` quando há span ativo. Uma linha por requisição HTTP (método, rota, status, ms) também sai por ele.

**Custo que aceito.** Não medi o overhead em 2 vCPUs sob carga pesada (ver PR); os limites de memória e `--max-old-space-size` não foram alterados. Se faltar memória, o primeiro ajuste é baixar `OTEL_TRACES_SAMPLE_RATIO`. As métricas exportam a cada 10 s e os spans em lotes a cada 5 s, então o Grafana tem de 10 a 15 s de atraso.

## 4. Testes: Jest em ESM, build em CJS

**Contexto.** O Nest 12 publica pacotes ESM-only. O Jest não carrega ESM por padrão e o ts-jest emitia CommonJS, então `npm test` falhava com "Must use import to load ES Module".

**Opções.** Jest em modo ESM com build em CJS; migrar o projeto inteiro para ESM; trocar para Vitest.

**Escolha.** Jest em modo ESM (`useESM` e `extensionsToTreatAsEsm`) apenas nos testes, mantendo o build em CJS. É a menor mudança e mantém a documentação mais comum do Nest.

**Custo que aceito.** Testes e build rodam em modos de módulo diferentes, então uma divergência entre os dois é a primeira suspeita se algo passar no teste e quebrar no app. Em ESM o objeto global `jest` não existe: mocks usam `import { jest } from '@jest/globals'`.

## 5. Idempotência: chave com índice único e lease de 30 s

**Contexto.** Mesma `Idempotency-Key` com o mesmo corpo devolve a mesma reserva; com corpo diferente, `422`; ainda em processamento, `409`. Reenvios simultâneos podem chegar em réplicas diferentes, então a escolha de quem processa não pode depender de memória do processo.

**Opções.** (A) Gravar a chave junto com a reserva e checar antes ("ler, decidir, gravar"), o que deixa duas requisições simultâneas passarem. (B) Coleção própria de chaves com índice único, e o segundo reenvio espera o primeiro terminar (polling). (C) A mesma coleção com índice único, e o segundo reenvio recebe `409 IDEMPOTENCY_KEY_IN_PROGRESS` na hora.

**Escolha.** C.
- Coleção `idempotency_keys` com índice **único** em `(eventId, key)`: a chave vale por evento, e o insert da chave `IN_PROGRESS` é o que escolhe a dona. Quem perde lê o registro só para escolher a resposta: `422` se o hash dos `seatIds` ordenados difere, `201` com a mesma reserva se está `DONE`, `409` se está em processamento.
- `409` imediato em vez de esperar: o contrato permite as duas formas, e esperar prenderia conexões e exigiria polling no banco sob carga.
- Lease de 30 s (`lockedUntil`): uma tentativa que cai deixa a chave `IN_PROGRESS`; depois do prazo, um reenvio assume com um único `updateOne` condicional (mesma dona e prazo vencido). Cada tentativa tem um `owner`, e toda escrita na chave é condicional a ele, então uma tentativa que perdeu a chave não altera nada.
- O `reservationId` é gerado no passo 1 e gravado na chave. Quem assume resolve a reserva anterior com um upsert `$setOnInsert`: se ela existe, devolve a mesma; se não, grava um tombstone.
- Tombstone `aborted: true`: reserva `CANCELLED` gravada só para garantir que um insert atrasado nunca apareça. O campo é interno, fora do contrato, e separa "reserva que nunca aconteceu" de "reserva cancelada pelo worker". `GET /reservations/:id` responde `404` para ele.
- A chave é apagada só em falha certa (`404`, `409 SEAT_UNAVAILABLE`, insert recusado com tombstone gravado). Em falha incerta ela fica até vencer, para o reenvio resolver a reserva anterior.
- O app só sobe depois de o índice único existir, e `/health/ready` responde `503` enquanto faltar índice: sem o índice, a idempotência ficaria desligada sem aviso.

**Custo que aceito.** Uma escrita a mais por reserva e uma coleção que cresce sem limpeza. O cliente precisa tratar `409 IN_PROGRESS` reenviando depois. Os casos de borda estão em "Limitações conhecidas".

## 6. Worker e varredura: ack depois de gravar, republicação limitada e expiração

**Contexto.** Regra 5: a reserva nasce `PENDING` e nada fica `PENDING` para sempre. A mensagem pode se perder (publicação falha, réplica cai entre gravar e publicar), chegar duas vezes ou falhar sempre. Rodam 2 workers, sem estado em memória e sem coordenação entre eles.

**Opções.** (A) Ack ao receber e processar depois: rápido, mas uma queda perde a mensagem. (B) Ack depois de gravar, com reentrega como mecanismo de recuperação e uma varredura periódica para o que nunca chegou à fila. (C) Outbox transacional na API (reserva e mensagem gravadas juntas no Mongo, um relay publica).

**Escolha.** B.
- O worker grava o status com `updateOne({ _id, status: 'PENDING' })`: só uma decisão vence, mesmo com duas entregas simultâneas. Depois acerta os assentos pelo status *atual* (CONFIRMED vende, CANCELLED libera), sempre condicional a "HELD por esta reserva". Isso vale mesmo quando a reserva já estava decidida: uma entrega que gravou o status e caiu antes dos assentos é completada pela próxima.
- Ack só depois de gravar. Erro inesperado: republica com o header `x-attempt` + 1 e então dá ack na original; na 5ª tentativa, `nack` sem requeue e a mensagem vai para `reservations.dlq`. O contador viaja na mensagem porque a fila clássica não conta reentregas.
- Varredura em todas as réplicas do worker (padrão: a cada 10 s, idade mínima de 30 s), em três passos:
  - republica reservas `PENDING` antigas, reivindicando cada uma com `findOneAndUpdate` em `republishedAt`;
  - depois de 5 republicações confirmadas pelo broker, expira a reserva (`CANCELLED` condicional em `PENDING`, depois `release`);
  - resolve assentos HELD órfãos: reserva inexistente ganha tombstone por upsert `$setOnInsert` e é liberada; tombstone ou CANCELLED liberam; CONFIRMED vende. A idade do assento vem do horário embutido no ObjectId do `reservationId`, gerado antes do hold.
- `republishCount` só sobe quando o broker confirma: um RabbitMQ fora do ar não gasta as tentativas.

**Custo que aceito.** Mensagens duplicadas (o worker as trata como no-op), uma leitura periódica das reservas `PENDING` e dos assentos HELD em cada réplica, e reservas que expiram como `CANCELLED` se não forem decididas em cerca de 3 minutos. Sem outbox (C), a mensagem perdida só é reposta pela varredura, depois de pelo menos 30 s.

## 7. Dois pontos de entrada em um projeto Nest: src/api e src/worker

**Contexto.** A API e o worker são processos separados (3 réplicas de um, 2 do outro), mas usam o mesmo domínio: modelos, `EventSeatsRepository`, tombstone e RabbitMQ.

**Opções.** (A) Monorepo do Nest CLI com `apps/api`, `apps/worker` e `libs/`. (B) Dois projetos separados, com o domínio copiado ou publicado como pacote. (C) Um projeto, um build e dois `main.ts`.

**Escolha.** C.
- `src/api/` tem a entrada HTTP (`main.ts` com `NestFactory.create`, `AppModule`, `app.setup`, health). `src/worker/` tem `main.ts` com `createApplicationContext`: sem servidor HTTP e sem porta.
- `src/events/`, `src/reservations/`, `src/messaging/` e `src/common/` ficam no meio e são importados pelos dois. O worker não importa nada de `src/api/`.
- Uma imagem Docker. No compose, `api` roda `node dist/api/main.js` e `worker` roda `node dist/worker/main.js`.

**Custo que aceito.** O worker carrega o `EventsModule` inteiro, inclusive o controller, que não é usado sem servidor HTTP. As dependências da API vão para a imagem do worker. A alternativa A separaria isso, mas traz mais configuração (`nest-cli` com projetos e caminhos) sem ganho para o teste.

## 10. Contrato: assento inexistente é 400, `npm test` roda tudo e CI sobe a stack

**Contexto.** O enunciado manda `400` para assento inexistente no evento (ex. `Z9`, ou `A4` em um evento de 3 por fileira) e `409 SEAT_UNAVAILABLE` para assento que existe e está ocupado. A primeira versão devolvia `409` nos dois casos. O `openapi.yaml` não separa os dois, então o enunciado decide. O enunciado também diz que `npm test` roda a suíte inteira.

**Escolha.** No hold que não casou, a leitura que monta o erro já tem o estado de cada assento: se algum não existe, `400 VALIDATION_ERROR`; senão `409`. Continua sendo falha certa (a chave de idempotência é apagada, nada fica reservado). `npm test` passou a rodar unitários e e2e (`test:unit` fica para o ciclo rápido). O CI ganhou um job que sobe o compose com o comando oficial e roda os três cenários do k6 e o `chaos.sh`, que é o que a avaliação faz.

**Como conferi.** `test/contract.e2e-spec.ts` testa cada rota contra o `openapi.yaml`: limites e tipos de `EventCreate`, `EventPatch` e `ReservationCreate`, campos extras, formato exato dos corpos (`Event`, `Seat`, `Reservation`), `ETag`, `If-Match`, `Idempotency-Key` com 64 e 65 caracteres, formato `{ code, message }` em todo erro.

**Custo que aceito.** `npm test` agora exige MongoDB e RabbitMQ; rodar só o rápido é `npm run test:unit`. O job de stack no CI é lento (build da imagem e `up --wait`).

## 11. Desligamento gracioso: SIGTERM no worker e na API

**Contexto.** `docker compose stop`, um deploy ou o escalonamento enviam SIGTERM. Sem tratamento, uma mensagem em processamento perde o ack (a conexão cai) e a API derruba requisições em andamento.

**Escolha.**
- **Worker**: `ReservationsConsumer.onModuleDestroy` cancela o consumidor (para de receber mensagens novas), espera as mensagens em processamento terminarem e darem ack (prazo de 20 s) e só então a conexão AMQP fecha. `AmqpConnection` passou a fechar em `onApplicationShutdown`, que o Nest executa depois de todos os `onModuleDestroy`; fechar no mesmo hook seria uma corrida.
- **API**: `enableShutdownHooks()`; o Nest para de aceitar conexões, espera as requisições em andamento e só então fecha Mongo e RabbitMQ.
- **Compose**: `stop_grace_period` de 30 s no worker (maior que o prazo de 20 s) e 15 s na API, senão o Docker manda SIGKILL antes de o hook terminar.
- Se o prazo estourar, o que faltou volta à fila e as escritas condicionais do processador completam o trabalho (o ack depois de gravar continua valendo).

**Como conferi.** Com pagamento lento (1,5 a 3 s) e carga do k6, `docker stop` no worker: log "esperando 5 mensagem(ns) em processamento", saída com código 0 em 3 s, nenhuma reserva presa em `PENDING` e nenhum 5xx. `npm test` segue verde.

**Custo que aceito.** Derrubar uma réplica da API sob carga ainda pode devolver alguns `502` do nginx: ele reaproveita conexões ociosas (keepalive) com a réplica que está fechando e não reenvia POST. O cliente reenvia com a mesma `Idempotency-Key`, que é o papel da idempotência. Fechar isso exigiria tirar a réplica do balanceador antes (readiness mais espera), o que o nginx de código aberto não faz sozinho.

## Limitações conhecidas

Pontos que aceito na versão atual, primeiro os da idempotência de `POST /events/:eventId/reservations`, depois os do worker. Nenhum deles quebra as regras de negócio: são casos em que a resposta demora ou difere do ideal, não em que um assento é vendido duas vezes ou uma chave cria duas reservas.

**Falha incerta trava a chave por até 30 s.** Quando não dá para saber se a reserva foi gravada (o insert e o upsert de proteção falharam, ou houve timeout no `hold` ou no `markDone`), a chave não é apagada: fica `IN_PROGRESS` até o `lockedUntil` vencer. Nesse intervalo o cliente recebe `500` e, nos reenvios, `409 IDEMPOTENCY_KEY_IN_PROGRESS`; depois disso o reenvio assume a chave, resolve a reserva anterior e responde. O contrato permite o `409`. Apagar a chave nesse caso seria pior: se a reserva tivesse sido gravada, o reenvio receberia `409 SEAT_UNAVAILABLE` nos próprios assentos.

**Requisição com mais de 30 s perde a chave.** Se uma requisição demorar além do `lockedUntil`, um reenvio assume a chave. O resultado continua consistente: toda escrita na chave é condicional ao `owner` da tentativa, e as duas resolvem o mesmo `reservationId` pelo upsert com `$setOnInsert`. Mas a tentativa lenta pode responder `500` enquanto a nova responde `201`. Na prática uma reserva leva milissegundos; 30 s só vencem com a réplica travada ou morta.

**`lockedUntil` usa o relógio da réplica.** A chave é gravada e comparada com o relógio do processo da API. Com réplicas em máquinas com relógios diferentes, uma chave poderia ser considerada vencida antes da hora e assumida enquanto a dona ainda trabalha (caindo no caso anterior). No compose todas as réplicas rodam na mesma máquina. Alternativa se precisar: comparar com `$$NOW`, o relógio do Mongo, em `$expr`.

**As chaves nunca expiram.** A coleção `idempotency_keys` cresce uma linha por reserva tentada, sem limpeza. Para o volume do teste não importa. Alternativa: índice TTL apagando chaves `DONE` depois de um prazo (ex. 24 h), aceitando que um reenvio depois disso crie uma reserva nova.

### Worker e varredura

**Fila atrasada também é republicada.** Se uma mensagem espera mais que a idade mínima na fila, a varredura republica a reserva mesmo sem erro. A duplicata não muda nada, mas conta para o limite de 5: com mais de cerca de 3 minutos de atraso, a reserva expira como `CANCELLED`.

**Tentativas sem espera entre elas.** O worker republica a mensagem com erro no fim da fila, sem atraso. Com o Mongo fora do ar, as 5 tentativas se esgotam em segundos e a mensagem vai para a DLQ; a varredura repõe a reserva depois. Alternativa: fila de espera com TTL e dead-letter de volta para a principal.

**Leitura dos órfãos cresce com os eventos.** Cada rodada lê todos os eventos com assentos HELD, em todas as réplicas. Na escala do teste é barato; com milhares de eventos, pediria um índice em `counters.held` ou um marcador de horário por assento.

**Relógio da réplica.** A idade mínima, a expiração e a idade dos órfãos (pelo ObjectId) usam o relógio do processo, como o `lockedUntil` da idempotência.
