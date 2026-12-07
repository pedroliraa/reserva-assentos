// Funções compartilhadas pelos cenários. Só usam módulos nativos do k6.
import http from 'k6/http';
import { check, fail, sleep } from 'k6';

export const BASE_URL = (__ENV.BASE_URL || 'http://localhost:8080').replace(/\/+$/, '');

const JSON_HEADERS = { 'Content-Type': 'application/json' };

// Respostas 4xx previstas no contrato não contam como falha em http_req_failed.
export function useContractStatuses() {
  http.setResponseCallback(http.expectedStatuses({ min: 200, max: 299 }, 400, 404, 409, 412, 422, 428));
}

let keySequence = 0;

export function uniqueKey(prefix) {
  const random = Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);
  keySequence++;
  return `${prefix}-${Date.now().toString(36)}-${random}-${keySequence}`;
}

// Assento na posição `index` (0, 1, 2…) de um evento com `seatsPerRow` assentos por fileira.
export function seatIdAt(index, seatsPerRow) {
  const row = String.fromCharCode(65 + Math.floor(index / seatsPerRow));
  return `${row}${(index % seatsPerRow) + 1}`;
}

export function body(res) {
  try {
    return res.json();
  } catch (e) {
    return null;
  }
}

export function errorCode(res) {
  const b = body(res);
  return b && typeof b === 'object' ? b.code : undefined;
}

export function header(res, name) {
  const wanted = name.toLowerCase();
  for (const key in res.headers) {
    if (key.toLowerCase() === wanted) return res.headers[key];
  }
  return undefined;
}

export function createEvent(name, rows, seatsPerRow) {
  const res = http.post(
    `${BASE_URL}/events`,
    JSON.stringify({ name, startsAt: '2027-03-10T20:00:00Z', rows, seatsPerRow }),
    { headers: JSON_HEADERS, tags: { name: 'POST /events' } },
  );
  const event = body(res);
  if (res.status !== 201 || !event || !event.id) {
    fail(`POST /events deveria retornar 201 com o evento, retornou ${res.status}: ${res.body}`);
  }
  return event;
}

export function getEvent(eventId) {
  return http.get(`${BASE_URL}/events/${eventId}`, { tags: { name: 'GET /events/:id' } });
}

export function patchEvent(eventId, changes, ifMatch) {
  const headers = Object.assign({}, JSON_HEADERS);
  if (ifMatch !== undefined) headers['If-Match'] = ifMatch;
  return http.patch(`${BASE_URL}/events/${eventId}`, JSON.stringify(changes), {
    headers,
    tags: { name: 'PATCH /events/:id' },
  });
}

export function getSeats(eventId) {
  const res = http.get(`${BASE_URL}/events/${eventId}/seats`, { tags: { name: 'GET /events/:id/seats' } });
  const seats = body(res);
  return res.status === 200 && Array.isArray(seats) ? seats : null;
}

export function getReservation(reservationId) {
  const res = http.get(`${BASE_URL}/reservations/${reservationId}`, { tags: { name: 'GET /reservations/:id' } });
  return res.status === 200 ? body(res) : null;
}

// Requisição de reserva no formato de http.batch. `key` undefined = sem Idempotency-Key.
export function reservationRequest(eventId, seatIds, key) {
  const headers = Object.assign({}, JSON_HEADERS);
  if (key !== undefined) headers['Idempotency-Key'] = key;
  return {
    method: 'POST',
    url: `${BASE_URL}/events/${eventId}/reservations`,
    body: JSON.stringify({ seatIds }),
    params: { headers, tags: { name: 'POST /events/:id/reservations' } },
  };
}

export function reserve(eventId, seatIds, key) {
  const req = reservationRequest(eventId, seatIds, key);
  return http.post(req.url, req.body, req.params);
}

let logged = 0;

// Registra uma violação do contrato ou das regras de negócio.
export function violation(counter, message) {
  counter.add(1);
  if (logged < 20) console.error(`VIOLAÇÃO: ${message}`);
  logged++;
}

// Divergência de contrato que não reprova o cenário, mas aparece no resumo do k6.
export function contractCheck(description, ok, detail) {
  check(null, { [`contrato: ${description}`]: () => ok });
  if (!ok && detail) console.warn(`CONTRATO: ${description}: ${detail}`);
}

function indexById(seats) {
  const map = {};
  for (const s of seats) map[s.id] = s;
  return map;
}

function isTerminal(reservation) {
  return reservation && (reservation.status === 'CONFIRMED' || reservation.status === 'CANCELLED');
}

// Logo depois do 201: os assentos da reserva precisam estar com ela. A única exceção
// legítima é a reserva já ter sido recusada e os assentos liberados.
// Retorna a descrição do problema, ou null.
export function heldSeatsProblem(reservation) {
  const seats = getSeats(reservation.eventId);
  if (!seats) return `não foi possível ler os assentos do evento ${reservation.eventId}`;
  const byId = indexById(seats);
  const foreign = reservation.seatIds.filter((id) => !byId[id] || byId[id].reservationId !== reservation.id);
  if (foreign.length === 0) return null;

  for (let attempt = 0; attempt < 3; attempt++) {
    const current = getReservation(reservation.id);
    if (current && current.status === 'CANCELLED') return null;
    sleep(0.5);
  }
  const detail = foreign.map((id) => `${id}=${byId[id] ? `${byId[id].status}/${byId[id].reservationId}` : 'inexistente'}`);
  return `reserva ${reservation.id} recebeu 201, mas seus assentos pertencem a outra reserva ou a nenhuma (${detail.join(', ')})`;
}

