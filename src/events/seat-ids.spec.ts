import { seatIds } from './seat-ids';

describe('seatIds', () => {
  it('nomeia fileiras com letras a partir de A e assentos a partir de 1', () => {
    expect(seatIds(2, 3)).toEqual(['A1', 'A2', 'A3', 'B1', 'B2', 'B3']);
  });

  it('gera um único assento no mínimo do contrato', () => {
    expect(seatIds(1, 1)).toEqual(['A1']);
  });

  it('gera 2600 assentos distintos no máximo do contrato, até Z100', () => {
    const ids = seatIds(26, 100);
    expect(ids).toHaveLength(2600);
    expect(new Set(ids).size).toBe(2600);
    expect(ids.at(-1)).toBe('Z100');
  });
});
