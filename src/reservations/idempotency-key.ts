import { HttpStatus } from '@nestjs/common';
import { AppException } from '../common/app.exception';

/**
 * Valida o header Idempotency-Key (obrigatório, 1 a 64 caracteres, como no
 * contrato). Ausente ou fora do tamanho: 400 VALIDATION_ERROR. A lógica de
 * idempotência (201 repetido, 409, 422) ainda não existe.
 */
export function requireIdempotencyKey(header: string | undefined): string {
  if (header === undefined || header.length < 1 || header.length > 64) {
    throw new AppException(
      HttpStatus.BAD_REQUEST,
      'VALIDATION_ERROR',
      'Header Idempotency-Key obrigatório, com 1 a 64 caracteres.',
    );
  }
  return header;
}
