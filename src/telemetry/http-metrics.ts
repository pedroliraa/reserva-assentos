import { context } from '@opentelemetry/api';
import type { NextFunction, Request, Response } from 'express';
import { Logger } from '@nestjs/common';
import { httpDuration } from './metrics';

const logger = new Logger('HTTP');

/**
 * Middleware: ao terminar cada resposta, registra a latência com a ROTA do
 * Express (`/events/:id`, não `/events/abc`), para não explodir a
 * cardinalidade, e escreve uma linha de log por requisição. Rotas não
 * encontradas viram `UNMATCHED`. Sondas de saúde ficam de fora.
 */
export function httpMetrics(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (req.path.startsWith('/health')) {
    next();
    return;
  }
  const start = process.hrtime.bigint();
  // Guarda o contexto do span HTTP: o evento 'finish' pode disparar fora dele.
  const active = context.active();

  res.once('finish', () => {
    const seconds = Number(process.hrtime.bigint() - start) / 1e9;
    const route = req.route
      ? `${req.baseUrl}${(req.route as { path: string }).path}`
      : 'UNMATCHED';
    httpDuration.record(
      seconds,
      {
        'http.request.method': req.method,
        'http.route': route,
        'http.response.status_code': res.statusCode,
      },
      active,
    );
    if (process.env.NODE_ENV === 'test') return;
    context.with(active, () =>
      logger.log(
        `${req.method} ${route} ${res.statusCode} ${Math.round(seconds * 1000)}ms`,
      ),
    );
  });
  next();
}
