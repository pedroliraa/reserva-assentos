import { metrics } from '@opentelemetry/api';

/**
 * Instrumentos de negócio. Sem o SDK ligado (testes) são no-op. Os valores
 * ficam no Prometheus, não no processo: cada réplica exporta o seu contador e
 * o dashboard soma (`sum(...)`).
 */
const meter = metrics.getMeter('reserva-assentos');

/** Buckets de latência em segundos: de 5 ms a 10 s. */
const LATENCY_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
];

/** Latência HTTP por rota, método e status (middleware em http-metrics.ts). */
export const httpDuration = meter.createHistogram('app.http.server.duration', {
  unit: 's',
  description: 'Duração das requisições HTTP atendidas pela API',
  advice: { explicitBucketBoundaries: LATENCY_BUCKETS },
});

/** Respostas de erro por `code` do contrato (SEAT_UNAVAILABLE, ...). */
export const errorsTotal = meter.createCounter('app.errors', {
  description: 'Respostas de erro, por code do contrato e status HTTP',
});

/** Reservas novas gravadas (não conta reenvio idempotente). */
export const reservationsCreated = meter.createCounter('reservations.created', {
  description: 'Reservas criadas (PENDING)',
});

/** Decisões do pagamento: uma por reserva, atributo `status`. */
export const reservationsDecided = meter.createCounter('reservations.decided', {
  description: 'Reservas decididas pelo worker (CONFIRMED ou CANCELLED)',
});

/** Reservas PENDING expiradas pela varredura. */
export const reservationsExpired = meter.createCounter('reservations.expired', {
  description: 'Reservas PENDING expiradas (CANCELLED) pela varredura',
});

/** Tempo entre a criação da reserva e a decisão, atributo `status`. */
export const decisionDuration = meter.createHistogram(
  'reservations.decision.duration',
  {
    unit: 's',
    description: 'Tempo entre a criação da reserva e a decisão do pagamento',
    advice: { explicitBucketBoundaries: [0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60] },
  },
);

/** Profundidade das filas (mensagens prontas), atributo `queue`. */
export const queueDepth = meter.createObservableGauge(
  'reservations.queue.depth',
  { description: 'Mensagens aguardando numa fila do RabbitMQ' },
);
