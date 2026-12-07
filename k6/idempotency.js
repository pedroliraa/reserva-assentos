// Reenvios com a mesma Idempotency-Key.
//   Sequencial: a mesma requisição reenviada devolve 201 com a mesma reserva.
//   Paralelo: 30 clientes enviam ao mesmo tempo a mesma requisição (mesma chave,
//   mesmos assentos) para 5 chaves diferentes. Cada chave pode gerar no máximo
//   uma reserva; as respostas aceitas são 201 com essa reserva ou
//   409 IDEMPOTENCY_KEY_IN_PROGRESS.
import http from 'k6/http';
import { sleep } from 'k6';
import { Counter } from 'k6/metrics';
import {
  body,
  contractCheck,
  createEvent,
  errorCode,
  finalStateProblems,
  heldSeatsProblem,
  reservationRequest,
  reserve,
  uniqueKey,
  useContractStatuses,
  violation,
} from './lib/api.js';

const ROUNDS = 5;

const sequentialViolations = new Counter('idem_sequencial_violacoes');
const parallelViolations = new Counter('idem_paralelo_violacoes');
const violations = new Counter('violacoes');
const inProgress = new Counter('idem_em_processamento');

export const options = {
  scenarios: {
    reenvios: { executor: 'per-vu-iterations', vus: 30, iterations: 1, maxDuration: '2m' },
  },
  thresholds: {
    idem_sequencial_violacoes: ['count==0'],
    idem_paralelo_violacoes: ['count==0'],
    violacoes: ['count==0'],
  },
  setupTimeout: '1m',
  teardownTimeout: '4m',
};

useContractStatuses();

function sequentialChecks(eventId) {
  const key = uniqueKey('seq');
  const first = reserve(eventId, ['A1', 'A2'], key);
  if (first.status !== 201) {
    violation(sequentialViolations, `primeira reserva com Idempotency-Key retornou ${first.status}: ${first.body}`);
    return;
  }
  const reservation = body(first);

  for (let i = 0; i < 3; i++) {
    sleep(0.2);
    const replay = reserve(eventId, ['A1', 'A2'], key);
    const replayed = body(replay);
    if (replay.status !== 201 || !replayed || replayed.id !== reservation.id) {
      violation(sequentialViolations,
        `reenvio ${i + 1} com a mesma chave deveria retornar 201 com a reserva ${reservation.id}, retornou ${replay.status}: ${replay.body}`);
    }
  }

  const reused = reserve(eventId, ['A3'], key);
  contractCheck('mesma chave com corpo diferente retorna 422 IDEMPOTENCY_KEY_REUSED',
    reused.status === 422 && errorCode(reused) === 'IDEMPOTENCY_KEY_REUSED', `status ${reused.status}: ${reused.body}`);

  const withoutKey = reserve(eventId, ['A4'], undefined);
  contractCheck('reserva sem Idempotency-Key retorna 400', withoutKey.status === 400, `status ${withoutKey.status}: ${withoutKey.body}`);
}

export function setup() {
  sequentialViolations.add(0);
  parallelViolations.add(0);
  violations.add(0);

  const event = createEvent('idempotencia', 2, 20);
  sequentialChecks(event.id);

  const rounds = [];
  for (let r = 0; r < ROUNDS; r++) {
    rounds.push({ key: uniqueKey(`par${r}`), seatIds: [`B${2 * r + 1}`, `B${2 * r + 2}`] });
  }
  return { eventId: event.id, rounds };
}

export default function (data) {
  const responses = http.batch(data.rounds.map((r) => reservationRequest(data.eventId, r.seatIds, r.key)));

  responses.forEach((res, i) => {
    const round = data.rounds[i];
    if (res.status === 201) {
      const reservation = body(res);
      if (!reservation || !reservation.id) {
        violation(parallelViolations, `201 sem o id da reserva: ${res.body}`);
        return;
      }
      const problem = heldSeatsProblem({ id: reservation.id, eventId: data.eventId, seatIds: round.seatIds });
      if (problem) violation(parallelViolations, `chave ${round.key}: mais de uma reserva para a mesma chave? ${problem}`);
    } else if (res.status === 409 && errorCode(res) === 'IDEMPOTENCY_KEY_IN_PROGRESS') {
      inProgress.add(1);
    } else {
      violation(parallelViolations,
        `chave ${round.key}: reenvio simultâneo retornou ${res.status} ${errorCode(res) || ''} (esperado 201 ou 409 IDEMPOTENCY_KEY_IN_PROGRESS)`);
    }
  });
}

export function teardown(data) {
  for (const round of data.rounds) {
    const replay = reserve(data.eventId, round.seatIds, round.key);
    const reservation = body(replay);
    if (replay.status !== 201 || !reservation || !reservation.id) {
      violation(parallelViolations, `chave ${round.key}: reenvio depois da rajada deveria retornar 201, retornou ${replay.status}: ${replay.body}`);
      continue;
    }
    const problem = heldSeatsProblem({ id: reservation.id, eventId: data.eventId, seatIds: round.seatIds });
    if (problem) violation(parallelViolations, `chave ${round.key}: ${problem}`);
  }

  for (const problem of finalStateProblems(data.eventId, 120)) violation(violations, problem);
}
