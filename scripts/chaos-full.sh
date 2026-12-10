#!/usr/bin/env bash
# Teste de caos: reservas concorrentes pelo nginx enquanto um worker e uma
# API são derrubados com docker kill. Depois verifica no Mongo:
#   - nenhuma reserva do evento em PENDING;
#   - available + held + sold == total e held == 0;
#   - contadores iguais à contagem real dos assentos;
#   - nenhum assento vendido duas vezes (e todo SOLD pertence a uma
#     reserva CONFIRMED que o contém).
# Sai com 0 se tudo passar, 1 se algo falhar.
#
# Pré-requisito: docker compose up -d --build --scale api=3 --scale worker=2
# Uso: scripts/chaos-full.sh   (variáveis opcionais abaixo)
# Complementa o scripts/chaos.sh do desafio (só derruba um worker, via k6):
# este também derruba uma API e confere venda dupla e contadores no Mongo.
set -uo pipefail

BASE_URL="${BASE_URL:-http://localhost:8080}"
REQUESTS="${REQUESTS:-100}"       # reservas disparadas
CONCURRENCY="${CONCURRENCY:-10}"  # requisições simultâneas
WAIT_SECONDS="${WAIT_SECONDS:-120}" # espera máxima pela convergência
ROWS=10
SEATS_PER_ROW=10                  # 100 assentos: as reservas disputam assentos

cd "$(dirname "$0")/.."
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

log() { printf '[chaos] %s\n' "$*"; }
fail() { printf '[chaos] ERRO: %s\n' "$*" >&2; exit 1; }

mongo_eval() {
  docker compose exec -T mongo mongosh --quiet reserva --eval "$1"
}

# --- 1. pré-condições -------------------------------------------------------
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE_URL/health/ready")
[ "$code" = 200 ] || fail "API não está pronta em $BASE_URL (HTTP $code). Suba o compose antes."
WORKER=$(docker compose ps -q worker | head -n 1)
API=$(docker compose ps -q api | head -n 1)
[ -n "$WORKER" ] && [ -n "$API" ] || fail "contêineres api/worker não encontrados."

# --- 2. evento ---------------------------------------------------------------
EVENT=$(curl -s -X POST "$BASE_URL/events" -H 'content-type: application/json' \
  -d "{\"name\":\"Caos $(date +%s)\",\"startsAt\":\"2030-01-01T20:00:00Z\",\"rows\":$ROWS,\"seatsPerRow\":$SEATS_PER_ROW}" \
  | sed -n 's/.*"id":"\([0-9a-f]\{24\}\)".*/\1/p')
[ -n "$EVENT" ] || fail "não foi possível criar o evento."
log "evento $EVENT ($((ROWS * SEATS_PER_ROW)) assentos), $REQUESTS reservas, $CONCURRENCY simultâneas"

# --- 3. carga em segundo plano -----------------------------------------------
# Cada linha: chave assento1 assento2 (1 ou 2 assentos aleatórios, com disputa).
letters=(A B C D E F G H I J)
for i in $(seq 1 "$REQUESTS"); do
  s1="${letters[RANDOM % ROWS]}$((RANDOM % SEATS_PER_ROW + 1))"
  s2="${letters[RANDOM % ROWS]}$((RANDOM % SEATS_PER_ROW + 1))"
  # Sem espaço no fim da linha: o xargs -L emenda linhas terminadas em espaço.
  if [ $((RANDOM % 2)) -eq 0 ] || [ "$s1" = "$s2" ]; then
    echo "chaos-$EVENT-$i $s1"
  else
    echo "chaos-$EVENT-$i $s1 $s2"
  fi
done > "$TMP/requests"

reserve() {
  local key=$1 s1=$2 s2=${3:-} body
  if [ -n "$s2" ]; then body="{\"seatIds\":[\"$s1\",\"$s2\"]}"; else body="{\"seatIds\":[\"$s1\"]}"; fi
  curl -s -o /dev/null -w '%{http_code}\n' --max-time 15 \
    -X POST "$BASE_URL/events/$EVENT/reservations" \
    -H 'content-type: application/json' -H "Idempotency-Key: $key" -d "$body"
  sleep 0.05 # espalha a carga para as quedas acontecerem no meio dela
}
export -f reserve
export BASE_URL EVENT

