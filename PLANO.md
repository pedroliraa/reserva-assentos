# Plano

Prazo: segunda 14/12 às 15h. Meta: sexta 11/12 à noite, funcionando a partir de um clone limpo.
Fase atual: 2
Próximo passo: worker e fila.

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
- [ ] API publica ReservationCreated
- [ ] Worker com PAYMENT_MIN_LATENCY_MS, PAYMENT_MAX_LATENCY_MS e PAYMENT_DECLINE_RATE
- [ ] Transições condicionais; ack depois de gravar
- [ ] scripts/chaos.sh sem reserva presa em PENDING
- [ ] Varredura de assentos órfãos (camada 2 da compensação): assentos HELD cujo
  `reservationId` não existe em `reservations`, ou é um tombstone (`aborted: true`), há
  mais de N segundos voltam a AVAILABLE com `EventSeatsRepository.release`.
  Cobre o que a camada 1 (upsert CANCELLED + release no catch do insert, já
  feita) não cobre: réplica que cai entre o hold e o insert, upsert ou release
  que também falha. Para "não existe", gravar antes um CANCELLED com upsert
  `$setOnInsert`, como na camada 1, para um insert atrasado não reaparecer.
  Condicional, então roda em qualquer worker sem coordenação.

## Fase 3 · Infra completa
- [ ] Serviços chamados exatamente `api` e `worker`
- [ ] Comando oficial sobe tudo do zero; Grafana em :3000
- [ ] Cabe em 2 vCPUs e 7 GB

## Fase 4 · Observabilidade
- [ ] Traces HTTP
- [ ] Métricas por rota e de negócio
- [ ] Logs JSON com trace_id
- [ ] Dashboard e fonte de dados provisionados por arquivo

## Fase 5 · Testes e CI
- [ ] Unitários, integração com MongoDB real e concorrência
- [ ] CI verde no commit entregue

## Fase 6 · Validação
- [ ] k6: double-booking, lost-update, idempotency
- [ ] chaos.sh
- [ ] Teste do zero (clone limpo, comando exato)

## Fase 7 · Entrega
- [ ] README (como rodar, decisões e alternativas, limitações, como usei IA)
- [ ] `release/1.0.0` mergeada na `main`, SHA anotado
- [ ] E-mail com URL e SHA

## Pendências
- [ ] Cobrir 503 do /health/ready (manual: docker stop mongo + curl; ou teste com Mongo derrubado)
- [ ] /health/ready: 503 e só 200 depois dos índices (`model.init()`)
- [ ] Publicar na fila também no reenvio idempotente e no settle (outbox): uma réplica que cai entre gravar a reserva e publicar deixaria a reserva PENDING para sempre
- [ ] Unitários de `parseIfMatch` e `bodyHash`
