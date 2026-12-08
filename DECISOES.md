# Decisões

Formato de cada decisão: contexto, opções, escolha, custo que aceito.

## 1. Fila: RabbitMQ

**Contexto.** A API publica um evento por reserva e 2 workers consomem, com 3 réplicas da API e uma máquina de 2 vCPUs e 7 GB.

**Opções.** RabbitMQ, Kafka, Redis Streams, NATS, Azure Service Bus.

**Escolha.** RabbitMQ: ack e reentrega nativos, prefetch distribui o trabalho entre os workers, DLQ por dead-letter exchange, e é leve.

**Custo.** Sem replay do histórico de mensagens e sem ordem global. Cada reserva é independente, então não preciso de ordem.

## 2. Atomicidade no MongoDB: a decidir

Opções: (A) transação multi-documento, (B) update condicional com compensação, (C) assentos em um único documento por evento.

## 3. Observabilidade: a decidir

Opções: imagem tudo-em-um do Grafana (`grafana/otel-lgtm`) ou Prometheus, Loki, Tempo e collector separados.

## 4.NestJS com Common JS e Jest

É o padrão, com maior documentação e menor atrito. VItest não agregaria em nada a mais para esse desafio.

nets 12 é ESM-only, o Jest não carrega ESM por padrão, então o teste roda em modo ESM (useESM), enquanto o buld segue o CJS
