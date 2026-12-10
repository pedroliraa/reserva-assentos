import { bodyHash } from './idempotency-key';

describe('bodyHash', () => {
  it('dá o mesmo hash para os mesmos assentos em outra ordem', () => {
    expect(bodyHash(['A1', 'B2', 'C3'])).toBe(bodyHash(['C3', 'A1', 'B2']));
  });

  it('dá hashes diferentes para assentos diferentes', () => {
    expect(bodyHash(['A1', 'B2'])).not.toBe(bodyHash(['A1', 'B3']));
  });

  it('dá hashes diferentes para um subconjunto dos assentos', () => {
    expect(bodyHash(['A1'])).not.toBe(bodyHash(['A1', 'A2']));
  });

  it('não confunde a separação entre ids (["A1","2"] e ["A12"])', () => {
    expect(bodyHash(['A1', '2'])).not.toBe(bodyHash(['A12']));
  });

  it('não altera o array recebido', () => {
    const seatIds = ['B1', 'A1'];
    bodyHash(seatIds);
    expect(seatIds).toEqual(['B1', 'A1']);
  });

  it('é um sha256 em hexadecimal', () => {
    expect(bodyHash(['A1'])).toMatch(/^[0-9a-f]{64}$/);
  });
});
