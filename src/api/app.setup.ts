import { INestApplication, StandardSchemaValidationPipe } from '@nestjs/common';
import type { Application } from 'express';
import { ErrorFilter } from '../common/error.filter';
import { httpMetrics } from '../telemetry/http-metrics';

/**
 * Configuração HTTP comum ao main.ts e aos testes e2e. O app de teste não
 * executa o main.ts: o que ficasse só lá estaria ausente nos testes.
 */
export function configureApp(app: INestApplication): void {
  // O Express gera um ETag fraco (W/"...") para toda resposta. No contrato o
  // ETag é a versão do evento, definido à mão nas rotas de evento: o automático
  // apareceria em erros, /seats e /health e confundiria o cliente.
  const server: Application = app.getHttpAdapter().getInstance();
  server.set('etag', false);

  app.use(httpMetrics);
  app.useGlobalPipes(new StandardSchemaValidationPipe());
  app.useGlobalFilters(new ErrorFilter());
}
