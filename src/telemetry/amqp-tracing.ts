import {
  context,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';

const tracer = trace.getTracer('reserva-assentos');

type Headers = Record<string, unknown>;

/**
 * Publica dentro de um span PRODUCER e injeta o `traceparent` nos headers da
 * mensagem. `fn` recebe os headers a enviar. A instrumentação oficial do
 * amqplib não cobre a versão 2 do pacote, então a propagação é manual: é só
 * inject aqui e extract em withConsumeSpan.
 */
export async function withPublishSpan<T>(
  queue: string,
  headers: Headers,
  fn: (headers: Headers) => Promise<T>,
): Promise<T> {
  return tracer.startActiveSpan(
    `${queue} publish`,
    {
      kind: SpanKind.PRODUCER,
      attributes: {
        'messaging.system': 'rabbitmq',
        'messaging.destination.name': queue,
        'messaging.operation.type': 'publish',
      },
    },
    async (span) => {
      try {
        const out: Headers = { ...headers };
        propagation.inject(context.active(), out);
        return await fn(out);
      } catch (error) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        span.recordException(error as Error);
        throw error;
      } finally {
        span.end();
      }
    },
  );
}

/**
 * Processa uma mensagem dentro de um span CONSUMER filho do span que a
 * publicou (contexto extraído dos headers): o trace da requisição HTTP
 * continua no worker.
 */
export async function withConsumeSpan<T>(
  queue: string,
  headers: Headers | undefined,
  attributes: Record<string, string | number>,
  fn: () => Promise<T>,
): Promise<T> {
  const parent = propagation.extract(context.active(), headers ?? {});
  return tracer.startActiveSpan(
    `${queue} process`,
    {
      kind: SpanKind.CONSUMER,
      attributes: {
        'messaging.system': 'rabbitmq',
        'messaging.destination.name': queue,
        'messaging.operation.type': 'process',
        ...attributes,
      },
    },
    parent,
    async (span) => {
      try {
        return await fn();
      } catch (error) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        span.recordException(error as Error);
        throw error;
      } finally {
        span.end();
      }
    },
  );
}
