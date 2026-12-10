# Reserva de Assentos

API de reserva de assentos com **NestJS**, **MongoDB** e **RabbitMQ**, um **worker** de pagamento simulado e observabilidade no **Grafana**. Desafio Backend (Simple Organic). O enunciado está em [`docs/ENUNCIADO.md`](docs/ENUNCIADO.md) e o contrato da API em [`openapi.yaml`](openapi.yaml).

## Como rodar

Pré-requisito: Docker com Compose v2. A partir de um clone limpo:

```bash
docker compose up -d --build --scale api=3 --scale worker=2
```

Sem passo manual: não precisa de `.env` (todos os valores têm padrão no `compose.yaml`).

| O quê | Onde |
|---|---|
| API (via nginx, balanceando as 3 réplicas) | http://localhost:8080 |
| Grafana (acesso anônimo, **sem login**; já abre como admin) | http://localhost:3000 |
| RabbitMQ (painel; usuário e senha `guest`) | http://localhost:15672 |

O dashboard **Reserva de Assentos** já vem carregado no Grafana (provisionado por arquivo, `observabilidade/dashboards/`). Para parar: `docker compose down` (use `-v` para apagar os volumes).

Teste rápido:

```bash
curl -s -X POST localhost:8080/events -H 'Content-Type: application/json' \
  -d '{"name":"Show","startsAt":"2027-03-10T20:00:00Z","rows":10,"seatsPerRow":20}'
# use o "id" devolvido:
curl -s -X POST localhost:8080/events/<id>/reservations -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: minha-chave-1' -d '{"seatIds":["A1","A2"]}'
```

### Variáveis de ambiente

Todas opcionais, definidas no `compose.yaml` com o padrão abaixo (`.env.example` lista as mesmas para rodar fora do Docker).

| Variável | Padrão | Serviço | Para quê |
|---|---|---|---|
| `PAYMENT_MIN_LATENCY_MS` / `PAYMENT_MAX_LATENCY_MS` | `200` / `1500` | worker | latência simulada do pagamento |
| `PAYMENT_DECLINE_RATE` | `0.2` | worker | probabilidade de recusa |
| `SWEEP_INTERVAL_SECONDS` / `SWEEP_MIN_AGE_SECONDS` | `10` / `30` | worker | frequência e idade mínima da varredura |
| `OTEL_TRACES_SAMPLE_RATIO` | `0.25` | api, worker | fração de traces amostrados |
| `MONGO_URI`, `RABBITMQ_URL` | ver compose | api, worker | conexões |

Exemplo: `PAYMENT_DECLINE_RATE=0.5 docker compose up -d --scale api=3 --scale worker=2`.

## Como testar

```bash
npm ci
npm run lint && npm run build
npm test            # suíte inteira: unitários + e2e (MongoDB e RabbitMQ reais)
npm run test:unit   # só unitários, sem banco nem fila
```

O e2e precisa de MongoDB e RabbitMQ (`MONGO_TEST_URL`, `RABBITMQ_URL`; padrão `localhost`). Se o compose estiver no ar, rode `docker compose stop worker` antes: os workers dele consumiriam as mensagens do teste. Detalhes em [`test/README.md`](test/README.md).

Os testes cobrem: regras de domínio (unitários), cada rota contra o `openapi.yaml` (`test/contract.e2e-spec.ts`), reservas e idempotência com Mongo real, o worker de ponta a ponta e **concorrência** (20 reservas simultâneas do mesmo assento: só uma vence; edições simultâneas do evento: só uma vence; reenvios simultâneos da mesma chave: uma única reserva).

### Cenários do desafio (k6 e caos)

Com a stack no ar:

```bash
# Linux / Codespaces
docker run --rm --network host -v "$PWD/k6:/scripts:ro" grafana/k6:2.4.0 run /scripts/double-booking.js
# (idem para lost-update.js, idempotency.js e load.js)

# macOS / Windows (Docker Desktop)
docker run --rm -e BASE_URL=http://host.docker.internal:8080 -v "$PWD/k6:/scripts:ro" grafana/k6:2.4.0 run /scripts/double-booking.js

bash scripts/chaos.sh        # o do desafio: derruba um worker e confere que nada fica PENDING
bash scripts/chaos-full.sh   # o nosso: também derruba uma API e confere venda dupla e contadores
```

