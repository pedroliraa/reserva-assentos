import { HttpStatus } from '@nestjs/common';
import { AppException } from '../common/app.exception';

/** ETag de evento: a versão, inteiro positivo, entre aspas (ex. "3"). */
const ETAG = /^"([1-9]\d{0,14})"$/;

/**
 * Versão esperada a partir do header If-Match. Ausente: 428
 * PRECONDITION_REQUIRED. Fora do formato do ETag: 400 VALIDATION_ERROR.
 */
export function parseIfMatch(header: string | undefined): number {
  if (header === undefined || header === '') {
    throw new AppException(
      HttpStatus.PRECONDITION_REQUIRED,
      'PRECONDITION_REQUIRED',
      'Header If-Match obrigatório, com o ETag lido do evento.',
    );
  }
  const match = ETAG.exec(header.trim());
  if (!match) {
    throw new AppException(
      HttpStatus.BAD_REQUEST,
      'VALIDATION_ERROR',
      'If-Match inválido: use o ETag do evento, entre aspas (ex. "3").',
    );
  }
  return Number(match[1]);
}
