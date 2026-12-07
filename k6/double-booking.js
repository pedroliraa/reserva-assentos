// Disputa pelos mesmos assentos.
// 100 clientes tentam reservar, ao mesmo tempo, de 1 a 3 assentos em eventos
// pequenos (12 assentos cada). Verifica:
//   - tudo-ou-nada: um 409 não deixa nenhum assento reservado;
//   - nenhum assento fica com duas reservas ao mesmo tempo;
//   - cada reserva termina CONFIRMED (assentos SOLD) ou CANCELLED (assentos liberados);
//   - ao final, o mapa de assentos é consistente com as reservas.
import { sleep } from 'k6';
import { Counter } from 'k6/metrics';
import {
  body,
  contractCheck,
  createEvent,
  errorCode,
  finalStateProblems,
  getReservation,
  getSeats,
  heldSeatsProblem,
  reserve,
  seatIdAt,
  settledReservationProblem,
  uniqueKey,
  useContractStatuses,
  violation,
} from './lib/api.js';

const EVENTS = 10;
const SEATS_PER_EVENT = 12;

const violations = new Counter('violacoes');
const serverErrors = new Counter('erros_5xx');

export const options = {
  scenarios: {
    disputa: { executor: 'per-vu-iterations', vus: 100, iterations: 20, maxDuration: '5m' },
  },
  thresholds: {
    violacoes: ['count==0'],
    erros_5xx: ['count==0'],
  },
  setupTimeout: '2m',
  teardownTimeout: '5m',
};

useContractStatuses();

function checkAllOrNothing() {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const event = createEvent('tudo-ou-nada', 1, 5);
    const first = reserve(event.id, ['A3'], uniqueKey('tn'));
    if (first.status !== 201) {
      violation(violations, `reserva de A3 num evento vazio deveria retornar 201, retornou ${first.status}: ${first.body}`);
      return;
    }
    const firstReservation = body(first);
    const second = reserve(event.id, ['A1', 'A2', 'A3'], uniqueKey('tn'));

    if (second.status === 201) {
      const current = getReservation(firstReservation.id);
      if (current && current.status === 'CANCELLED') continue; // A3 foi liberado nesse meio-tempo: repete.
      violation(violations, `A3 já estava reservado (${firstReservation.id}), mas a reserva de A1, A2, A3 retornou 201`);
      return;
    }
    if (second.status !== 409) {
      violation(violations, `reserva com assento ocupado deveria retornar 409, retornou ${second.status}: ${second.body}`);
      return;
    }
    contractCheck('409 por assento ocupado usa code SEAT_UNAVAILABLE', errorCode(second) === 'SEAT_UNAVAILABLE', second.body);

    sleep(0.5);
    const seats = getSeats(event.id) || [];
    const leaked = seats.filter((s) => (s.id === 'A1' || s.id === 'A2') && (s.status !== 'AVAILABLE' || s.reservationId));
    if (leaked.length > 0) {
      violation(violations, `tudo-ou-nada: a reserva falhou com 409, mas ficaram presos: ${leaked.map((s) => `${s.id}=${s.status}`).join(', ')}`);
    }
    return;
  }
}

function sameSeats(a, b) {
  return Array.isArray(a) && a.length === b.length && a.slice().sort().join() === b.slice().sort().join();
}

export function setup() {
  violations.add(0);
  serverErrors.add(0);
  checkAllOrNothing();

  const eventIds = [];
  for (let i = 0; i < EVENTS; i++) eventIds.push(createEvent(`disputa-${i}`, 1, SEATS_PER_EVENT).id);
  return { eventIds };
}

export default function (data) {
  const eventId = data.eventIds[Math.floor(Math.random() * data.eventIds.length)];
  const count = 1 + Math.floor(Math.random() * 3);
  const start = Math.floor(Math.random() * (SEATS_PER_EVENT - count + 1));
  const seatIds = [];
  for (let i = 0; i < count; i++) seatIds.push(seatIdAt(start + i, SEATS_PER_EVENT));

  const res = reserve(eventId, seatIds, uniqueKey('db'));

  if (res.status >= 500) {
    serverErrors.add(1);
    console.error(`ERRO 5xx: POST reserva ${seatIds.join(',')} retornou ${res.status}: ${String(res.body).slice(0, 200)}`);
    return;
  }
  if (res.status === 409) {
    contractCheck('409 por assento ocupado usa code SEAT_UNAVAILABLE', errorCode(res) === 'SEAT_UNAVAILABLE', res.body);
    return;
  }
  if (res.status !== 201) {
    violation(violations, `POST reserva ${seatIds.join(',')} retornou ${res.status} (esperado 201 ou 409): ${res.body}`);
    return;
  }

  const reservation = body(res);
  if (!reservation || !reservation.id) {
    violation(violations, `201 sem o id da reserva: ${res.body}`);
    return;
  }
  contractCheck('201 devolve a reserva PENDING com os assentos pedidos',
    reservation.status === 'PENDING' && sameSeats(reservation.seatIds, seatIds), res.body);

  const reservationForCheck = { id: reservation.id, eventId, seatIds };
  const heldProblem = heldSeatsProblem(reservationForCheck);
  if (heldProblem) violation(violations, heldProblem);

  const settledProblem = settledReservationProblem(reservationForCheck, 60);
  if (settledProblem) violation(violations, settledProblem);
}

export function teardown(data) {
  for (const eventId of data.eventIds) {
    for (const problem of finalStateProblems(eventId, 120)) violation(violations, problem);
  }
}
