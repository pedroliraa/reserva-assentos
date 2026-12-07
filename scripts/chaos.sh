#!/usr/bin/env bash
# Cenário de queda do worker.
#   1. Roda k6/chaos.js, que cria reservas por 30s e, no fim, espera todas terminarem.
#   2. Depois de KILL_AFTER segundos, derruba (SIGKILL) um container do serviço "worker".
#   3. Depois de RESTART_AFTER segundos, religa esse mesmo container.
# O k6 reprova se alguma reserva ficar presa em PENDING ou se os assentos não baterem.
#
# Uso, na raiz do seu repositório (onde está o compose.yaml) e com a stack de pé:
#   ./scripts/chaos.sh
# Variáveis opcionais: BASE_URL, KILL_AFTER (padrão 12), RESTART_AFTER (padrão 10), K6_IMAGE.
set -uo pipefail

K6_DIR="$(cd "$(dirname "$0")/../k6" && pwd)"
KILL_AFTER="${KILL_AFTER:-12}"
RESTART_AFTER="${RESTART_AFTER:-10}"
K6_IMAGE="${K6_IMAGE:-grafana/k6:2.4.0}"

if [ "$(uname -s)" = "Linux" ]; then
  NETWORK_ARGS=(--network host)
  BASE_URL="${BASE_URL:-http://localhost:8080}"
else
  NETWORK_ARGS=()
  BASE_URL="${BASE_URL:-http://host.docker.internal:8080}"
fi

docker run --rm ${NETWORK_ARGS[@]+"${NETWORK_ARGS[@]}"} -e BASE_URL="$BASE_URL" -v "$K6_DIR:/scripts:ro" "$K6_IMAGE" run /scripts/chaos.js &
K6_PID=$!

sleep "$KILL_AFTER"
VICTIM="$(docker compose ps -q worker | head -n 1)"
if [ -z "$VICTIM" ]; then
  echo "chaos: nenhum container do serviço 'worker' em execução (rode na pasta do compose.yaml)" >&2
  wait "$K6_PID"
  exit 1
fi

echo "chaos: derrubando o worker ${VICTIM:0:12} (SIGKILL)"
docker kill "$VICTIM" >/dev/null
sleep "$RESTART_AFTER"
echo "chaos: religando o worker ${VICTIM:0:12}"
docker start "$VICTIM" >/dev/null

wait "$K6_PID"
