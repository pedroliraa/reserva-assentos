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
