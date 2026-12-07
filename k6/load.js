// Carga crescente, apenas observacional (não reprova).
// Mistura leituras do evento, leituras do mapa de assentos e reservas.
// Acompanhe no seu Grafana: latência por rota, erros, fila acumulando, workers.
import { Counter } from 'k6/metrics';
import http from 'k6/http';
import { BASE_URL, createEvent, reserve, seatIdAt, uniqueKey, useContractStatuses } from './lib/api.js';

const EVENTS = 8;
const ROWS = 10;
const SEATS_PER_ROW = 50;

const created = new Counter('reservas_criadas');
const conflicts = new Counter('reservas_conflito');

export const options = {
  scenarios: {
    carga: {
      executor: 'ramping-arrival-rate',
      startRate: 10,
      timeUnit: '1s',
      preAllocatedVUs: 50,
      maxVUs: 400,
      stages: [
        { target: 50, duration: '30s' },
        { target: 50, duration: '60s' },
        { target: 150, duration: '30s' },
        { target: 150, duration: '30s' },
        { target: 0, duration: '10s' },
      ],
    },
  },
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max'],
  setupTimeout: '1m',
};

useContractStatuses();

export function setup() {
  const eventIds = [];
  for (let i = 0; i < EVENTS; i++) eventIds.push(createEvent(`carga-${i}`, ROWS, SEATS_PER_ROW).id);
  return { eventIds };
}

export default function (data) {
  const eventId = data.eventIds[Math.floor(Math.random() * data.eventIds.length)];
  const roll = Math.random();

  if (roll < 0.6) {
    http.get(`${BASE_URL}/events/${eventId}`, { tags: { name: 'GET /events/:id' } });
  } else if (roll < 0.85) {
    http.get(`${BASE_URL}/events/${eventId}/seats`, { tags: { name: 'GET /events/:id/seats' } });
  } else {
    const index = Math.floor(Math.random() * ROWS * SEATS_PER_ROW);
    const res = reserve(eventId, [seatIdAt(index, SEATS_PER_ROW)], uniqueKey('load'));
    if (res.status === 201) created.add(1);
    else if (res.status === 409) conflicts.add(1);
  }
}
