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

## 2. Atomicidade no MongoDB: assentos em um documento por evento

**Contexto.** Um assento nunca pode ser vendido duas vezes, a reserva de vários assentos é tudo-ou-nada, e a API roda com 3 réplicas, então nenhuma garantia pode depender de estado em memória.

**Opções.** (A) transação multi-documento, (B) update condicional por assento com compensação, (C) mapa de assentos em um único documento por evento.

**Escolha.** C, com o mapa de assentos em um documento separado do documento do evento. Um único `updateOne` condicional (todos os assentos pedidos estão AVAILABLE) altera tudo de uma vez, então o tudo-ou-nada vem do próprio banco, sem transação, sem replica set e sem compensação. Separar do evento evita que reservas mexam na `version` usada pelo `If-Match`.

**Custo que aceito.** Todas as reservas do mesmo evento disputam um único documento. Com no máximo 2.600 assentos (26 x 100) o tamanho fica muito abaixo do limite de 16 MB, e a contenção é aceitável para a escala do teste. Plano B: opção A, que exige o Mongo em replica set.

## 4. Testes: Jest em ESM, build em CJS

**Contexto.** O Nest 12 publica pacotes ESM-only. O Jest não carrega ESM por padrão e o ts-jest emitia CommonJS, então `npm test` falhava com "Must use import to load ES Module".

**Opções.** Jest em modo ESM com build em CJS; migrar o projeto inteiro para ESM; trocar para Vitest.

**Escolha.** Jest em modo ESM (`useESM` e `extensionsToTreatAsEsm`) apenas nos testes, mantendo o build em CJS. É a menor mudança e mantém a documentação mais comum do Nest.

**Custo que aceito.** Testes e build rodam em modos de módulo diferentes, então uma divergência entre os dois é a primeira suspeita se algo passar no teste e quebrar no app. Em ESM o objeto global `jest` não existe: mocks usam `import { jest } from '@jest/globals'`.
