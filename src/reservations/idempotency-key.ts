import { HttpStatus } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { AppException } from '../common/app.exception';

/** Por quanto tempo uma tentativa é dona da chave antes de outra poder assumir. */
export const KEY_LOCK_MS = 30_000;

/**
 * Valida o header Idempotency-Key (obrigatório, 1 a 64 caracteres, como no
 * contrato). Ausente ou fora do tamanho: 400 VALIDATION_ERROR.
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

/**
 * Hash do corpo para comparar reenvios: sha256 dos seatIds ordenados, então
 * os mesmos assentos em outra ordem contam como o mesmo corpo.
 */
export function bodyHash(seatIds: string[]): string {
  return createHash('sha256')
    .update(JSON.stringify([...seatIds].sort()))
    .digest('hex');
}

export function keyReused(): AppException {
  return new AppException(
    HttpStatus.UNPROCESSABLE_ENTITY,
    'IDEMPOTENCY_KEY_REUSED',
    'Idempotency-Key já usada com um corpo diferente.',
  );
}

export function keyInProgress(): AppException {
  return new AppException(
    HttpStatus.CONFLICT,
    'IDEMPOTENCY_KEY_IN_PROGRESS',
    'Requisição em processamento',
  );
}