// Espera a reserva terminar e confere se os assentos batem com o status final.
// Retorna a descrição do problema, ou null.
export function settledReservationProblem(reservation, timeoutSec) {
  const deadline = Date.now() + timeoutSec * 1000;
  let current = getReservation(reservation.id);
  while (!isTerminal(current) && Date.now() < deadline) {
    sleep(0.25);
    current = getReservation(reservation.id);
  }
  if (!current) return `GET /reservations/${reservation.id} não encontrou a reserva`;
  if (!isTerminal(current)) return `reserva ${reservation.id} continua ${current.status} depois de ${timeoutSec}s`;

  // Os assentos podem ser atualizados logo depois da reserva: tolera alguns segundos.
  let problem = null;
  for (let attempt = 0; attempt < 10; attempt++) {
    const seats = getSeats(reservation.eventId);
    if (!seats) return `não foi possível ler os assentos do evento ${reservation.eventId}`;
    const byId = indexById(seats);
    problem = null;
    for (const seatId of reservation.seatIds) {
      const seat = byId[seatId];
      if (!seat) {
        problem = `assento ${seatId} da reserva ${current.id} não existe`;
      } else if (current.status === 'CONFIRMED') {
        if (seat.reservationId && seat.reservationId !== current.id) {
          return `reserva ${current.id} está CONFIRMED, mas o assento ${seatId} pertence à reserva ${seat.reservationId} (${seat.status})`;
        }
        if (seat.status !== 'SOLD' || seat.reservationId !== current.id) {
          problem = `reserva ${current.id} está CONFIRMED, mas o assento ${seatId} está ${seat.status}/${seat.reservationId}`;
        }
      } else if (seat.reservationId === current.id) {
        problem = `reserva ${current.id} está CANCELLED, mas o assento ${seatId} continua ${seat.status} com ela`;
      }
    }
    if (!problem) return null;
    sleep(0.5);
  }
  return problem;
}

// Depois que tudo terminou: nenhum assento HELD, todo SOLD aponta para uma reserva
// CONFIRMED que o contém e todo AVAILABLE está sem reservationId.
// Retorna a lista de problemas (vazia = ok).
export function finalStateProblems(eventId, timeoutSec) {
  const deadline = Date.now() + timeoutSec * 1000;
  let seats = getSeats(eventId);
  while (Date.now() < deadline && (!seats || seats.some((s) => s.status === 'HELD'))) {
    sleep(1);
    seats = getSeats(eventId);
  }
  if (!seats) return [`não foi possível ler os assentos do evento ${eventId}`];

  const problems = [];
  const held = seats.filter((s) => s.status === 'HELD');
  if (held.length > 0) {
    const sample = held.slice(0, 5).map((s) => `${s.id}/${s.reservationId}`).join(', ');
    problems.push(`${held.length} assento(s) continuam HELD depois de ${timeoutSec}s, reserva presa em PENDING? (${sample})`);
  }

  const reservations = {};
  for (const seat of seats) {
    if (seat.status === 'AVAILABLE' && seat.reservationId) {
      problems.push(`assento ${seat.id} está AVAILABLE mas com reservationId ${seat.reservationId}`);
    }
    if (seat.status !== 'SOLD') continue;
    if (!seat.reservationId) {
      problems.push(`assento ${seat.id} está SOLD sem reservationId`);
      continue;
    }
    if (!(seat.reservationId in reservations)) reservations[seat.reservationId] = getReservation(seat.reservationId);
    const r = reservations[seat.reservationId];
    if (!r) problems.push(`assento ${seat.id} está SOLD para a reserva ${seat.reservationId}, que não existe`);
    else if (r.status !== 'CONFIRMED') problems.push(`assento ${seat.id} está SOLD, mas a reserva ${r.id} está ${r.status}`);
    else if (!Array.isArray(r.seatIds) || r.seatIds.indexOf(seat.id) === -1) problems.push(`assento ${seat.id} está SOLD para a reserva ${r.id}, que não o contém`);
  }

  checkCounters(eventId, seats);
  return problems;
}

// Os contadores de GET /events/:id precisam bater com o mapa de assentos.
export function checkCounters(eventId, seats) {
  const res = getEvent(eventId);
  const event = body(res);
  const expected = { total: seats.length, available: 0, held: 0, sold: 0 };
  for (const s of seats) {
    if (s.status === 'AVAILABLE') expected.available++;
    else if (s.status === 'HELD') expected.held++;
    else if (s.status === 'SOLD') expected.sold++;
  }
  const actual = event && event.seats;
  const ok = !!actual && ['total', 'available', 'held', 'sold'].every((k) => actual[k] === expected[k]);
  contractCheck(
    'contadores de GET /events/:id batem com o mapa de assentos',
    ok,
    `esperado ${JSON.stringify(expected)}, recebido ${JSON.stringify(actual)} (status ${res.status})`,
  );
}
