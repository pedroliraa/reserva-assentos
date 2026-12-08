# Desafio Backend: Reserva de Assentos

API de reserva de assentos com NestJS, MongoDB e RabbitMQ, mais um worker de pagamento e observabilidade no Grafana.
É um teste técnico (Simple Organic). A avaliação automática sobe 3 réplicas da API e 2 workers.
Responda sempre em português do Brasil.

## Regras de negócio (nunca quebrar)

1. Um assento nunca é reservado ou vendido para duas pessoas.
2. Reserva de vários assentos é tudo-ou-nada.
3. Mesma `Idempotency-Key` com o mesmo corpo devolve a mesma reserva. Mesma chave com corpo diferente: 422. Chave ainda em processamento: 409.
4. `PATCH` do evento exige `If-Match` com o ETag. Versão velha: 412. Sem o header: 428. Reservas não mudam a `version`.
5. Pagamento assíncrono: a reserva nasce PENDING e o worker leva a CONFIRMED (assentos SOLD) ou CANCELLED (assentos AVAILABLE). Nada fica PENDING para sempre.

## Regras de código

- Nenhum estado na memória do processo (lock, mutex, cache, Set de idempotência). Tudo fica no MongoDB, porque há 3 réplicas.
- As garantias vêm de operações atômicas do banco (update condicional, índice único, transação), nunca de "ler, decidir, gravar".
- Worker: ack só depois de gravar. A mesma mensagem pode chegar duas vezes, então toda transição de status é condicional.
- Todo erro tem o formato `{ "code": "...", "message": "..." }`.
- O contrato completo está em `openapi.yaml`. Não altere o contrato.

## Comandos

- Subir tudo: `docker compose up -d --build --scale api=3 --scale worker=2`
- Testes: `npm test`

## Como trabalhar comigo

- Explique antes de alterar. Uma peça pequena por vez.
- Escreva primeiro o teste que falha, depois o código.
- Não instale dependência nova sem dizer por quê.
- Nunca leia nem escreva o arquivo `.env`.
- Git Flow: branch `feature/...` a partir de `develop`, commits semânticos (`feat:`, `fix:`, `test:`, `docs:`, `chore:`, `ci:`) e PR para `develop`.
- Estado do trabalho: leia `PLANO.md`. Decisões e justificativas: `DECISOES.md`.
