import type { LoggerProvider } from '@opentelemetry/sdk-logs';

type Logger = ReturnType<LoggerProvider['getLogger']>;

/**
 * Logger OTLP do processo, definido por startTelemetry. Fica indefinido
 * quando o OTel está desligado (testes): o JsonLogger então só escreve no
 * stdout. É configuração de saída, não estado de negócio.
 */
let otelLogger: Logger | undefined;

export function setOtelLogger(logger: Logger): void {
  otelLogger = logger;
}

export function getOtelLogger(): Logger | undefined {
  return otelLogger;
}
