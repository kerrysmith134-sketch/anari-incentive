#!/usr/bin/env bash
# Smoke-test the production runtime image, which intentionally contains no npm/npx.
set -euo pipefail

if [ "$#" -ne 1 ] || [ -z "$1" ]; then
  echo "usage: $0 <image-reference>" >&2
  exit 2
fi

IMAGE="$1"
RUN_SUFFIX="${GITHUB_RUN_ID:-local}-${RANDOM}-${RANDOM}-$$"
CONTAINER="anari-runtime-smoke-${RUN_SUFFIX}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$ROOT/scripts/docker-container-ownership.sh"

cleanup() {
  local status=$?
  if [ "$status" -ne 0 ] && [ "$DRILL_OWNED_DOCKER_CONTAINER_COUNT" -gt 0 ]; then
    echo "[FAIL] runtime image smoke failed; container logs follow" >&2
    docker logs "$CONTAINER" >&2 || true
  fi
  drill_cleanup_owned_containers
}
trap cleanup EXIT

if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  echo "image is not present locally; pulling $IMAGE"
  docker pull "$IMAGE"
fi

drill_assert_container_name_available "$CONTAINER"
CONTAINER_ID="$(docker run -d --name "$CONTAINER" \
  -e NODE_ENV=development \
  -e STORE=memory \
  -e AUTH_MODE=dev \
  -e PORT=3000 \
  -p 127.0.0.1::3000 \
  "$IMAGE")"
drill_mark_container_created "$CONTAINER" "$CONTAINER_ID"

# The executable must be the project-local runtime dependency, not npm/npx.
docker exec "$CONTAINER" sh -c 'test -x /app/node_modules/.bin/tsx'
if docker exec "$CONTAINER" sh -c 'command -v npm >/dev/null 2>&1 || command -v npx >/dev/null 2>&1'; then
  echo "runtime image unexpectedly contains npm or npx" >&2
  exit 1
fi

PORT_BINDING="$(docker port "$CONTAINER" 3000/tcp | head -n 1)"
HOST_PORT="${PORT_BINDING##*:}"
if ! [[ "$HOST_PORT" =~ ^[0-9]+$ ]]; then
  echo "could not resolve published API port: ${PORT_BINDING:-<empty>}" >&2
  exit 1
fi

HEALTH_URL="http://127.0.0.1:${HOST_PORT}/health"
for attempt in $(seq 1 45); do
  if curl --silent --show-error --fail --max-time 2 "$HEALTH_URL" >/dev/null 2>&1; then
    echo "[PASS] npm-free runtime image started API and returned /health (port $HOST_PORT)"
    exit 0
  fi
  sleep 1
done

echo "runtime image did not become healthy at $HEALTH_URL" >&2
exit 1
