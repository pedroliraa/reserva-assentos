import { context, metrics, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import {
  ExpressInstrumentation,
  ExpressLayerType,
} from '@opentelemetry/instrumentation-express';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { MongoDBInstrumentation } from '@opentelemetry/instrumentation-mongodb';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchLogRecordProcessor,
  LoggerProvider,
} from '@opentelemetry/sdk-logs';
import {
  AggregationType,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import {
  BatchSpanProcessor,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { setOtelLogger } from './otel-logger';

/** Rotas de sonda (nginx, healthcheck do Docker): sem span e sem métrica. */
const HEALTH_PATH = /^\/health(\/|$|\?)/;

/**
 * Liga o OpenTelemetry (traces, métricas e logs por OTLP/HTTP) quando
 * OTEL_EXPORTER_OTLP_ENDPOINT existe. Sem a variável (testes, `npm run
 * start:dev` sem Grafana) não faz nada: a API do OTel vira no-op.
 *
 * Tem de rodar ANTES de qualquer import de http, express ou mongodb, porque
 * as instrumentações trocam as funções desses módulos no momento do require.
 * Por isso é chamada de um arquivo de efeito colateral (`otel.ts`) que o
 * `main.ts` importa primeiro.
 *
 * Amostragem: ParentBased(TraceIdRatio). A API decide; o worker segue a
 * decisão que veio na mensagem, então um trace nunca fica pela metade.
 * Métricas e logs não são amostrados.
 */
export function startTelemetry(serviceName: string): void {
  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint) return;

  const base = endpoint.replace(/\/$/, '');
  const resource = resourceFromAttributes({
    'service.name': serviceName,
    'service.instance.id': process.env.HOSTNAME ?? String(process.pid),
  });

  context.setGlobalContextManager(
    new AsyncLocalStorageContextManager().enable(),
  );
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());

  const ratio = readRatio(process.env.OTEL_TRACES_SAMPLE_RATIO, 0.25);
  const tracerProvider = new TracerProvider({
    resource,
    sampler: new ParentBasedSampler({
      root: new TraceIdRatioBasedSampler(ratio),
    }),
    spanProcessors: [
      new BatchSpanProcessor({
        exporter: new OTLPTraceExporter({ url: `${base}/v1/traces` }),
        maxQueueSize: 2048,
        scheduledDelayMillis: 5_000,
      }),
    ],
  });
  trace.setGlobalTracerProvider(tracerProvider);

  const meterProvider = new MeterProvider({
    resource,
    // A métrica HTTP por rota é nossa (http-metrics.ts); as do
    // instrumentation-http (sem a rota do Express) são descartadas.
    views: [
      {
        instrumentName: 'http.*.request.duration',
        aggregation: { type: AggregationType.DROP },
      },
    ],
    readers: [
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({ url: `${base}/v1/metrics` }),
        exportIntervalMillis: 10_000,
      }),
    ],
  });
  metrics.setGlobalMeterProvider(meterProvider);

  const loggerProvider = new LoggerProvider({
    resource,
    processors: [
      new BatchLogRecordProcessor({
        exporter: new OTLPLogExporter({ url: `${base}/v1/logs` }),
        scheduledDelayMillis: 3_000,
      }),
    ],
  });
  setOtelLogger(loggerProvider.getLogger('reserva-assentos'));

  const httpInstrumentation = new HttpInstrumentation({
    ignoreIncomingRequestHook: (req) => HEALTH_PATH.test(req.url ?? ''),
  });

  registerInstrumentations({
    tracerProvider,
    instrumentations: [
      httpInstrumentation,
      // Só o span do handler: um span por middleware encareceria cada requisição.
      new ExpressInstrumentation({
        ignoreLayersType: [
          ExpressLayerType.MIDDLEWARE,
          ExpressLayerType.ROUTER,
        ],
      }),
      new MongoDBInstrumentation({ enhancedDatabaseReporting: false }),
    ],
  });

  const shutdown = () => {
    void Promise.allSettled([
      tracerProvider.shutdown(),
      meterProvider.shutdown(),
      loggerProvider.shutdown(),
    ]);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

function readRatio(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return raw !== undefined && Number.isFinite(value) && value >= 0 && value <= 1
    ? value
    : fallback;
}
