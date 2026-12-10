import { HttpStatus } from '@nestjs/common';
import { AppException } from '../common/app.exception';
import { parseIfMatch } from './if-match';

/** Executa parseIfMatch e devolve a AppException lançada. */
function errorOf(header: string | undefined): AppException {
  try {
    parseIfMatch(header);
  } catch (error) {
    if (error instanceof AppException) return error;
    throw error;
  }
  throw new Error(`parseIfMatch(${header}) não lançou erro`);
}

describe('parseIfMatch', () => {
  it('devolve a versão de um ETag entre aspas', () => {
    expect(parseIfMatch('"3"')).toBe(3);
    expect(parseIfMatch('"1"')).toBe(1);
    expect(parseIfMatch('"123456789012345"')).toBe(123456789012345);
  });

  it('tolera espaços em volta do ETag', () => {
    expect(parseIfMatch('  "7" ')).toBe(7);
  });

  it('responde 428 PRECONDITION_REQUIRED sem o header', () => {
    const error = errorOf(undefined);
    expect(error.getStatus()).toBe(HttpStatus.PRECONDITION_REQUIRED);
    expect(error.code).toBe('PRECONDITION_REQUIRED');
  });

  it('responde 428 PRECONDITION_REQUIRED com o header vazio', () => {
    const error = errorOf('');
    expect(error.getStatus()).toBe(HttpStatus.PRECONDITION_REQUIRED);
    expect(error.code).toBe('PRECONDITION_REQUIRED');
  });

  it('recusa ETag fraco (W/): If-Match usa comparação forte', () => {
    const error = errorOf('W/"3"');
    expect(error.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect(error.code).toBe('VALIDATION_ERROR');
  });

  it.each([
    ['sem aspas', '3'],
    ['aspas só de um lado', '"3'],
    ['aspas simples', "'3'"],
    ['zero', '"0"'],
    ['negativo', '"-1"'],
    ['zero à esquerda', '"03"'],
    ['decimal', '"1.5"'],
    ['texto', '"abc"'],
    ['vários ETags', '"1", "2"'],
    ['curinga', '*'],
    ['só espaços', '   '],
    ['mais de 15 dígitos', '"1234567890123456"'],
  ])('responde 400 VALIDATION_ERROR com formato inválido: %s', (_, header) => {
    const error = errorOf(header);
    expect(error.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect(error.code).toBe('VALIDATION_ERROR');
  });
});
