/**
 * Ids dos assentos de um evento, na ordem do contrato: fileiras são letras a
 * partir de A, assentos numerados a partir de 1 (A1, A2, …, B1, …).
 */
export function seatIds(rows: number, seatsPerRow: number): string[] {
  const ids: string[] = [];
  for (let r = 0; r < rows; r++) {
    const row = String.fromCharCode(65 + r);
    for (let n = 1; n <= seatsPerRow; n++) ids.push(`${row}${n}`);
  }
  return ids;
}

/**
 * Ordem do contrato para ordenar ids de assentos: primeiro a fileira (letra),
 * depois o número como número, para que A10 venha depois de A9 e não de A1.
 */
export function compareSeatIds(a: string, b: string): number {
  return a[0].localeCompare(b[0]) || Number(a.slice(1)) - Number(b.slice(1));
}
