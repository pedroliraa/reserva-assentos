import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Response } from 'express';
import { errorsTotal } from '../telemetry/metrics';
import { AppException } from './app.exception';

/** Code de cada status quando a exceção não traz um code do contrato. */
const CODE_BY_STATUS: Partial<Record<number, string>> = {
  [HttpStatus.BAD_REQUEST]: 'VALIDATION_ERROR',
  [HttpStatus.NOT_FOUND]: 'NOT_FOUND',
};

/**
 * Responde todo erro no formato do contrato: `{ code, message }`.
 * Erro inesperado vira 500 INTERNAL_ERROR sem detalhes; o detalhe vai para o log.
 */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger(ErrorFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();

    if (exception instanceof AppException) {
      errorsTotal.add(1, {
        code: exception.code,
        'http.response.status_code': exception.getStatus(),
      });
      res.status(exception.getStatus()).json({
        code: exception.code,
        message: exception.message,
      });
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const code = CODE_BY_STATUS[status] ?? HttpStatus[status] ?? 'ERROR';
      errorsTotal.add(1, { code, 'http.response.status_code': status });
      res.status(status).json({
        code,
        message: messageOf(exception),
      });
      return;
    }

    errorsTotal.add(1, {
      code: 'INTERNAL_ERROR',
      'http.response.status_code': HttpStatus.INTERNAL_SERVER_ERROR,
    });
    this.logger.error(exception);
    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      code: 'INTERNAL_ERROR',
      message: 'Erro interno.',
    });
  }
}

/** Nest guarda a mensagem como string ou, na validação, como lista de strings. */
function messageOf(exception: HttpException): string {
  const body = exception.getResponse();
  if (typeof body === 'object' && body !== null && 'message' in body) {
    const { message } = body;
    if (Array.isArray(message)) return message.join('; ');
    if (typeof message === 'string') return message;
  }
  return exception.message;
}
