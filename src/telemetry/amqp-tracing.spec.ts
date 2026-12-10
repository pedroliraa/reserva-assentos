import { context, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { withConsumeSpan, withPublishSpan } from './amqp-tracing';

/** O SimpleSpanProcessor exporta de forma assíncrona. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('propagação do trace pela fila', () => {
  const exporter = new InMemorySpanExporter();

  beforeAll(() => {
    context.setGlobalContextManager(
      new AsyncLocalStorageContextManager().enable(),
    );
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
    trace.setGlobalTracerProvider(
      new TracerProvider({
        spanProcessors: [new SimpleSpanProcessor({ exporter })],
      }),
    );
  });

  beforeEach(() => exporter.reset());

  it('o span do worker é filho do span que publicou, no mesmo trace', async () => {
    let headers: Record<string, unknown> = {};
    await withPublishSpan('fila', { 'x-attempt': 1 }, (h) => {
      headers = h;
      return Promise.resolve();
    });
    expect(headers['x-attempt']).toBe(1);
    expect(typeof headers['traceparent']).toBe('string');

    // Outro "processo": sem contexto ativo, só os headers da mensagem.
    await withConsumeSpan('fila', headers, {}, () => Promise.resolve());

    await flush();
    const spans = exporter.getFinishedSpans();
    const publish = spans.find((s) => s.name === 'fila publish');
    const consume = spans.find((s) => s.name === 'fila process');
    expect(publish).toBeDefined();
    expect(consume).toBeDefined();
    expect(consume?.spanContext().traceId).toBe(publish?.spanContext().traceId);
    expect(consume?.parentSpanContext?.spanId).toBe(
      publish?.spanContext().spanId,
    );
  });

  it('mensagem sem traceparent (ex.: republicada pela varredura) abre um trace novo', async () => {
    await withConsumeSpan('fila', undefined, {}, () => Promise.resolve());
    await flush();
    const [consume] = exporter.getFinishedSpans();
    expect(consume?.parentSpanContext).toBeUndefined();
  });

  it('erro no processamento marca o span e continua propagando', async () => {
    await expect(
      withConsumeSpan('fila', {}, {}, () => Promise.reject(new Error('boom'))),
    ).rejects.toThrow('boom');
    await flush();
    const [consume] = exporter.getFinishedSpans();
    expect(consume?.status.code).toBe(2);
  });
});