> **Windows com Git Bash:** rode o caos com `MSYS_NO_PATHCONV=1 bash scripts/chaos.sh`. Sem isso o Git Bash converte o caminho `/scripts/chaos.js` do contêiner do k6 e o k6 não acha o script.

Resultados da última validação (stack completa, 3 API e 2 workers, máquina de 4 vCPUs): ver [Validação](#validação).

## Arquitetura

```
cliente ─▶ nginx :8080 ─▶ api x3 ──▶ MongoDB   (eventos, assentos, reservas, chaves)
                            │  └──▶ RabbitMQ ──▶ worker x2 ──▶ MongoDB
                            └─ OTLP ─┐             └─ OTLP ─┐
                                     ▼                      ▼
                          lgtm (Grafana + Prometheus + Tempo + Loki)
```

- **Um projeto Nest, dois pontos de entrada** (`src/api/main.ts` e `src/worker/main.ts`), uma imagem Docker; o `compose` escolhe o comando de cada serviço. Domínio compartilhado em `src/events`, `src/reservations`, `src/messaging`.
- **Nenhum estado na memória do processo.** Tudo que garante correção está no MongoDB, por operação atômica (update condicional, índice único), porque há 3 réplicas.
- **Assentos** ficam em um documento por evento (`event_seats`): um único `updateOne` condicional reserva todos os assentos pedidos, ou nenhum (tudo-ou-nada, sem venda dupla).
- **Idempotência**: coleção `idempotency_keys` com índice único `(eventId, key)`; `409` imediato para chave em processamento, `422` para corpo diferente.
- **Evento**: `version` + `ETag`; `PATCH` com `If-Match` condicional à versão (`412` / `428`). Reservas não mudam a versão.
- **Worker**: consome `reservations.created`, simula o pagamento, grava com `updateOne` condicional `PENDING → CONFIRMED/CANCELLED` e só então dá **ack**. Falhas inesperadas: até 5 tentativas e depois `reservations.dlq`. Uma **varredura** (em todo worker, sem coordenação) republica reservas `PENDING` antigas, expira as que nunca são decididas e libera assentos `HELD` órfãos, então nada fica `PENDING` para sempre nem se a API cair entre gravar e publicar.
- **Observabilidade**: imagem tudo-em-um `grafana/otel-lgtm` (escolhida em vez de Prometheus, Loki, Tempo e collector separados porque cabe no orçamento de 2 vCPUs e 7 GB e vem com as fontes de dados provisionadas; justificativa e custo na decisão 3 do [`DECISOES.md`](DECISOES.md)); traces HTTP com contexto propagado API → RabbitMQ → worker; métricas por rota e de negócio; logs JSON com `trace_id`. Dashboard versionado em `observabilidade/dashboards/reserva-assentos.json`.
- **Recursos**: cada serviço tem limites de CPU e memória; a stack inteira usa cerca de 2 GB de RAM (DECISOES.md, decisão 8).

## Decisões, alternativas e trade-offs

Cada decisão, com contexto, alternativas e o custo aceito, está em [`DECISOES.md`](DECISOES.md): fila (RabbitMQ), atomicidade (documento de assentos por evento), observabilidade (tudo-em-um), testes (Jest ESM), idempotência (índice único e lease), worker e varredura (ack depois de gravar, sem outbox), dois pontos de entrada, orçamento de recursos e telemetria.

Escolhas de contrato que merecem atenção:

- **Assento inexistente → `400`** (`VALIDATION_ERROR`), como diz o enunciado; assento que existe mas está ocupado → `409 SEAT_UNAVAILABLE`.
- **Chave de idempotência em processamento → `409` imediato** (o contrato permite esperar ou responder `409`; esperar prenderia conexões).
- `If-Match` aceita o `ETag` entre aspas (`"3"`); formato inválido → `400`.

## Limitações conhecidas

Lista completa em `DECISOES.md` (seção "Limitações conhecidas"). As principais:

- **Sem outbox transacional.** Se a API cair entre gravar a reserva e publicar, a varredura do worker republica (em cerca de 30 s a 1 min); a reserva não fica `PENDING` para sempre, mas atrasa.
- **Relógio das réplicas** é usado no lease da idempotência e na idade das reservas/assentos órfãos.
- **Chaves de idempotência nunca expiram** (sem índice TTL).
- **Repetições do worker sem backoff** e varredura de órfãos lê todos os eventos com assentos `HELD` (sem índice em `counters.held`).
- **Todas as reservas de um evento disputam um documento** (até 2.600 assentos): ótimo para a atomicidade, é o gargalo em um único evento muito disputado.
- `grafana/otel-lgtm` é uma imagem de demonstração (um processo, sem alta disponibilidade).

## O que faria com mais tempo

- Outbox transacional (reserva e evento na mesma transação) em vez da varredura como rede de segurança.
- `PAYMENT_TRANSIENT_ERROR_RATE` com retry e backoff exponencial (fila de espera com TTL) antes da DLQ.
- Expiração por `HOLD_TTL_SECONDS` configurável e índice TTL nas chaves de idempotência.
- Regras de alerta no Grafana (fila crescendo, DLQ não vazia, taxa de 5xx).
- Rodar o k6 pesado no CI com limites de CPU iguais aos da avaliação e componentes de observabilidade separados em produção.

## Validação

Executada na Fase 6 com o comando oficial (`--scale api=3 --scale worker=2`), em uma máquina de 4 vCPUs / 15 GB:

| Cenário | Resultado |
|---|---|
| `k6/double-booking.js` (100 VUs, 2000 disputas) | passou; 0 violações, 0 erros 5xx; p95 1,18 s |
| `k6/lost-update.js` (50 edições simultâneas) | passou; exatamente 5 vitórias, uma por evento, 245 × `412` |
| `k6/idempotency.js` | passou; 0 violações |
| `scripts/chaos.sh` | passou (exit 0); nenhuma reserva presa em `PENDING` |
| `scripts/chaos-full.sh` | passou; 0 `PENDING`, sem venda dupla, contadores batem |
| `k6/load.js` (até 150 req/s, 2m40) | 12 157 requisições, 0% de falha, p95 11,9 ms, p99 54 ms; fila drenada, 0 `PENDING` depois |
| Grafana | fontes Prometheus, Loki e Tempo respondem; métricas, logs com `trace_id` e traces conferidos |

Os p95 do double-booking são altos porque 100 VUs disputam um mesmo documento de assentos por evento, de propósito.

## Como usei IA

Usei o **Claude** (Anthropic): o Claude Code, dentro do repositório, para escrever e alterar código e testes, e o chat do Claude como tutor, para planejar as fases e explicar cada peça (NestJS, MongoDB, RabbitMQ, nginx, k6, OpenTelemetry). Os commits com a assinatura de co-autor do Claude refletem isso.

Como trabalhei: eu defini as regras e as decisões (por exemplo, assentos num documento por evento para a atomicidade, e o ack do worker só depois de gravar), registrei as alternativas em `DECISOES.md` e o plano por fases em `PLANO.md`; pedi ao Claude uma peça pequena por vez, começando pelo teste que falha; revisei o que o Claude Code gerou; e validei rodando os testes, o k6 e o chaos. Não digitei todo o código: a maior parte foi gerada pelo Claude Code e revisada por mim, e o que mais me preocupei em entender foram as garantias que dependem do banco (assento nunca vendido duas vezes, tudo-ou-nada, idempotência, `If-Match`) e o ack do worker.

## Estrutura

```
src/api/        entrada HTTP (main, módulo, health)
src/worker/     entrada do worker (consumidor, varredura)
src/events/     eventos e assentos          src/reservations/  reservas e idempotência
src/messaging/  publicação e consumo        src/telemetry/     OpenTelemetry e logs
test/           e2e (Jest + Supertest)      k6/ scripts/       cenários do desafio
nginx/ observabilidade/                     compose.yaml Dockerfile openapi.yaml
```
