// Edições concorrentes do evento.
// 50 clientes leem a mesma versão de 5 eventos e enviam, ao mesmo tempo, um PATCH
// com o mesmo If-Match. Em cada evento, exatamente um PATCH pode vencer (200);
// os demais precisam receber 412.
import http from 'k6/http';
import { Counter } from 'k6/metrics';
import {
  BASE_URL,
  body,
  contractCheck,
  createEvent,
  errorCode,
  getEvent,
  header,
  patchEvent,
  useContractStatuses,
  violation,
} from './lib/api.js';

const ROUNDS = 5;

const wins = new Counter('patch_200');
const conflicts = new Counter('patch_412');
const unexpected = new Counter('patch_status_inesperado');
const violations = new Counter('violacoes');

const thresholds = {
  patch_status_inesperado: ['count==0'],
  violacoes: ['count==0'],
};
for (let i = 0; i < ROUNDS; i++) thresholds[`patch_200{evento:${i}}`] = ['count==1'];

export const options = {
  scenarios: {
    edicoes: { executor: 'per-vu-iterations', vus: 50, iterations: 1, maxDuration: '2m' },
  },
  thresholds,
  setupTimeout: '1m',
};

useContractStatuses();

function readEtag(eventId) {
  const res = getEvent(eventId);
  const etag = header(res, 'ETag');
  contractCheck('GET /events/:id devolve o header ETag', !!etag, `status ${res.status}`);
  const event = body(res);
  return { etag: etag || `"${event && event.version}"`, version: event && event.version };
}

function sequentialChecks() {
  const event = createEvent('sequencial', 1, 1);
  const first = readEtag(event.id);

  const ok = patchEvent(event.id, { name: 'primeira edição' }, first.etag);
  if (ok.status !== 200) {
    violation(violations, `PATCH com o ETag atual deveria retornar 200, retornou ${ok.status}: ${ok.body}`);
    return;
  }
  const updated = body(ok);
  contractCheck('PATCH incrementa version em 1', updated && updated.version === first.version + 1, ok.body);
  contractCheck('PATCH devolve o novo ETag', !!header(ok, 'ETag') && header(ok, 'ETag') !== first.etag, `ETag: ${header(ok, 'ETag')}`);

  const stale = patchEvent(event.id, { name: 'edição com versão velha' }, first.etag);
  if (stale.status !== 412) {
    violation(violations, `PATCH com ETag desatualizado deveria retornar 412, retornou ${stale.status}: ${stale.body}`);
  } else {
    contractCheck('412 usa code VERSION_MISMATCH', errorCode(stale) === 'VERSION_MISMATCH', stale.body);
  }

  const missing = patchEvent(event.id, { name: 'sem If-Match' }, undefined);
  contractCheck('PATCH sem If-Match retorna 428', missing.status === 428, `status ${missing.status}: ${missing.body}`);
}

export function setup() {
  violations.add(0);
  unexpected.add(0);
  for (let i = 0; i < ROUNDS; i++) wins.add(0, { evento: String(i) });

  sequentialChecks();

  const rounds = [];
  for (let i = 0; i < ROUNDS; i++) {
    const event = createEvent(`edicao-${i}`, 1, 1);
    const current = readEtag(event.id);
    rounds.push({ eventId: event.id, etag: current.etag, version: current.version });
  }
  return { rounds };
}

export default function (data) {
  const requests = data.rounds.map((round) => ({
    method: 'PATCH',
    url: `${BASE_URL}/events/${round.eventId}`,
    body: JSON.stringify({ name: `vu-${__VU}` }),
    params: {
      headers: { 'Content-Type': 'application/json', 'If-Match': round.etag },
      tags: { name: 'PATCH /events/:id' },
    },
  }));
  const responses = http.batch(requests);

  responses.forEach((res, i) => {
    const tags = { evento: String(i) };
    if (res.status === 200) wins.add(1, tags);
    else if (res.status === 412) conflicts.add(1, tags);
    else {
      unexpected.add(1, tags);
      console.error(`PATCH concorrente retornou ${res.status} (esperado 200 ou 412): ${String(res.body).slice(0, 200)}`);
    }
  });
}

export function teardown(data) {
  data.rounds.forEach((round, i) => {
    const event = body(getEvent(round.eventId));
    if (event && event.version !== round.version + 1) {
      violation(violations, `evento ${i}: version deveria ser ${round.version + 1} depois de uma única edição vencedora, está ${event.version}`);
    }
  });
}
