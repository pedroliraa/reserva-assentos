import { jest } from '@jest/globals';
import { context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import { JsonLogger } from './json-logger';

describe('JsonLogger', () => {
  let out: string[];
  let spy: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    out = [];
    spy = jest
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: string | Uint8Array) => {
        out.push(String(chunk));
        return true;
      });
  });
  afterEach(() => spy.mockRestore());

  it('escreve uma linha JSON com nível, contexto e serviço', () => {
    new JsonLogger('api').log('olá', 'MeuContexto');
    const line = JSON.parse(out.join('')) as Record<string, unknown>;
    expect(line).toMatchObject({
      level: 'info',
      service: 'api',
      context: 'MeuContexto',
      message: 'olá',
    });
    expect(line['trace_id']).toBeUndefined();
  });

  it('inclui trace_id e span_id quando há um span ativo', () => {
    context.setGlobalContextManager(
      new AsyncLocalStorageContextManager().enable(),
    );
    const tracer = new TracerProvider().getTracer('t');
    tracer.startActiveSpan('s', (span) => {
      new JsonLogger('worker').warn('com trace');
      span.end();
      const line = JSON.parse(out.join('')) as Record<string, string>;
      expect(line['trace_id']).toBe(span.spanContext().traceId);
      expect(line['span_id']).toBe(span.spanContext().spanId);
      expect(line['level']).toBe('warn');
    });
  });
});
