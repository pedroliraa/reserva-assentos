# Guia do código: Reserva de Assentos

Guia de estudo para explicar o projeto numa entrevista técnica. A ideia é você conseguir responder "para que serve este arquivo, o que ele faz no negócio e por que foi feito assim".

**Como ler as referências.** `arquivo:linha` aponta para o código real. As linhas valem para o estado do PR 12 (Fases 5 a 7, que também traz o teste de contrato, o job `stack` do CI e o README final). Se algum número estiver deslocado, procure o trecho pelo nome da função: os nomes não mudam.

**Regra deste guia.** Só afirmo o que está no código. Quando algo *não* existe (por exemplo, outbox transacional), eu digo que não existe. Essa honestidade também é boa resposta de entrevista.

---

## Sumário

1. [O problema em 1 minuto](#1-o-problema-em-1-minuto)
2. [Mapa do repositório](#2-mapa-do-repositório)
3. [Fluxo de uma reserva, ponta a ponta](#3-fluxo-de-uma-reserva-ponta-a-ponta)
4. [`src/api`: a porta de entrada HTTP](#4-srcapi-a-porta-de-entrada-http)
5. [`src/common`: erros no formato do contrato](#5-srccommon-erros-no-formato-do-contrato)
6. [`src/events`: eventos, assentos e If-Match](#6-srcevents-eventos-assentos-e-if-match)
7. [`src/reservations`: o coração do negócio](#7-srcreservations-o-coração-do-negócio)
8. [`src/messaging`: RabbitMQ](#8-srcmessaging-rabbitmq)
9. [`src/worker`: pagamento e varredura](#9-srcworker-pagamento-e-varredura)
10. [`src/telemetry`: OpenTelemetry](#10-srctelemetry-opentelemetry)
11. [Infra: compose, nginx, Dockerfile](#11-infra-composeyaml-nginx-dockerfile)
12. [Testes: unit, e2e, contrato, k6, chaos](#12-testes-unit-e2e-contrato-k6-chaos)
13. [CI](#13-ci)
14. [Grafana: como acessar e o que olhar](#14-grafana-como-acessar-e-o-que-olhar)
15. [Glossário](#15-glossário)
16. [12 perguntas de entrevista](#16-12-perguntas-de-entrevista)
17. [O que NÃO está no código](#17-o-que-não-está-no-código-limites-conhecidos)

---

## 1. O problema em 1 minuto

Uma API vende assentos de eventos. Rodam **3 réplicas da API** e **2 workers**, então nenhum processo pode guardar estado na memória: tudo que precisa ser coordenado vive no **MongoDB**, e a coordenação vem de **operações atômicas do banco** (update condicional, índice único), nunca de "ler, decidir, gravar".

As 5 regras que nunca podem quebrar (`CLAUDE.md`):

1. Um assento nunca é reservado ou vendido para duas pessoas.
2. Reserva de vários assentos é tudo-ou-nada.
3. Mesma `Idempotency-Key` + mesmo corpo = mesma reserva. Corpo diferente = 422. Ainda em processamento = 409.
4. `PATCH` do evento exige `If-Match`. Versão velha = 412. Sem o header = 428. Reservas não mudam a `version`.
5. Pagamento assíncrono: a reserva nasce `PENDING`; o worker leva a `CONFIRMED` (assentos `SOLD`) ou `CANCELLED` (assentos `AVAILABLE`). Nada fica `PENDING` para sempre.

Peças: **NestJS** (API e worker), **MongoDB** (dados), **RabbitMQ** (fila do pagamento), **nginx** (balanceador), **OpenTelemetry + Grafana** (observabilidade).

---

## 2. Mapa do repositório

```
src/
  api/          entrada HTTP (main, módulo raiz, health)       <- processo "api" (x3)
  worker/       entrada do worker (consumidor, pagamento, varredura)  <- processo "worker" (x2)
  events/       eventos e mapa de assentos (compartilhado)
  reservations/ reservas, idempotência, tombstone (compartilhado)
  messaging/    conexão e publisher do RabbitMQ (compartilhado)
  telemetry/    OpenTelemetry: traces, métricas, logs JSON
  common/       exceção e filtro de erro no formato { code, message }
test/           e2e (Supertest + Mongo/RabbitMQ reais)
k6/             cenários de carga e de regra de negócio
scripts/        chaos.sh (oficial) e chaos-full.sh (nosso, mais completo)
nginx/          nginx.conf
observabilidade/ dashboard do Grafana + provisionamento
compose.yaml    a stack inteira
Dockerfile      uma imagem, duas entradas (api e worker)
openapi.yaml    o contrato (não se altera)
DECISOES.md     por que cada escolha foi feita
```

**Ideia central:** é **um projeto Nest e uma imagem Docker**, com **dois pontos de entrada** (`src/api/main.ts` e `src/worker/main.ts`). O compose escolhe qual rodar com `command:`. `src/events`, `src/reservations`, `src/messaging` e `src/common` são usados pelos dois. (DECISOES.md, decisão 7.)

---

## 3. Fluxo de uma reserva, ponta a ponta

```
Cliente
  |  POST /events/:id/reservations   (Idempotency-Key: abc, seatIds:[A1,A2])
  v
nginx :8080  --(round-robin)-->  uma das 3 réplicas da API
                                   |
   1. ReservationsController: valida header + corpo (zod)
   2. acquireKey: INSERT em idempotency_keys (índice único (eventId,key))
        - insert OK ........... esta requisição é a "dona" da chave
        - já existe, DONE ..... devolve a mesma reserva (replay)
        - já existe, corpo != . 422 IDEMPOTENCY_KEY_REUSED
        - já existe, em curso . 409 IDEMPOTENCY_KEY_IN_PROGRESS
   3. hold: updateOne em event_seats
        filtro: A1 e A2 AVAILABLE   -> muda para HELD (tudo ou nada)
        não casou -> 409 SEAT_UNAVAILABLE (ou 400 se o assento não existe)
   4. INSERT em reservations (status PENDING)
   5. markDone: chave vira DONE
   6. publica {reservationId, eventId} em "reservations.created" (RabbitMQ)
   7. responde 201 com a reserva PENDING
                                   |
                                   v
                      fila reservations.created (durable)
                                   |
                  (2 workers competem; prefetch 5 cada)
                                   v
Worker: ReservationsConsumer -> PaymentProcessor.process
   a. lê a reserva
   b. PaymentSimulator.charge (200-1500 ms, 20% de recusa)
   c. updateOne({_id, status:'PENDING'}, {status: CONFIRMED|CANCELLED})
   d. settleSeats: CONFIRMED -> sell (HELD->SOLD)
                   CANCELLED -> release (HELD->AVAILABLE)
   e. SÓ AGORA: channel.ack(msg)
                                   |
                                   v
Cliente: GET /reservations/:id  -> CONFIRMED ou CANCELLED

Rede de segurança (Sweeper, a cada 10 s, em cada worker):
   - PENDING com mais de 30 s  -> republica na fila (até 5x)
   - 5 republicações sem decisão -> CANCELLED + libera assentos
   - assento HELD de reserva que não existe/está cancelada -> libera
```

---

## 4. `src/api`: a porta de entrada HTTP

### `src/api/main.ts` e `otel.ts`
O `main.ts` sobe o Nest com servidor HTTP. O detalhe importante é a **primeira linha**:

```ts
// src/api/main.ts:1-13
import './otel';
import { NestFactory } from '@nestjs/core';
...
async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    logger: new JsonLogger('api'),
  });
  configureApp(app);
  await app.listen(process.env.PORT ?? 3000);
}
```

`import './otel'` precisa vir antes de tudo (explico em [telemetry](#10-srctelemetry-opentelemetry)). O logger é o `JsonLogger`: uma linha JSON por evento.

### `src/api/app.module.ts`
Módulo raiz: liga `ConfigModule` (lê variáveis de ambiente), `MongooseModule` (conexão em `MONGO_URI`, linhas 13-18) e importa `EventsModule`, `HealthModule`, `ReservationsModule`. É só montagem.

### `src/api/app.setup.ts`: `configureApp`
Configuração HTTP comum à API real e aos testes e2e (o teste não executa o `main.ts`, então o que ficasse só lá faltaria nos testes):

```ts
// src/api/app.setup.ts:14-19
const server: Application = app.getHttpAdapter().getInstance();
server.set('etag', false);

app.use(httpMetrics);
app.useGlobalPipes(new StandardSchemaValidationPipe());
app.useGlobalFilters(new ErrorFilter());
```

- `etag: false`: o Express geraria um ETag fraco em toda resposta. No contrato o ETag é a **versão do evento**, definido à mão. O automático confundiria o cliente.
- `httpMetrics`: middleware de latência por rota.
- `StandardSchemaValidationPipe`: valida o corpo com os schemas **zod** (`events.schemas.ts`, `reservations.schemas.ts`). Falhou, vira 400.
- `ErrorFilter`: todo erro sai como `{ code, message }`.

### `src/api/app.controller.ts` e `app.service.ts`
Sobras do gerador do Nest (`GET /` devolve "Hello World!"). **Não fazem parte do contrato**; só existe um teste (`app.controller.spec.ts`) para eles. Se perguntarem, diga a verdade: é o esqueleto do `nest new`.

### `src/api/health/`
- `health.controller.ts`:
  - `GET /health/live` (linha 26): sempre 200. Significa "o processo responde". O nginx usa este.
  - `GET /health/ready` (linha 36): 200 só se o Mongo está conectado **e** todos os índices declarados existem; senão **503**. O Docker usa este nas réplicas da API.
- `mongo-indexes.ts`: no `onApplicationBootstrap` espera os índices serem criados (`model.init()`, linha 23). Se a criação falhar (por exemplo, chaves duplicadas), **o app não sobe**. `missing()` usa `diffIndexes()` para conferir no próprio Mongo, não em memória.

Por que isso importa no negócio: sem o **índice único** de `idempotency_keys`, duas requisições com a mesma chave poderiam criar duas reservas e a idempotência estaria desligada sem ninguém perceber. Melhor não subir do que subir quebrado.

---

## 5. `src/common`: erros no formato do contrato

- `app.exception.ts`: `AppException(status, code, message)`. Os services lançam isto: `new AppException(HttpStatus.CONFLICT, 'SEAT_UNAVAILABLE', '...')`.
- `error.filter.ts`: `@Catch()` pega **qualquer** exceção e responde `{ code, message }`:
  - `AppException`: usa o `code` dela (linhas 30-40).
  - `HttpException` do Nest (ex.: validação): mapeia 400 para `VALIDATION_ERROR`, 404 para `NOT_FOUND` (linhas 14-17, 42-51).
  - Qualquer outra coisa: **500 `INTERNAL_ERROR`** sem detalhes para o cliente; o detalhe vai para o log (linhas 53-61).
  - Cada erro também incrementa a métrica `app.errors` com o `code` (é o que aparece no painel "Conflitos e erros por código").
- `describe-error.ts`: transforma erros em texto de log (o `AggregateError` do Node vem com `message` vazia; a função junta as mensagens internas).

---

## 6. `src/events`: eventos, assentos e If-Match

### Decisão de modelagem: dois documentos por evento
- `events` (`event.model.ts`): `name`, `startsAt`, `version`.
- `event_seats` (`event-seats.model.ts`): **um documento por evento** com o mapa de todos os assentos e os contadores. Mesmo `_id` do evento.

```ts
// src/events/event-seats.model.ts (forma do documento)
seats: { A1: { status: 'AVAILABLE', reservationId: null }, A2: {...}, ... }
counters: { total, available, held, sold }
```

Por que separar? Para que **reservas não mexam na `version`** do evento (regra 4). E por que um documento só com todos os assentos? Porque o Mongo garante atomicidade **dentro de um documento**: um único `updateOne` consegue mudar vários assentos e os contadores juntos, sem precisar de transação (DECISOES.md, decisão 2). Custo: o documento cresce com o número de assentos (o contrato limita a 26 x 100).

### `event-seats.repository.ts`: as 4 operações atômicas
Toda mudança de estado de assento passa por aqui. A ideia de todas é a mesma: **o filtro do `updateOne` já contém a condição**, e `matchedCount === 1` diz se funcionou.

```ts
// src/events/event-seats.repository.ts:35-53  (hold)
const filter = { _id: new Types.ObjectId(eventId) };
const set = {};
for (const seatId of seatIds) {
  filter[`seats.${seatId}.status`] = 'AVAILABLE';
  set[`seats.${seatId}`] = { status: 'HELD', reservationId };
}
const { matchedCount } = await this.eventSeats.updateOne(filter, {
  $set: set,
  $inc: { 'counters.available': -seatIds.length, 'counters.held': seatIds.length },
});
return matchedCount === 1;
```

Leitura em português: "ache o evento **onde A1 e A2 estão AVAILABLE** e marque todos como HELD". Se qualquer um não estiver disponível (ou não existir), o filtro não casa e **nada muda**. Isso entrega duas regras de uma vez: **sem venda dupla** (dois pedidos simultâneos: o banco serializa, só um casa) e **tudo-ou-nada** (todos no mesmo update).

| Método | Linha | O que faz | Filtro exige |
|---|---|---|---|
| `hold` | 30 | AVAILABLE para HELD | cada assento AVAILABLE |
| `sell` | 104 | HELD para SOLD | cada assento HELD **por esta reserva** |
| `release` | 136 | HELD para AVAILABLE | cada assento HELD **por esta reserva** |
| `findStates` | 61 | lê estados | só para escolher a mensagem de erro depois de um `hold` que falhou |
| `findHeldGroups` | 80 | lista HELD agrupados por reserva | só leitura, para a varredura |

`sell` e `release` filtram por `reservationId`: nunca mexem em assento de outra reserva, e **repetir a chamada não muda nada** (idempotentes). Isso é o que permite o worker processar a mesma mensagem duas vezes.

### `events.service.ts`
- `create` (linha 30): grava **primeiro** `event_seats`, **depois** `events`. Sem transação, a ordem garante que nunca existe um evento visível sem assentos. Se o segundo insert falhar, sobra um mapa órfão que ninguém referencia (inofensivo).
- `update` (linha 77): o **PATCH com concorrência otimista**:

```ts
// src/events/events.service.ts:91-98
const event = await this.events.findOneAndUpdate(
  { _id: id, version: expectedVersion },
  { $set: set, $inc: { version: 1 } },
  { returnDocument: 'after' },
);
```

Filtro na versão esperada + incremento, tudo numa operação. Duas edições com a mesma versão: só uma casa, a outra recebe **412**. Se não casou, uma leitura (linhas 102-111) só decide entre **404** (evento não existe) e **412 `VERSION_MISMATCH`**.

### `if-match.ts`
`parseIfMatch` (linha 11): header ausente = **428**, formato diferente de `"3"` (aspas, inteiro positivo) = **400**. Devolve o número da versão. O `ETag` que o controller envia é `"${version}"`.

### `events.controller.ts`
Quatro rotas: `POST /events`, `GET /events/:id`, `GET /events/:id/seats`, `PATCH /events/:id`. Em POST/GET/PATCH ele coloca o header `ETag` na resposta (linhas 34, 45, 68).

### `events.schemas.ts` e `seat-ids.ts`
Schemas **zod** do corpo (`strictObject` recusa campos extras, como o contrato). `seat-ids.ts` gera os ids (`A1…`) e ordena `A10` depois de `A9` (`compareSeatIds`).

---

## 7. `src/reservations`: o coração do negócio

### Arquivos
| Arquivo | Papel |
|---|---|
| `reservations.controller.ts` | `POST /events/:eventId/reservations` e `GET /reservations/:id`. Valida o header `Idempotency-Key` (1 a 64 caracteres) |
| `reservations.service.ts` | O fluxo todo (395 linhas, leia com calma) |
| `idempotency-key.ts` | Hash do corpo, erros 422/409, constante `KEY_LOCK_MS = 30_000` |
| `idempotency-key.model.ts` | Coleção `idempotency_keys` com **índice único** `(eventId, key)` (linha 43) |
| `idempotency-keys.repository.ts` | Operações atômicas na chave: `insert`, `takeOver`, `markDone`, `delete` |
| `reservation.model.ts` | Coleção `reservations` |
| `reservation-tombstone.ts` | O "atestado de óbito" de uma reserva que não aconteceu |

### Passo 1: a chave de idempotência escolhe uma dona

```ts
// src/reservations/idempotency-keys.repository.ts:37-45
try {
  const created = await this.keys.create({ ...doc, status: 'IN_PROGRESS' });
  return created._id;
} catch (error) {
  if (error instanceof mongo.MongoServerError && error.code === 11000) {
    return null;   // 11000 = chave duplicada: alguém chegou antes
  }
  throw error;
}
```

Quem consegue inserir é a dona. Quem toma erro 11000 lê o registro e escolhe a resposta (`acquireKey`, `reservations.service.ts:162-216`):

- corpo diferente (`bodyHash` não bate) = **422** (linha 187);
- já `DONE` = devolve a **mesma reserva** com o status atual (linhas 188-190);
- `IN_PROGRESS` e dentro do prazo = **409** imediato (linhas 191-193);
- `IN_PROGRESS` com prazo vencido = outra tentativa **assume** a chave com `takeOver` (um `updateOne` condicional na dona antiga e no prazo vencido, `idempotency-keys.repository.ts:58-77`).

`bodyHash` (`idempotency-key.ts:27`) é o sha256 dos `seatIds` **ordenados**: `[A2,A1]` e `[A1,A2]` contam como o mesmo corpo.

O `reservationId` já é gerado **antes** do hold e gravado na chave. Isso é o que permite, depois de uma queda, descobrir "que reserva era essa?".

### Passo 2: hold + insert (`reserve`, linha 247)

```ts
// src/reservations/reservations.service.ts:252-263
const held = await this.eventSeats.hold(eventId, id.toHexString(), seatIds);
if (!held) throw await this.holdFailure(eventId, seatIds);

try {
  const created = await this.reservations.create({
    _id: id, eventId: new Types.ObjectId(eventId), seatIds, status: 'PENDING',
  });
  reservationsCreated.add(1);
  return created;
} catch (error) { ... }
```

Se o hold falha, `holdFailure` (linha 338) escolhe o erro: evento inexistente = 404; assento que não existe = **400**; assento ocupado = **409 `SEAT_UNAVAILABLE`**. Essa leitura só monta a mensagem; nada é gravado depois dela.

### Compensação com tombstone (o caso difícil)
E se o hold deu certo e o **insert da reserva falhou** (ou ficou sem resposta)? Os assentos estão HELD por uma reserva que talvez não exista. `settle` (linha 296) resolve **sem "ler, decidir, gravar"**:

```ts
// src/reservations/reservation-tombstone.ts:17-33
const { upsertedCount } = await reservations.updateOne(
  { _id: id },
  { $setOnInsert: { eventId, seatIds, status: 'CANCELLED', aborted: true, createdAt: now, updatedAt: now } },
  { upsert: true, timestamps: false },
);
return upsertedCount === 1;
```

É um upsert com `$setOnInsert`: grava um **tombstone** (`CANCELLED`, `aborted: true`) **só se a reserva não existir**. O `_id` único decide a corrida:

- Gravou o tombstone: a reserva **nunca aconteceu**. Libera os assentos (`release`). E, se um insert atrasado chegar depois, **falha por `_id` duplicado**, então a reserva "fantasma" nunca reaparece sem assentos.
- Já existia documento real: o insert tinha dado certo, só a resposta se perdeu. Devolve essa reserva e **mantém** os assentos.

O campo `aborted` é interno (fora do contrato) e separa "nunca aconteceu" de "cancelada pelo pagamento". `GET /reservations/:id` responde 404 para tombstone (`findReal`, linha 327, filtra `aborted: {$ne: true}`).

### Passo 3: fechar a chave
- Sucesso: `markDone` (`DONE`).
- **Falha certa** (409, 404, 400, tombstone gravado): apaga a chave, o cliente pode tentar de novo (`isCertainFailure`, linha 368).
- **Falha incerta** (não sei se gravou): **não** apaga. A chave vence em 30 s e o próximo reenvio assume e resolve a reserva anterior (linhas 111-126). Apagar seria pior: se a reserva existisse, o reenvio levaria 409 nos próprios assentos.

Toda escrita da tentativa na chave é condicional ao `owner` (um UUID por tentativa). Uma tentativa lenta que perdeu a chave **não altera nada**.

### Publicar na fila (`create`, linha 59, e `announce`, linha 74)
Depois da reserva pronta, se o status ainda é `PENDING`, publica `{reservationId, eventId}`. Detalhes que respondem perguntas de entrevista:

- Publica **também no reenvio idempotente**: se a réplica caiu entre gravar e publicar, o reenvio do cliente repõe a mensagem.
- **Falha ao publicar não desfaz a reserva** (só loga, linhas 81-85). A varredura do worker repõe a mensagem depois.
- Duplicatas são inofensivas porque o worker faz transições condicionais.

### `reservation.model.ts`
Campos do contrato (`eventId`, `seatIds`, `status`, timestamps) mais internos: `aborted`, `republishedAt`, `republishCount`. Índice `{status, createdAt}` (linha 52) serve a busca de PENDING antigas da varredura.

---

## 8. `src/messaging`: RabbitMQ

### `messaging.constants.ts`: a topologia

| Nome | Tipo | Para que serve |
|---|---|---|
| `reservations.created` | fila durable | API publica, worker consome |
| `reservations.dlx` | exchange `direct` | para onde vão as mensagens rejeitadas |
| `reservations.dlq` | fila durable | "fila de mortos": mensagens que o worker desistiu de processar |
| header `x-attempt` | header da mensagem | contador de tentativas (a fila clássica não conta reentregas) |

### `amqp-connection.ts`: conexão e topologia

```ts
// src/messaging/amqp-connection.ts:91-101
async function declareTopology(channel: ConfirmChannel): Promise<void> {
  await channel.assertExchange(RESERVATIONS_DLX, 'direct', { durable: true });
  await channel.assertQueue(RESERVATIONS_DLQ, { durable: true });
  await channel.bindQueue(RESERVATIONS_DLQ, RESERVATIONS_DLX, RESERVATIONS_DLQ);
  await channel.assertQueue(RESERVATIONS_CREATED_QUEUE, {
    durable: true,
    arguments: {
      'x-dead-letter-exchange': RESERVATIONS_DLX,
      'x-dead-letter-routing-key': RESERVATIONS_DLQ,
    },
  });
}
```

A fila principal tem um **dead-letter exchange**: uma mensagem rejeitada com `nack(requeue=false)` é encaminhada pelo broker para a DLQ. `assert*` é idempotente com os mesmos argumentos, então API e worker podem declarar juntos.

Outros pontos:
- Usa **`ConfirmChannel`**: o publisher só considera publicado quando o broker **confirma**.
- Conecta **sob demanda** (linha 30) e, se a conexão cair, esquece e reconecta na próxima chamada. Por isso a API sobe mesmo com o RabbitMQ fora. O próprio arquivo diz: esse atributo `opening` é "o único estado em memória" do projeto, e é só uma conexão, não estado de negócio.

### `reservations.publisher.ts`
`publishReservationCreated(message, attempt = 1)` (linha 20): publica na exchange padrão (`''`) com a fila como routing key, `persistent: true` (gravada em disco antes do ack), `messageId` = id da reserva, header `x-attempt`. A Promise só resolve no callback de confirmação do broker. Envolve tudo em `withPublishSpan` para propagar o trace.

### `messaging.module.ts`
Exporta `AmqpConnection` e `ReservationsPublisher` para a API e o worker.

---

## 9. `src/worker`: pagamento e varredura

O worker é um **processo separado**, sem HTTP e sem porta.

### `main.ts` e `worker.module.ts`

```ts
// src/worker/main.ts:10-15
async function bootstrap() {
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    logger: new JsonLogger('worker'),
  });
  app.enableShutdownHooks();
}
```

`createApplicationContext` = Nest sem servidor HTTP. `enableShutdownHooks` faz o SIGTERM fechar a conexão AMQP; mensagens sem ack voltam à fila. `worker.module.ts` liga Mongo, `EventsModule` (para o `EventSeatsRepository`), `MessagingModule` e os cinco providers: `PaymentSimulator`, `PaymentProcessor`, `QueueDepthGauge`, `ReservationsConsumer`, `Sweeper`.

### `reservations.consumer.ts`: quem recebe as mensagens
Responsabilidade: **receber, chamar o processador e decidir ack/retry/DLQ.** Não decide pagamento.

```ts
// src/worker/reservations.consumer.ts:58-64
const channel = await this.amqp.channel();
channel.once('close', () => this.scheduleRestart('canal fechado'));
await channel.prefetch(PREFETCH);                       // 5
await channel.consume(
  RESERVATIONS_CREATED_QUEUE,
  (msg) => void this.handle(channel, msg),
  { noAck: false },                                     // ack manual
);
```

- `prefetch 5`: cada worker segura no máximo 5 mensagens sem ack. Com 2 workers, 10 em paralelo, e a carga se divide.
- `noAck: false`: **ack manual**. É o que dá a garantia.
- Reconecta sozinho se o canal fechar (`scheduleRestart`, 2 s).

O coração, `handle` (linha 85):

```ts
// src/worker/reservations.consumer.ts:114-121
try {
  await this.processor.process(new Types.ObjectId(message.reservationId));
  settle(() => channel.ack(msg));        // ack SÓ depois de gravar
} catch (error) {
  await this.retryOrDeadLetter(channel, msg, message, error);
}
```

Três destinos para uma mensagem:
1. **Deu certo**: `ack`.
2. **Mensagem ilegível** (JSON ruim, id que não é ObjectId): `nack(requeue=false)` direto para a DLQ (linhas 95-102). Reprocessar não adianta.
3. **Erro** (ex.: Mongo fora): `retryOrDeadLetter` (linha 131). Se `attempt < 5`, **republica com `x-attempt + 1` esperando a confirmação do broker e só então dá ack na original**. Na 5ª tentativa, `nack(requeue=false)` e o broker manda para a DLQ. Se nem republicar der, `nack(requeue=true)` devolve à fila.

### `payment.processor.ts`: a decisão do pagamento
```ts
// src/worker/payment.processor.ts:33-42
if (reservation.status === 'PENDING') {
  const approved = await this.payment.charge();
  const status = approved ? 'CONFIRMED' : 'CANCELLED';
  // Só uma decisão vence: o filtro exige PENDING.
  const { matchedCount } = await this.reservations.updateOne(
    { _id: reservationId, status: 'PENDING' },
    { $set: { status } },
  );
```

Pontos-chave:
- **Transição condicional** (`status: 'PENDING'` no filtro): se dois workers pegarem a mesma reserva, só um grava. O outro vê `matchedCount === 0`, relê e segue.
- Depois **sempre** roda `settleSeats` (linha 72), **mesmo se a reserva já estava decidida**: `CONFIRMED` chama `sell`, `CANCELLED` chama `release`. Isso cobre a queda no meio: uma entrega anterior gravou o status e morreu antes de mexer nos assentos; a reentrega completa o trabalho. Como `sell` e `release` exigem "HELD por esta reserva", repetir não muda nada.
- Reserva que não existe: loga e **descarta** (a função retorna normalmente, então vai ack). Acontece, por exemplo, quando a mensagem de outro banco de teste cai na fila.
- Métricas só contam quem **ganhou** a transição (`reservationsDecided`, linha 46), para reentrega não contar duas vezes.

### `payment-simulator.ts`
Gateway de pagamento **de mentira**: espera entre `PAYMENT_MIN_LATENCY_MS` e `PAYMENT_MAX_LATENCY_MS` e recusa com probabilidade `PAYMENT_DECLINE_RATE`. Padrões no compose: 200 a 1500 ms e 20%. Valores inválidos impedem o worker de subir (`read-number.ts` lê e valida variáveis numéricas).

### `sweeper.ts`: a rede de segurança (3 funções)
Roda **em todas as réplicas** do worker a cada `SWEEP_INTERVAL_SECONDS` (10 s). Não há coordenação entre elas, e isso é de propósito: cada ação é um update condicional, então duas réplicas fazendo a mesma coisa viram no-op. A próxima rodada só começa depois que a atual termina (`schedule`, linha 69). Cada passo é isolado: se um falhar, os outros rodam (`step`, linha 85).

Por que existe? Porque a regra 5 diz "nada fica PENDING para sempre", e a mensagem pode se perder (a API gravou e caiu antes de publicar, ou a mensagem foi parar na DLQ).

**Função 1: `republishStale`** (linha 98). Republica reservas `PENDING` com mais de 30 s.

```ts
// src/worker/sweeper.ts:101-112
const claimed = await this.reservations.findOneAndUpdate(
  {
    status: 'PENDING',
    createdAt: { $lt: cutoff },
    republishCount: { $not: { $gte: MAX_REPUBLISH } },
    $or: [{ republishedAt: { $exists: false } }, { republishedAt: { $lt: cutoff } }],
  },
  { $set: { republishedAt: now } },
  { sort: { createdAt: 1 }, projection: { eventId: 1 }, timestamps: false },
);
```

`findOneAndUpdate` "reivindica" uma reserva por vez: só a réplica cujo filtro casa a republica. O `republishCount` só sobe **depois do ack do broker** (linha 136), então RabbitMQ fora do ar não gasta as tentativas.

**Função 2: `expireExhausted`** (linha 155). Reservas que já tiveram 5 republicações e continuam `PENDING`: `CANCELLED` com filtro em `PENDING` (se o worker decidir antes, não casa) e **depois** `release` dos assentos. Cobre o pior caso: pagamento que nunca é decidido.

**Função 3: `resolveOrphans`** (linha 194). Procura assentos `HELD` cuja reserva **não está PENDING** e acerta:
- reserva não existe: grava tombstone (upsert) e libera;
- tombstone ou `CANCELLED`: `release`;
- `CONFIRMED`: `sell`.

A idade do hold vem do **timestamp embutido no ObjectId** do `reservationId` (linha 198), gerado *antes* do hold. Abaixo de 30 s, a reserva pode estar sendo gravada agora, então espera. Sem esse corte a varredura poderia liberar assento de uma requisição que está no meio do fluxo.

### `queue-depth.ts`
Exporta a **profundidade das filas** como métrica (gauge) lendo a API de gestão do RabbitMQ (porta 15672). Cada worker exporta o mesmo valor; o painel usa `max`. Usa HTTP em vez de `checkQueue` AMQP porque `checkQueue` de fila inexistente **fecharia o canal** do consumidor.

---

## 10. `src/telemetry`: OpenTelemetry

### Por que carrega antes do resto
OpenTelemetry instrumenta `http`, `express` e `mongodb` **trocando as funções desses módulos no momento do `require`**. Se o módulo já foi carregado, a troca não pega e você fica sem traces. Por isso:

```ts
// src/api/otel.ts (inteiro) e src/api/main.ts:1
import { startTelemetry } from '../telemetry/start-telemetry';
startTelemetry('api');
```

e `main.ts` começa com `import './otel';`. É um arquivo só com **efeito colateral**, de propósito. O worker tem o mesmo (`src/worker/otel.ts`).

### `start-telemetry.ts`
- **Só liga se `OTEL_EXPORTER_OTLP_ENDPOINT` existe** (linha 50). Nos testes e no `start:dev` sem Grafana, não faz nada e a API do OTel vira no-op.
- Exporta **traces, métricas e logs** por OTLP/HTTP para `http://lgtm:4318`.
- **Amostragem** `ParentBased(TraceIdRatio(0.25))` (linhas 64-69): a API grava 25% dos traces; o worker **segue a decisão que veio na mensagem**, então um trace nunca fica pela metade.
- Métrica HTTP padrão do instrumentation-http é descartada (`views`, linhas 84-89), porque usamos a nossa por rota.
- Instrumentações: HTTP (ignora `/health`), Express (só o handler, não cada middleware), MongoDB.

### `metrics.ts`: instrumentos de negócio
`app.http.server.duration` (histograma), `app.errors` (contador por `code`), `reservations.created`, `reservations.decided` (por `status`), `reservations.expired`, `reservations.decision.duration` (da criação à decisão), `reservations.queue.depth`. Os valores ficam no Prometheus, não no processo; cada réplica exporta o seu e o dashboard soma.

### `http-metrics.ts`
Middleware que mede a latência usando a **rota do Express** (`/events/:eventId`, não `/events/abc123`), para não explodir a cardinalidade das métricas. Escreve também uma linha de log por requisição.

### `amqp-tracing.ts`: trace atravessando a fila
Manual, porque a instrumentação oficial do `amqplib` não cobre a versão 2 do pacote. `withPublishSpan` faz `propagation.inject` (coloca o `traceparent` nos headers da mensagem). `withConsumeSpan` faz `propagation.extract` e abre o span do consumo como **filho** do da publicação. Resultado: no Tempo você vê **uma requisição HTTP que continua no worker**.

### `json-logger.ts` e `otel-logger.ts`
`JsonLogger` escreve uma linha JSON por log (`time, level, service, context, message, trace_id, span_id`) no stdout **e** envia ao Loki. O `trace_id` é o que liga log e trace no Grafana. `otel-logger.ts` guarda a referência do logger OTLP do processo.

---

## 11. Infra: `compose.yaml`, nginx, Dockerfile

### Comando oficial
```bash
docker compose up -d --build --scale api=3 --scale worker=2
```

### `compose.yaml`: serviço por serviço

| Serviço | Linhas | O que é | Limites |
|---|---|---|---|
| `mongo` | 11-26 | `mongo:7`; cache do WiredTiger limitado a 0,5 GB (`--wiredTigerCacheSizeGB`), senão ele ignora o limite do contêiner | 1 CPU / 1 GB |
| `rabbitmq` | 29-43 | `rabbitmq:3-management`; 5672 (AMQP) e 15672 (painel guest/guest) | 0,5 CPU / 512 MB |
| `api` | 47-77 | `node dist/api/main.js`; **sem `ports` e sem `container_name`**, que é o que permite `--scale api=3` | 0,4 CPU / 256 MB |
| `worker` | 81-106 | mesma imagem, `node dist/worker/main.js`; `replicas: 2` | 0,2 CPU / 192 MB |
| `nginx` | 108-127 | porta pública **8080** | 0,2 CPU / 64 MB |
| `lgtm` | 134-157 | `grafana/otel-lgtm` (Grafana + Prometheus + Tempo + Loki + Collector num contêiner), porta **3000**, imagem fixada por digest | 1 CPU / 1,5 GB |

- **Rede:** não há bloco `networks`, então todos usam a rede padrão do compose e se acham pelo nome (`mongo`, `rabbitmq`, `api`, `lgtm`). Só `nginx` (8080), `lgtm` (3000) e `rabbitmq` (5672, 15672) publicam portas.
- **Healthchecks:** `mongo` (ping), `rabbitmq` (`rabbitmq-diagnostics ping`), `api` (`wget` em `/health/ready`, então um 503 marca a réplica como unhealthy), `nginx` (`/health/live`), `lgtm` (arquivo `/tmp/ready`). **O `worker` não tem healthcheck** (não tem HTTP).
- **`depends_on` com `service_healthy`:** a API e o worker só sobem com Mongo e RabbitMQ saudáveis; o nginx só sobe com a API saudável.
- **Limites** (`deploy.resources`): o orçamento é para 2 vCPUs e 7 GB (comentário nas linhas 6-8). `NODE_OPTIONS=--max-old-space-size=192` na API e `160` no worker mantêm o heap do Node abaixo do limite do contêiner, senão o Docker mata por OOM antes do Node reagir.
- **`restart: unless-stopped`** em todos, menos `mongo` e `rabbitmq` (que não têm essa linha).
- **Volumes:** `mongo-data` e `lgtm-data` (dados persistem entre subidas).

### `nginx/nginx.conf`
- `upstream api { server api:3000 resolve; zone api 64k; }` (linhas 19-24): o nome `api` resolve para o IP de **cada réplica** (DNS interno do Docker, `resolver 127.0.0.11 valid=5s`). Com `resolve`, o nginx percebe réplicas que sobem ou caem. O balanceamento é o **round-robin** padrão.
- `log_format` mostra `upstream=<ip>` em cada linha: dá para ver qual réplica atendeu.
- Como o nginx padrão só tenta outra réplica em erro de conexão/timeout e **nunca reenvia POST/PATCH** (comentário nas linhas 36-37), uma réplica que cai no meio de uma reserva não faz o nginx duplicar o POST. O cliente reenvia com a mesma `Idempotency-Key`.
- Não há health check ativo no upstream (isso é recurso do nginx Plus); a proteção é o DNS com `valid=5s` e o healthcheck do Docker.

### `Dockerfile`
Build em dois estágios:
1. `build`: `npm ci` + `npm run build` (compila o TypeScript para `dist/`).
2. final: `npm ci --omit=dev` (só dependências de produção) + copia `dist`. `CMD` padrão é `node dist/api/main`; o compose sobrescreve para o worker.

Uma imagem, dois comandos. Imagem menor porque as ferramentas de desenvolvimento ficam no primeiro estágio.

---

## 12. Testes: unit, e2e, contrato, k6, chaos

| Tipo | Onde | O que prova | Precisa de |
|---|---|---|---|
| **Unitário** | `src/**/*.spec.ts` | funções puras: `parseIfMatch`, `bodyHash`/chave, `seatIds`, propagação de trace, logger JSON | nada |
| **e2e** | `test/*.e2e-spec.ts` | API real (Supertest) contra Mongo e RabbitMQ reais | Mongo + RabbitMQ |
| **Contrato** | `test/contract.e2e-spec.ts` | a API respeita o `openapi.yaml`: validações (400), formato dos erros, schemas e headers | Mongo |
| **k6** | `k6/*.js` | regras de negócio sob concorrência e carga, **contra a stack no ar** | compose completo |
| **Caos** | `scripts/chaos*.sh` | derrubar processos sob carga e conferir que nada se perde | compose completo |

- `npm test` = unitários + e2e. Cada arquivo e2e usa um **banco próprio** (`test-<nome>-<pid>`, `test/test-db.ts`), então rodam em paralelo sem interferir.
- Destaques do e2e:
  - `reservations.e2e-spec.ts`: "20 reservas simultâneas do mesmo assento: só uma vence" (regra 1); "409 e nenhum assento reservado" (regra 2); idempotência: reenvio, reenvios simultâneos, 422; e dois testes que **forçam falha na gravação da reserva** para provar a compensação com tombstone.
  - `events.e2e-spec.ts`: 428, 412, e "entre edições simultâneas, só uma vence".
  - `worker.e2e-spec.ts`: sobe a API **e** o `WorkerModule` no mesmo processo: pagamento aprovado (`CONFIRMED` + `SOLD`), recusado (`CANCELLED` + `AVAILABLE`) e "a mesma mensagem entregue duas vezes não muda o resultado".
  - `health.e2e-spec.ts`: `ready` devolve 503 sem o índice único e volta a 200 quando ele volta.
- **Armadilha local** (`test/README.md`): se o compose estiver no ar, os workers dele consomem a mesma fila e roubam as mensagens do e2e do worker. Pare-os antes: `docker compose stop worker`.
- **k6** (`k6/lib/api.js` tem os helpers e as verificações de estado final):
  - `double-booking.js`: 100 clientes disputando os mesmos assentos (regras 1 e 2).
  - `lost-update.js`: 50 PATCH simultâneos com o mesmo `If-Match`; exatamente um pode vencer, os outros recebem 412 (regra 4).
  - `idempotency.js`: reenvios sequenciais e paralelos com a mesma chave (regra 3).
  - `chaos.js`: 5 reservas/s por 30 s; no fim, nenhuma pode ficar `PENDING` e os assentos precisam bater (regra 5).
  - `load.js`: carga crescente, **só observacional** (não reprova); serve para ver o Grafana reagir.
- **Caos:**
  - `scripts/chaos.sh` (do desafio): roda `k6/chaos.js` e derruba um worker com `docker kill`, religando depois.
  - `scripts/chaos-full.sh` (nosso): carga concorrente pelo nginx, derruba um **worker e uma API** com `docker kill`, e depois confere **direto no Mongo**: nenhuma reserva `PENDING`, `available + held + sold == total`, `held == 0`, contadores iguais à contagem real dos assentos, nenhum assento vendido duas vezes.

---

## 13. CI

Arquivo `.github/workflows/ci.yml`, dispara em `push` e `pull_request`. Três jobs:

1. **`test`**: sobe Mongo e RabbitMQ como `services`, roda `npm ci`, `npm run lint`, `npm run build` e `npm test` (unit + e2e + contrato).
2. **`docker-build`**: `docker build` para garantir que a imagem compila.
3. **`stack`** (depende de `test`): sobe a stack inteira com o **comando oficial** (`--scale api=3 --scale worker=2 --wait`), roda os 3 cenários k6 (`double-booking`, `lost-update`, `idempotency`) e `scripts/chaos.sh`; se algo falhar, imprime `docker compose logs`.

Em linguagem de entrevista: "o CI não só roda testes unitários; ele sobe a stack real e prova as regras de negócio com concorrência e com queda de worker".

---

## 14. Grafana: como acessar e o que olhar

**Acesso:** com a stack no ar, abra **http://localhost:3000**. Não pede login: o compose liga acesso anônimo como Admin (`GF_AUTH_ANONYMOUS_ENABLED`, `compose.yaml:139-141`). Isso é aceitável só porque é ambiente local de teste.

> Observação: o primeiro `docker compose up` baixa a imagem `grafana/otel-lgtm`, que é grande (a primeira vez pode levar vários minutos). Depois fica em cache.

### O dashboard pronto
Menu **Dashboards**, procure por **"Reserva de Assentos"** (ou abra `http://localhost:3000/d/reserva-assentos`). Ele é carregado por arquivo (`observabilidade/dashboards.yaml` + `observabilidade/dashboards/reserva-assentos.json`), sem cliques, e fica em 4 seções:

- **Visão geral**: requisições/s, taxa de erro 5xx, latência p95, **fila de pagamento**, **mensagens na DLQ** (deve ser 0), réplicas da API enviando (deve ser 3).
- **HTTP por rota**: taxa e latência por rota, erros por rota e status.
- **Negócio**: reservas criadas x decididas por minuto, erros por `code` (`SEAT_UNAVAILABLE` etc.), tempo entre criação e decisão, profundidade das filas, totais confirmadas/canceladas/expiradas.
- **Traces e logs**: tabelas de traces (Tempo) e logs JSON (Loki).

**Dica para a demonstração:** rode `k6/load.js` (ou o `double-booking.js`) e veja o painel reagir em tempo real. Depois derrube um worker (`docker kill`) e veja a fila acumular e esvaziar.

### Explore: as 3 fontes de dados
Menu **Explore** (bússola). No seletor do topo escolha a fonte. Elas já vêm provisionadas pela imagem.

| Fonte | Para quê | Linguagem |
|---|---|---|
| **Prometheus** | métricas (números ao longo do tempo) | PromQL |
| **Tempo** | traces (o caminho de uma requisição) | TraceQL |
| **Loki** | logs | LogQL |

### 3 consultas para experimentar

**1) Prometheus: quantas reservas por minuto estão sendo criadas e decididas** (a primeira é do painel do dashboard; escolha Prometheus no Explore)
```promql
sum(rate(reservations_created_total[1m])) * 60
sum by (status) (rate(reservations_decided_total[1m])) * 60
```
Se "criadas" sobe e "decididas" não acompanha, o worker está atrasado. A segunda consulta separa `CONFIRMED` de `CANCELLED` (deve ficar perto de 80/20 por causa do `PAYMENT_DECLINE_RATE`).

**2) Tempo: traces que passaram pelo worker** (do dashboard)
```traceql
{ resource.service.name = "worker" && name = "reservations.created process" }
```
Abra um trace: você vê o span `POST /events/:eventId/reservations` da API, o span de publicação na fila e o span de consumo no worker, no **mesmo trace**. É a prova visual de que a propagação pela mensagem funciona.

**3) Loki: logs de aviso e erro, e seguir um trace** (a base é do dashboard; o filtro de nível é adaptação minha, não testada aqui)
```logql
{service_name=~"api|worker"} | json | level=~"warn|error"
```
O campo `trace_id` aparece em cada linha. Copie e procure no Tempo para ver o trace daquela linha. Procure por "tombstone", "órfãos" ou "republicada" para ver a varredura trabalhando.

Os nomes das métricas (`reservations_created_total`, `app_http_server_duration_seconds_*`, `reservations_queue_depth`, `app_errors_total`) e dos rótulos vêm do próprio `reserva-assentos.json`.

---

## 15. Glossário

- **Atomicidade**: a operação acontece inteira ou não acontece. No Mongo vale por documento.
- **Update condicional**: `updateOne` cujo filtro contém a condição. `matchedCount` diz se valeu. É o substituto de "ler, decidir, gravar" (que tem janela de corrida).
- **Idempotência**: repetir a mesma operação dá o mesmo resultado. Aqui, pela `Idempotency-Key`.
- **Lease (arrendamento)**: a "posse" temporária da chave (30 s). Vencida, outra tentativa pode assumir.
- **Tombstone**: documento de "lápide". Marca que uma reserva nunca aconteceu, e impede que um insert atrasado a faça existir.
- **Compensação**: desfazer um passo anterior (liberar assentos) quando um passo seguinte falha.
- **ETag / If-Match**: o ETag é a versão do evento (`"3"`). O `If-Match` no PATCH diz "só edite se a versão ainda for esta". Concorrência otimista.
- **Concorrência otimista**: não bloqueia; tenta e, se alguém alterou antes, falha (412).
- **Ack / nack**: confirmação ao RabbitMQ de que a mensagem foi processada (ack) ou rejeitada (nack). Sem ack, o broker reentrega.
- **Prefetch**: quantas mensagens um consumidor pode ter sem ack ao mesmo tempo.
- **DLX / DLQ**: dead-letter exchange / queue. Para onde vai uma mensagem que desistiram de processar.
- **Mensagem persistente / fila durable**: sobrevivem ao reinício do broker.
- **Publisher confirms**: o broker confirma que recebeu e gravou a mensagem.
- **Sweeper (varredura)**: tarefa periódica que corrige o que ficou pelo caminho.
- **Órfão**: assento HELD cuja reserva não existe ou já está cancelada.
- **Réplica**: uma instância do mesmo serviço.
- **OTel / OTLP**: OpenTelemetry e seu protocolo de envio. **Trace** = caminho de uma requisição; **span** = um trecho dele; **métrica** = número agregado; **log** = linha de texto.
- **Cardinalidade**: quantos valores diferentes um rótulo de métrica pode ter. Por isso se usa a rota (`/events/:id`), não a URL.
- **p95**: 95% das requisições foram mais rápidas que este valor.
- **PromQL / TraceQL / LogQL**: linguagens de consulta do Prometheus, Tempo e Loki.

---

## 16. 12 perguntas de entrevista

**1. Por que dar ack só depois de gravar?**
Porque ack significa "pode apagar a mensagem". Se eu der ack antes e o worker cair, a mensagem some e a reserva fica `PENDING` para sempre. Com ack depois de gravar, se cair antes, o broker reentrega. O preço é receber a mesma mensagem duas vezes, e isso é seguro porque toda transição é condicional (`status: 'PENDING'` no filtro, `HELD por esta reserva` nos assentos). (`reservations.consumer.ts:114-121`, `payment.processor.ts:33-42`)

**2. O que acontece se a API cair entre segurar os assentos e gravar a reserva?**
Os assentos ficam `HELD` e a chave de idempotência fica `IN_PROGRESS`. Há duas saídas. (a) O cliente reenvia: depois de 30 s a chave vence, a nova tentativa assume, e `settle` faz o upsert do tombstone; como a reserva não existe, grava o tombstone e **libera** os assentos, e a reserva é refeita. (b) Ninguém reenvia: o `Sweeper.resolveOrphans` acha o assento HELD sem reserva (depois de 30 s, medido pelo ObjectId), grava o tombstone e libera. Nos dois casos o assento volta a `AVAILABLE`. (`reservations.service.ts:111-126, 296-324`, `sweeper.ts:194-237`)

**3. Por que 409 imediato na idempotência, em vez de esperar o primeiro terminar?**
Esperar prenderia conexões e exigiria polling no banco sob carga. O contrato permite o 409, e o cliente reenvia depois. Também mantém a lógica simples: quem perde o insert lê e responde na hora. Registrado como opção C na decisão 5 do `DECISOES.md`.

**4. Por que o worker é um processo separado da API?**
Pagamento é lento (200 a 1500 ms simulados) e pode falhar; a API responde 201 com `PENDING` em milissegundos e o pagamento acontece fora da requisição. Escalam e falham de forma independente (3 APIs, 2 workers), e um worker que cai não derruba a API. Também permite limitar recursos separadamente (0,2 CPU para o worker). Mesmo código e mesma imagem, dois pontos de entrada (decisão 7).

**5. Como você garante que um assento nunca é vendido duas vezes?**
O `hold` é **um** `updateOne` cujo filtro exige cada assento `AVAILABLE`. O Mongo serializa as escritas no mesmo documento: dois pedidos simultâneos pelo mesmo assento, só um casa o filtro. Não há "ler e depois gravar". E o teste e2e dispara 20 reservas simultâneas do mesmo assento e confirma que uma vence. (`event-seats.repository.ts:30-54`)

**6. Como a reserva de vários assentos é tudo-ou-nada, sem transação?**
Todos os assentos de um evento ficam em **um documento** (`event_seats`), e o `hold` altera todos num único `updateOne`. O Mongo garante atomicidade por documento. Se um assento não estiver disponível, o filtro não casa e nada muda. Custo: documento grande (máx. 26 x 100 assentos). (decisão 2)

**7. Como funciona o If-Match/ETag?**
O ETag é a versão do evento entre aspas. O `PATCH` faz `findOneAndUpdate({_id, version: esperada}, {$inc: {version: 1}})`. Duas edições com a mesma versão: só uma casa, a outra recebe 412. Sem o header, 428. Reservas ficam em `event_seats`, então não mexem na `version`. (`events.service.ts:77-123`, `if-match.ts`)

**8. O que impede duas réplicas de criarem duas reservas com a mesma Idempotency-Key?**
O **índice único** em `(eventId, key)` no Mongo. O `insert` da chave é o que escolhe a dona: o banco devolve erro 11000 para quem perde. Por isso o app se recusa a subir sem o índice, e o `/health/ready` devolve 503 se ele sumir. (`idempotency-key.model.ts:43`, `mongo-indexes.ts`)

**9. Para que serve a DLQ, e quem a consome?**
Para mensagens que o worker desistiu de processar: ilegíveis, ou que falharam 5 vezes. **No código, ninguém consome a DLQ**: ela serve para inspeção (o painel mostra "Mensagens na DLQ"). A recuperação não vem dela: a reserva continua `PENDING` no Mongo, e a varredura a republica na fila principal e, esgotadas as tentativas, a expira (`CANCELLED`) e libera os assentos.

**10. O que garante que nada fica PENDING para sempre?**
Três camadas. (1) Fila durable + mensagem persistente + ack depois de gravar. (2) Se a mensagem se perde (a API caiu antes de publicar, ou foi para a DLQ), o `Sweeper` republica PENDING com mais de 30 s. (3) Depois de 5 republicações sem decisão, ele a marca `CANCELLED` e libera os assentos. Pior caso: cerca de 3 minutos. (`sweeper.ts`, decisão 6)

**11. O que acontece se dois workers pegarem a mesma reserva?**
Os dois chamam `charge`, mas só um `updateOne({_id, status:'PENDING'})` casa. O outro vê `matchedCount === 0`, relê o status e apenas completa os assentos. Como `sell` e `release` são condicionais e idempotentes, o resultado é o mesmo. A métrica de decisão só conta quem ganhou a transição. Efeito colateral: o pagamento simulado pode ter sido "cobrado" duas vezes; num gateway real, o pagamento teria sua própria chave de idempotência (isso **não** existe no código).

**12. Por que o OpenTelemetry é carregado antes de todo o resto?**
Porque as instrumentações de `http`, `express` e `mongodb` funcionam trocando funções desses módulos no `require`. Se `http` já foi carregado, a troca não pega e não há spans. Por isso `main.ts` começa com `import './otel'`. (`start-telemetry.ts:40-43`, `src/api/main.ts:1`)

**Bônus (as que mais derrubam):**
- *"Por que não usou transação do Mongo?"* Mongo sem replica set não tem transações multi-documento; mas o desenho (um documento por evento, update condicional) dispensa a transação. Está na decisão 2.
- *"Qual o ponto fraco do desenho?"* Veja a [seção 17](#17-o-que-não-está-no-código-limites-conhecidos). Falar disso com clareza é um ponto a favor.

---

## 17. O que NÃO está no código (limites conhecidos)

Para você não prometer na entrevista o que não existe:

- **Não há outbox transacional.** Gravar a reserva e publicar a mensagem são dois passos. Se a API cair no meio, a mensagem só é reposta pela varredura (mínimo 30 s), ou pelo reenvio do cliente. (Decisão 6, opção C descartada.)
- **Ninguém consome a DLQ** (ver pergunta 9).
- **Sem espera (backoff) entre tentativas.** O worker republica o erro direto no fim da fila; com o Mongo fora, as 5 tentativas se esgotam em segundos.
- **Fila muito atrasada também é republicada**, e conta para o limite de 5. Com atraso acima de ~3 minutos a reserva pode expirar como `CANCELLED`.
- **A varredura de órfãos lê todos os eventos com assentos HELD** em cada rodada e em cada réplica. Não há índice em `counters.held`. Para o teste, é barato.
- **Relógio da réplica**: `lockedUntil`, idade da varredura e expiração usam o relógio do processo.
- **`idempotency_keys` nunca expira** (sem TTL).
- **Uma falha incerta trava a chave por até 30 s** (o cliente recebe 500 e depois 409 nos reenvios).
- **Sem autenticação** e Grafana com acesso anônimo como Admin: só para ambiente local.
- **O worker carrega o `EventsModule` inteiro**, inclusive o controller que ele não usa (decisão 7).
- **`GET /` "Hello World"** é sobra do gerador do Nest, fora do contrato.
- O pagamento é **simulado**; não há integração real nem chave de idempotência no gateway.

Tudo isto está registrado, com justificativa, em `DECISOES.md` (seção "Limitações conhecidas").
