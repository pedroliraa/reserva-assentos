// Queda do worker. Use com scripts/chaos.sh, que derruba um worker durante a carga.
// Cria 5 reservas por segundo durante 30s (assentos diferentes, sem disputa) e,
// ao final, espera todas terminarem. Reprova se alguma reserva ficar presa em
// PENDING ou se o mapa de assentos não bater com as reservas.
import exec from 'k6/execution';
import { Counter } from 'k6/metrics';
import {
  createEvent,
  finalStateProblems,
  reserve,
  seatIdAt,
  uniqueKey,
  useContractStatuses,
  violation,
} from './lib/api.js';

const ROWS = 10;
const SEATS_PER_ROW = 50;

const violations = new Counter('violacoes');
const createFailures = new Counter('falhas_ao_criar_reserva');

export const options = {
  scenarios: {
    reservas: {
      executor: 'constant-arrival-rate',
      rate: 5,
      timeUnit: '1s',
      duration: '30s',
      preAllocatedVUs: 10,
      maxVUs: 50,
    },
  },
  thresholds: {
    violacoes: ['count==0'],
    falhas_ao_criar_reserva: ['count==0'],
  },
  setupTimeout: '1m',
  teardownTimeout: '5m',
};

useContractStatuses();

export function setup() {
  violations.add(0);
  createFailures.add(0);
  return { eventId: createEvent('chaos', ROWS, SEATS_PER_ROW).id };
}

export default function (data) {
  const index = exec.scenario.iterationInTest;
  if (2 * index + 1 >= ROWS * SEATS_PER_ROW) return;

  const seatIds = [seatIdAt(2 * index, SEATS_PER_ROW), seatIdAt(2 * index + 1, SEATS_PER_ROW)];
  const res = reserve(data.eventId, seatIds, uniqueKey('chaos'));
  if (res.status !== 201) {
    createFailures.add(1);
    console.error(`reserva de assentos livres retornou ${res.status} (esperado 201): ${String(res.body).slice(0, 200)}`);
  }
}

export function teardown(data) {
  for (const problem of finalStateProblems(data.eventId, 150)) violation(violations, problem);
}