xargs -P "$CONCURRENCY" -L 1 bash -c 'reserve "$@"' _ < "$TMP/requests" > "$TMP/codes" &
LOAD=$!

# --- 4. caos durante a carga --------------------------------------------------
sleep 1
log "docker kill worker ${WORKER:0:12}"
docker kill "$WORKER" > /dev/null
sleep 1
log "docker kill api ${API:0:12}"
docker kill "$API" > /dev/null

wait "$LOAD"
log "carga terminou; subindo os contêineres derrubados"
docker start "$WORKER" "$API" > /dev/null

summary_codes=$(sort "$TMP/codes" | uniq -c | awk '{printf "%s×%s ", $1, $2}')
log "respostas HTTP: $summary_codes"

# --- 5. convergência e verificação ---------------------------------------------
read -r -d '' CHECK <<EOF
const ev = ObjectId('$EVENT');
const doc = db.event_seats.findOne({ _id: ev });
const c = doc.counters;
const real = { AVAILABLE: 0, HELD: 0, SOLD: 0 };
for (const s of Object.values(doc.seats)) real[s.status]++;
const pending = db.reservations.countDocuments({ eventId: ev, status: 'PENDING' });
const confirmed = db.reservations.find({ eventId: ev, status: 'CONFIRMED' }, { seatIds: 1 }).toArray();
const owner = {}; let dup = 0;
for (const r of confirmed) for (const s of r.seatIds) { if (owner[s]) dup++; owner[s] = r._id.toHexString(); }
let badSold = 0;
for (const [id, s] of Object.entries(doc.seats))
  if (s.status === 'SOLD' && owner[id] !== s.reservationId) badSold++;
const byStatus = {};
db.reservations.aggregate([{ \$match: { eventId: ev } }, { \$group: { _id: '\$status', n: { \$sum: 1 } } }])
  .forEach((g) => { byStatus[g._id] = g.n; });
print([pending, c.total, c.available, c.held, c.sold, real.AVAILABLE, real.HELD, real.SOLD, dup, badSold,
  byStatus.CONFIRMED || 0, byStatus.CANCELLED || 0].join(' '));
EOF

deadline=$((SECONDS + WAIT_SECONDS))
while :; do
  read -r pending total available held sold rAvail rHeld rSold dup badSold nConf nCanc \
    <<< "$(mongo_eval "$CHECK" | tail -n 1)"
  if [ "${pending:-x}" = 0 ] && [ "${held:-x}" = 0 ]; then break; fi
  if [ "$SECONDS" -ge "$deadline" ]; then break; fi
  sleep 3
done
elapsed=$((SECONDS - (deadline - WAIT_SECONDS)))

ok=1
check() { if eval "$2"; then printf '  ok    %s\n' "$1"; else printf '  FALHA %s\n' "$1"; ok=0; fi; }

log "verificação após ${elapsed}s (reservas: $nConf CONFIRMED, $nCanc CANCELLED, $pending PENDING)"
check "nenhuma reserva PENDING ($pending)"            '[ "$pending" -eq 0 ]'
check "available+held+sold == total ($available+$held+$sold == $total)" \
  '[ $((available + held + sold)) -eq "$total" ]'
check "held == 0 ($held)"                              '[ "$held" -eq 0 ]'
check "contadores == contagem real ($rAvail/$rHeld/$rSold)" \
  '[ "$rAvail" -eq "$available" ] && [ "$rHeld" -eq "$held" ] && [ "$rSold" -eq "$sold" ]'
check "nenhum assento em duas reservas CONFIRMED ($dup)" '[ "$dup" -eq 0 ]'
check "todo SOLD pertence à sua reserva CONFIRMED ($badSold)" '[ "$badSold" -eq 0 ]'

if [ "$ok" = 1 ]; then log "PASSOU"; exit 0; else log "FALHOU"; exit 1; fi
