# Desafio Backend — Reserva de Assentos

Processo seletivo Backend (Pleno e Sênior).

| | |
|---|---|
| **Prazo** | 7 dias corridos a partir do recebimento deste link |
| **Esforço estimado** | Cerca de 6 horas (aplicação + infra local simples) |
| **Stack obrigatória** | NestJS (TypeScript), MongoDB, Grafana |
| **Mensageria** | Livre: escolha e justifique (RabbitMQ, Azure Service Bus, NATS, Kafka, Redis Streams…) |
| **Uso de IA** | Permitido (veja [Uso de IA](#uso-de-ia)) |

---

## Antes de tudo: por que este repositório é seguro

Golpes com vagas falsas que pedem para clonar um projeto e rodar `npm install` ficaram comuns. Este repositório foi feito para você auditar em poucos minutos antes de executar qualquer coisa:

- **Não há código da aplicação, `package.json` nem dependências.** O conteúdo é só: este README, o contrato da API (`openapi.yaml`), os cenários de teste do k6 (`k6/`) e um script shell curto (`scripts/chaos.sh`) que usa apenas `docker`.
- Os cenários do k6 rodam dentro do container oficial do k6, num runtime JavaScript próprio: sem Node, sem npm, sem acesso a shell.
- **Você pode fazer tudo no GitHub Codespaces**, sem executar nada na sua máquina (*Code → Codespaces*; a imagem padrão já tem Docker). Recomendamos a máquina de 4 cores.
- Nunca vamos pedir que você baixe arquivos de fora deste repositório, execute binários ou instale extensões. Nosso contato é sempre pelo e-mail `<EMAIL_RECRUTAMENTO>`.
- Da nossa parte, também não executamos o seu código em máquinas pessoais: ele roda num ambiente efêmero e isolado, destruído após a avaliação.

---

## O problema

Uma plataforma de venda de ingressos (fictícia) precisa de uma API de reserva de assentos. Quando as vendas de um show abrem, milhares de pessoas disputam os mesmos lugares ao mesmo tempo, e a API roda com **várias réplicas** atrás de um balanceador.

Regras de negócio:

1. **Um assento nunca pode ser reservado ou vendido para duas pessoas.**
2. **Reserva de vários assentos é tudo-ou-nada**: se um dos assentos pedidos não estiver disponível, nenhum é reservado.
3. **Clientes reenviam requisições** (timeout, rede móvel). A mesma requisição reenviada com o mesmo header `Idempotency-Key` não pode criar outra reserva: deve devolver a mesma reserva.
4. **Edições concorrentes do evento não podem se sobrescrever em silêncio**: quem edita a partir de uma versão desatualizada recebe erro.
5. **O pagamento é assíncrono**: a reserva nasce `PENDING`; um *worker* processa o pagamento (simulado) e a reserva termina `CONFIRMED` (assentos vendidos) ou `CANCELLED` (assentos liberados). Nenhuma reserva pode ficar `PENDING` para sempre.

> Soluções que guardam estado na memória do processo (locks, mutex, caches de idempotência) funcionam com uma réplica e falham com três. Os testes automáticos rodam com três.

---

## Contrato da API

O **`openapi.yaml` é a referência completa**. O resumo abaixo basta para começar.

Todos os erros seguem o formato:

```json
{ "code": "SEAT_UNAVAILABLE", "message": "Assento B7 indisponível" }
```

### Eventos

**`POST /events`** cria um evento e seus assentos. Fileiras são letras (`A`, `B`, …) e assentos são numerados a partir de 1: `A1`, `A2`, …, `B1`, …

```jsonc
// request
{ "name": "Show de Abertura", "startsAt": "2027-03-10T20:00:00Z", "rows": 10, "seatsPerRow": 20 }

// 201 Created (header ETag: "1")
{
  "id": "6650f1…",
  "name": "Show de Abertura",
  "startsAt": "2027-03-10T20:00:00Z",
  "version": 1,
  "seats": { "total": 200, "available": 200, "held": 0, "sold": 0 }
}
```

Limites: `rows` de 1 a 26, `seatsPerRow` de 1 a 100. Dados inválidos → `400`.

**`GET /events/:id`** devolve o mesmo corpo, com o header `ETag` da versão atual. `404` se não existir.

**`PATCH /events/:id`** edita `name` e/ou `startsAt`.

- Header **`If-Match`** obrigatório, com o valor do `ETag` lido antes (ex.: `"1"`).
- `200` com a nova versão e o novo `ETag`. A `version` só muda em edições do evento, nunca por causa de reservas.
- `412 VERSION_MISMATCH` se a versão não for a atual · `428 PRECONDITION_REQUIRED` sem `If-Match` · `404`.

**`GET /events/:id/seats`** devolve o mapa de assentos:

```json
[
  { "id": "A1", "status": "AVAILABLE", "reservationId": null },
  { "id": "A2", "status": "HELD", "reservationId": "6650f2…" },
  { "id": "A3", "status": "SOLD", "reservationId": "6650f0…" }
]
```

### Reservas

**`POST /events/:id/reservations`** reserva de 1 a 6 assentos. Header **`Idempotency-Key`** obrigatório (string de até 64 caracteres); sem ele → `400`.

```jsonc
// request
{ "seatIds": ["B7", "B8"] }

// 201 Created
{
  "id": "6650f2…",
  "eventId": "6650f1…",
  "seatIds": ["B7", "B8"],
  "status": "PENDING",
  "createdAt": "2026-12-04T15:00:00.000Z",
  "updatedAt": "2026-12-04T15:00:00.000Z"
}
```

| Situação | Resposta |
|---|---|
| Todos os assentos disponíveis | `201`; os assentos ficam `HELD` com este `reservationId` |
| Algum assento indisponível | `409 SEAT_UNAVAILABLE`; **nenhum** assento é reservado |
| Assento inexistente, repetido na lista, ou mais de 6 | `400` |
| Evento inexistente | `404` |
| Mesma `Idempotency-Key` e mesmo corpo de uma reserva já criada | `201` com **a mesma reserva** (mesmo `id`) |
| Mesma `Idempotency-Key` enquanto a primeira requisição ainda está em processamento | `409 IDEMPOTENCY_KEY_IN_PROGRESS`, ou aguardar e devolver o resultado da primeira |
| Mesma `Idempotency-Key` com corpo diferente | `422 IDEMPOTENCY_KEY_REUSED` |

**`GET /reservations/:id`** devolve o mesmo formato do `201`, com o `status` atual: `PENDING`, `CONFIRMED` ou `CANCELLED`.

### Saúde

- `GET /health/live`: o processo está vivo.
- `GET /health/ready`: pronto para receber tráfego.

### Worker de pagamento

Ao criar uma reserva, a API publica um evento (ex.: `ReservationCreated`) na fila. Um **worker**, processo separado da API, consome o evento e simula o gateway de pagamento:

- espera um tempo aleatório entre `PAYMENT_MIN_LATENCY_MS` (padrão `200`) e `PAYMENT_MAX_LATENCY_MS` (padrão `1500`);
- recusa com probabilidade `PAYMENT_DECLINE_RATE` (padrão `0.2`);
- aprovado → reserva `CONFIRMED` e assentos `SOLD`; recusado → reserva `CANCELLED` e assentos de volta a `AVAILABLE`.

Essas três variáveis precisam ser configuráveis pelo ambiente de quem sobe a stack (ex.: `PAYMENT_DECLINE_RATE: ${PAYMENT_DECLINE_RATE:-0.2}` no compose).

---

## Requisitos obrigatórios

### Aplicação

- API e worker como processos separados (podem compartilhar código no mesmo repositório).
- As regras 1 a 5 valem com várias réplicas da API e do worker.

### Testes

- Testes unitários das regras de domínio e testes de integração com MongoDB real.
- Pelo menos um teste automatizado de concorrência.
- `npm test` roda a suíte inteira.

### Infra e containers

**Você monta tudo**: `Dockerfile` da aplicação e um `compose.yaml` na raiz do repositório que sobe a API, o worker, o MongoDB, a fila, um balanceador de carga e a stack de observabilidade com Grafana.

Regras, porque a avaliação automática depende delas:

- A partir de um clone limpo, este comando sobe tudo, sem nenhum passo manual:

  ```bash
  docker compose up -d --build --scale api=3 --scale worker=2
  ```

- Os serviços da aplicação se chamam **`api`** e **`worker`**.
- A API fica acessível em **`http://localhost:8080`**, com o balanceador distribuindo as requisições entre as réplicas.
- O Grafana fica em **`http://localhost:3000`**, já com as fontes de dados e o seu dashboard configurados ao subir (provisionamento por arquivo, sem cliques). Documente o login, ou habilite acesso anônimo.
- Tudo roda localmente: sem contas em nuvem nem credenciais externas. Se escolher Azure Service Bus, use o emulador.
- A stack inteira precisa rodar numa máquina com 2 vCPUs e 7 GB de RAM.

A infra **não precisa ser de produção**: imagens oficiais e configuração simples bastam. Na conversa técnica você vai operar essa stack ao vivo, então entenda cada peça.

### CI

- Um workflow do GitHub Actions no seu repositório que, a cada push, gera a imagem Docker e roda `npm test`.
- O workflow precisa estar verde no commit entregue.

### Observabilidade

- Stack livre: componentes separados (Prometheus, Loki, Tempo…) ou uma imagem tudo-em-um. Justifique a escolha no README.
- No Grafana precisam aparecer:
  - **métricas** de latência, taxa e erros por rota, e métricas de negócio (reservas criadas, confirmadas e canceladas; conflitos por código de erro; tempo entre a criação e a confirmação);
  - **logs** estruturados (JSON) com o `trace_id`;
  - **traces** das requisições HTTP.
- O dashboard fica versionado no repositório (JSON) e é carregado automaticamente.

### README da sua solução

- Como rodar e testar.
- Decisões tomadas, alternativas consideradas e trade-offs.
- O que faria com mais tempo e limitações conhecidas.
- Como você usou IA (ferramentas e em quê).

## Diferenciais (opcionais)

Não esperamos todos. Prefira poucos, bem feitos e bem explicados.

- Nenhuma reserva fica sem o evento publicado, mesmo se o processo cair entre salvar e publicar (ex.: transactional outbox).
- Trace contínuo da requisição HTTP até o processamento no worker (contexto propagado pela mensagem).
- Falhas transitórias do gateway (`PAYMENT_TRANSIENT_ERROR_RATE`): retry com backoff e fila de mensagens mortas (DLQ).
- Expiração de reservas `PENDING` após `HOLD_TTL_SECONDS`, correta com várias réplicas.
- Desligamento gracioso: ao receber `SIGTERM`, parar de consumir e terminar o que estiver em processamento.
- CI que sobe a stack completa e roda os cenários do k6.
- Sugestão de alertas (regras no Grafana) e decisões registradas em ADRs curtos.

---

## Como vamos avaliar

1. **Testes automáticos**, num ambiente efêmero e isolado: sobe a sua stack com o comando acima (3 réplicas da API e 2 workers) e roda os mesmos cenários que estão na pasta `k6/`. **Rode-os você também antes de entregar.**
2. **Leitura do código.**
3. **Conversa técnica de cerca de 2h15**: você apresenta a solução, opera a stack ao vivo (subir, escalar, derrubar serviços, ler logs) e mostra o Grafana. Depois conversamos sobre trechos do seu código, fazemos uma pequena alteração ao vivo e discutimos como a solução escalaria e iria para produção.

### Uso de IA

Pode usar à vontade. Na conversa vamos navegar pelo seu código e pela sua infra e pedir que você explique, critique e modifique trechos específicos, então entenda tudo o que entregar. Dizer "isso eu não sei" vale mais do que improvisar.

---

## Rodando os cenários do k6

Com a sua stack de pé:

```bash
# Linux e Codespaces
docker run --rm --network host -v "$PWD/k6:/scripts:ro" grafana/k6:2.4.0 run /scripts/double-booking.js

# macOS e Windows (Docker Desktop)
docker run --rm -e BASE_URL=http://host.docker.internal:8080 -v "$PWD/k6:/scripts:ro" grafana/k6:2.4.0 run /scripts/double-booking.js
```

Se tiver o k6 instalado, `k6 run k6/double-booking.js` também funciona.

| Cenário | O que verifica |
|---|---|
| `k6/double-booking.js` | Muitos clientes disputando os mesmos assentos: nenhum assento em duas reservas, tudo-ou-nada, estado final consistente |
| `k6/lost-update.js` | Várias edições simultâneas com o mesmo `If-Match`: exatamente uma vence |
| `k6/idempotency.js` | Reenvios com a mesma `Idempotency-Key`, em sequência e em paralelo |
| `scripts/chaos.sh` | Cria reservas, derruba um worker no meio do processamento e religa: nenhuma reserva pode ficar presa em `PENDING` |
| `k6/load.js` | Carga crescente, apenas observacional: acompanhe no seu Grafana |

O cenário passa quando o k6 termina sem thresholds violados. Mensagens começando com `VIOLAÇÃO` no log explicam o que deu errado.

---

## Entrega

1. Crie seu repositório a partir deste template (*Use this template*). Público é o preferido; se quiser privado, dê acesso de leitura à conta `<CONTA_RECRUTAMENTO>`.
2. Até o fim do prazo, envie para `<EMAIL_RECRUTAMENTO>` a URL do repositório e o **SHA do commit** a ser avaliado.

Dúvidas sobre o enunciado: mande um e-mail. Toda resposta que esclarecer o enunciado é enviada a todos os candidatos.
