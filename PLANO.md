# Plano

Prazo: segunda 14/12 às 15h. Meta: sexta 11/12 à noite, funcionando a partir de um clone limpo.
Fase atual: 0
Próximo passo: terminar a Fase 0 e abrir o primeiro PR com CI verde.

## Fase 0 · Base, Git Flow, Claude Code e CI
- [ ] Repositório criado do template e clonado; README do enunciado movido para `docs/ENUNCIADO.md`
- [ ] Branch `develop` criada; `main` protegida
- [ ] Claude Code instalado, login com a conta pessoal
- [ ] `CLAUDE.md`, `.claude/settings.json`, `PLANO.md`, `DECISOES.md` no repositório
- [ ] Projeto Nest (`--strict`) na raiz, com um teste que passa
- [ ] `.env.example`
- [ ] Dockerfile mínimo que gera a imagem
- [ ] `.github/workflows/ci.yml` verde no primeiro PR para `develop`

## Fase 1 · API
- [ ] POST /events
- [ ] GET /events/:id
- [ ] PATCH /events/:id (If-Match, 412, 428)
- [ ] GET /events/:id/seats
- [ ] POST /events/:id/reservations (tudo-ou-nada)
- [ ] Idempotência (201, 409, 422)
- [ ] GET /reservations/:id
- [ ] GET /health/live e /health/ready
- [ ] compose com api x3, Mongo e nginx rodando em :8080

## Fase 2 · Worker e fila
- [ ] API publica ReservationCreated
- [ ] Worker com PAYMENT_MIN_LATENCY_MS, PAYMENT_MAX_LATENCY_MS e PAYMENT_DECLINE_RATE
- [ ] Transições condicionais; ack depois de gravar
- [ ] scripts/chaos.sh sem reserva presa em PENDING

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
