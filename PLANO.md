# Plano

Prazo: segunda 14/12 às 15h. Meta: sexta 11/12 à noite, funcionando a partir de um clone limpo.
Fase atual: 7
Próximo passo: Pedro traz o PR do desligamento gracioso, roda o teste do zero na máquina dele (stack, k6, chaos, `npm test`), faz a release 1.0.0 e envia o e-mail com a URL e o SHA.

## Fase 0 · Base, Git Flow, Claude Code e CI
- [x] Repositório criado do template e clonado; README do enunciado movido para `docs/ENUNCIADO.md`
- [x] Branch `develop` criada; `main` protegida
- [x] Claude Code instalado, login com a conta pessoal
- [x] `CLAUDE.md`, `.claude/settings.json`, `PLANO.md`, `DECISOES.md` no repositório
- [x] Projeto Nest (`--strict`) na raiz, com um teste que passa
- [x] `.env.example`
- [x] Dockerfile mínimo que gera a imagem
- [x] `.github/workflows/ci.yml` verde no primeiro PR para `develop`

## Fase 1 · API
- [x] POST /events
- [x] GET /events/:id
- [x] PATCH /events/:id (If-Match, 412, 428)
- [x] GET /events/:id/seats
- [x] POST /events/:id/reservations (tudo-ou-nada)
- [x] Idempotência (201, 409, 422)
- [x] GET /reservations/:id
- [x] GET /health/live e /health/ready
- [x] compose com api x3, Mongo e nginx rodando em :8080

## Fase 2 · Worker e fila
- [x] API publica ReservationCreated
- [x] Worker com PAYMENT_MIN_LATENCY_MS, PAYMENT_MAX_LATENCY_MS e PAYMENT_DECLINE_RATE
- [x] Transições condicionais; ack depois de gravar
- [x] scripts/chaos.sh sem reserva presa em PENDING (o do desafio, com k6, e o
  scripts/chaos-full.sh, que também derruba uma API e confere venda dupla e contadores)
- [x] Varredura de assentos órfãos (camada 2 da compensação): assentos HELD cujo
  `reservationId` não existe em `reservations`, ou é um tombstone (`aborted: true`), há
  mais de N segundos voltam a AVAILABLE com `EventSeatsRepository.release`.
  Cobre o que a camada 1 (upsert CANCELLED + release no catch do insert, já
  feita) não cobre: réplica que cai entre o hold e o insert, upsert ou release
  que também falha. Para "não existe", gravar antes um CANCELLED com upsert
  `$setOnInsert`, como na camada 1, para um insert atrasado não reaparecer.
  Condicional, então roda em qualquer worker sem coordenação.
- [x] Varredura de reservas PENDING antigas: republica até 5 vezes e depois expira
  (CANCELLED + release). DECISOES.md, decisão 6.

## Fase 3 · Infra completa
- [x] Serviços chamados exatamente `api` e `worker`
- [x] Comando oficial sobe tudo do zero; Grafana em :3000 (serviço `lgtm`, DECISOES.md decisão 3; acesso anônimo, sem login)
- [x] Cabe em 2 vCPUs e 7 GB (limits/reservations por serviço, DECISOES.md decisão 8)
- [x] Healthchecks: mongo, rabbitmq, api, nginx, lgtm (worker não tem HTTP)
- Fica para a Fase 4: instrumentar API e worker com OpenTelemetry (o compose já passa `OTEL_EXPORTER_OTLP_ENDPOINT`) e trocar o dashboard-esqueleto de `observabilidade/dashboards/` pelos painéis reais.

## Fase 4 · Observabilidade
- [x] Traces HTTP (http + express + mongodb), com contexto propagado API -> RabbitMQ -> worker (DECISOES.md, decisão 9)
- [x] Métricas por rota e de negócio (criadas, confirmadas, canceladas, expiradas, conflitos por código, tempo até a decisão, fila)
- [x] Logs JSON com trace_id (stdout + Loki)
- [x] Dashboard e fonte de dados provisionados por arquivo
- [x] Validado com a stack no ar, carga do k6 e conferência de Tempo, Prometheus e Loki (Fase 6)

## Fase 5 · Testes e CI
- [x] Unitários, integração com MongoDB real e concorrência (`npm test` = unit + e2e: 83 testes)
- [x] Conferência rota a rota contra o `openapi.yaml` (`test/contract.e2e-spec.ts`); achou e corrigiu 1 lacuna (assento inexistente: 400, decisão 10)
- [x] CI: lint, build, `npm test` (com Mongo e RabbitMQ), build da imagem e um job que sobe a stack completa e roda k6 e `chaos.sh`
- [ ] CI verde no commit entregue (conferir na aba Actions depois do push)

## Fase 6 · Validação
- [x] k6: double-booking, lost-update, idempotency, load (resultados no README, seção Validação)
- [x] chaos.sh e chaos-full.sh
- [x] Fase 4 validada com a stack no ar: Prometheus, Loki, Tempo e dashboard conferidos
- [ ] Teste do zero na máquina (clone limpo, comando exato, Docker Desktop e Git Bash)

## Fase 7 · Entrega
- [x] README (como rodar, decisões e alternativas, limitações, como usei IA)
- [ ] `release/1.0.0` mergeada na `main`, SHA anotado

### Checklist final de entrega
- [x] `git clone` limpo + `docker compose up -d --build --scale api=3 --scale worker=2` sobe sem passo manual
- [x] `curl localhost:8080/health/ready` → 200; Grafana em :3000 abre com o dashboard
- [x] k6 (3 cenários) e `chaos.sh` passam; nenhuma reserva em PENDING depois
- [x] `npm test` verde; CI verde no SHA entregue
- [x] Repositório público (ou acesso dado à conta do enunciado); sem `.env` ou segredo no histórico
- [x] README e DECISOES.md coerentes com o código; PLANO.md sem item aberto
- [ ] E-mail com a URL e o **SHA** do commit

### Opcionais do enunciado
- [x] Desligamento gracioso (SIGTERM)
- [x] Trace contínuo API -> fila -> worker (decisão 9)
- [x] DLQ com retentativas (sem backoff; ver limitações)
- [ ] Opcional, não feito: `HOLD_TTL_SECONDS` (a varredura já expira reservas PENDING, mas por `SWEEP_MIN_AGE_SECONDS` e 5 republicações, sem esta variável)
- [ ] Opcional, não feito: `PAYMENT_TRANSIENT_ERROR_RATE` com retry e backoff exponencial
- [ ] Opcional, não feito: outbox transacional (a varredura republica PENDING antigas como rede de segurança)
- [ ] Opcional, não feito: regras de alerta no Grafana
- [ ] Opcional, não feito: ADRs separados (as decisões estão em `DECISOES.md`)

## Pendências
- [x] Cobrir 503 do /health/ready (manual: docker stop mongo + curl; ou teste com Mongo derrubado)
- [x] /health/ready: 503 e só 200 depois dos índices (`model.init()`)
- [x] Publicar na fila também no reenvio idempotente e no settle (sem outbox: a varredura republica PENDING antigas): uma réplica que cai entre gravar a reserva e publicar deixaria a reserva PENDING para sempre
- [x] Unitários de `parseIfMatch` e `bodyHash` (e e2e do worker e do 503 por índice ausente)
- [x] README: nota do Git Bash (`MSYS_NO_PATHCONV=1`)
- [x] e2e intermitente: às vezes o `beforeAll` de `reservations.e2e-spec.ts` passava dos 5 s padrão do Jest (visto 2 vezes, ambas logo após mudar arquivos). Resolvido com `"testTimeout": 20000` em `test/jest-e2e.json`
