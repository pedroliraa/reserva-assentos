import { LoggerService } from '@nestjs/common';
import { trace } from '@opentelemetry/api';
import { getOtelLogger } from './otel-logger';

type Level = 'error' | 'warn' | 'info' | 'debug' | 'verbose';

/** Números de severidade do OpenTelemetry (SeverityNumber). */
const SEVERITY: Record<Level, number> = {
  verbose: 1,
  debug: 5,
  info: 9,
  warn: 13,
  error: 17,
};

/**
 * Logger do Nest que escreve uma linha JSON por evento no stdout (visível em
 * `docker logs`) e envia o mesmo texto ao Loki por OTLP. Quando há um span
 * ativo, a linha leva `trace_id` e `span_id`, e o registro OTLP herda o
 * contexto, que é o que liga o log ao trace no Grafana.
 */
export class JsonLogger implements LoggerService {
  constructor(private readonly service: string) {}

  log(message: unknown, ...rest: unknown[]) {
    this.write('info', message, rest);
  }
  error(message: unknown, ...rest: unknown[]) {
    this.write('error', message, rest);
  }
  warn(message: unknown, ...rest: unknown[]) {
    this.write('warn', message, rest);
  }
  debug(message: unknown, ...rest: unknown[]) {
    this.write('debug', message, rest);
  }
  verbose(message: unknown, ...rest: unknown[]) {
    this.write('verbose', message, rest);
  }

  private write(level: Level, message: unknown, rest: unknown[]): void {
    // O Nest passa o contexto (nome da classe) como último argumento string;
    // em error() pode vir antes um stack.
    const strings = rest.filter((r): r is string => typeof r === 'string');
    const context =
      strings.length > 0 ? strings[strings.length - 1] : undefined;
    const stack =
      level === 'error' && strings.length > 1 ? strings[0] : undefined;

    const spanContext = trace.getActiveSpan()?.spanContext();
    const entry: Record<string, unknown> = {
      time: new Date().toISOString(),
      level,
      service: this.service,
      context,
      message: render(message),
      stack: stack ?? (message instanceof Error ? message.stack : undefined),
      trace_id: spanContext?.traceId,
      span_id: spanContext?.spanId,
    };
    const line = JSON.stringify(entry);
    process[level === 'error' ? 'stderr' : 'stdout'].write(line + '\n');

    getOtelLogger()?.emit({
      severityNumber: SEVERITY[level],
      severityText: level.toUpperCase(),
      body: line,
      attributes: { context: context ?? '' },
    });
  }
}

function render(message: unknown): string {
  if (typeof message === 'string') return message;
  if (message instanceof Error) return message.message;
  try {
    return JSON.stringify(message);
  } catch {
    return String(message);
  }
}
