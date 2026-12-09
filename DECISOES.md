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

## 3. Observabilidade: a decidir

Opções: imagem tudo-em-um do Grafana (`grafana/otel-lgtm`) ou Prometheus, Loki, Tempo e collector separados.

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

## Limitações conhecidas

Pontos da idempotência de `POST /events/:eventId/reservations` que aceito na versão atual. Nenhum deles quebra as regras 1 a 3: são casos em que a resposta demora ou difere do ideal, não em que um assento é vendido duas vezes ou uma chave cria duas reservas.

**Falha incerta trava a chave por até 30 s.** Quando não dá para saber se a reserva foi gravada (o insert e o upsert de proteção falharam, ou houve timeout no `hold` ou no `markDone`), a chave não é apagada: fica `IN_PROGRESS` até o `lockedUntil` vencer. Nesse intervalo o cliente recebe `500` e, nos reenvios, `409 IDEMPOTENCY_KEY_IN_PROGRESS`; depois disso o reenvio assume a chave, resolve a reserva anterior e responde. O contrato permite o `409`. Apagar a chave nesse caso seria pior: se a reserva tivesse sido gravada, o reenvio receberia `409 SEAT_UNAVAILABLE` nos próprios assentos.

**Requisição com mais de 30 s perde a chave.** Se uma requisição demorar além do `lockedUntil`, um reenvio assume a chave. O resultado continua consistente: toda escrita na chave é condicional ao `owner` da tentativa, e as duas resolvem o mesmo `reservationId` pelo upsert com `$setOnInsert`. Mas a tentativa lenta pode responder `500` enquanto a nova responde `201`. Na prática uma reserva leva milissegundos; 30 s só vencem com a réplica travada ou morta.

**`lockedUntil` usa o relógio da réplica.** A chave é gravada e comparada com o relógio do processo da API. Com réplicas em máquinas com relógios diferentes, uma chave poderia ser considerada vencida antes da hora e assumida enquanto a dona ainda trabalha (caindo no caso anterior). No compose todas as réplicas rodam na mesma máquina. Alternativa se precisar: comparar com `$$NOW`, o relógio do Mongo, em `$expr`.

**As chaves nunca expiram.** A coleção `idempotency_keys` cresce uma linha por reserva tentada, sem limpeza. Para o volume do teste não importa. Alternativa: índice TTL apagando chaves `DONE` depois de um prazo (ex. 24 h), aceitando que um reenvio depois disso crie uma reserva nova.
