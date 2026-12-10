import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Erro com o `code` do contrato. Os services lançam esta exceção, por exemplo
 * `new AppException(HttpStatus.CONFLICT, 'SEAT_UNAVAILABLE', '...')`, e o
 * ErrorFilter responde `{ code, message }` com o status dado.
 */
export class AppException extends HttpException {
  constructor(
    status: HttpStatus,
    readonly code: string,
    message: string,
  ) {
    super({ code, message }, status);
  }
}
