# Shared Docker container ownership guards for test/drill scripts.
# Source this file after the caller has selected its container names.
# This helper has no Docker side effects when sourced.
DRILL_OWNED_DOCKER_CONTAINER_IDS=()
DRILL_OWNED_DOCKER_CONTAINER_COUNT=0

drill_assert_container_name_available() {
  local name="$1"
  if docker container inspect "$name" >/dev/null 2>&1; then
    printf '[FAIL] refusing to overwrite pre-existing Docker container: %s\n' "$name" >&2
    return 1
  fi
  return 0
}

drill_mark_container_created() {
  local name="$1" container_id="$2"
  if [ -z "$container_id" ]; then
    printf '[FAIL] docker run returned an empty container ID for: %s\n' "$name" >&2
    return 1
  fi
  # Keep immutable IDs, not names. A later container may reuse the name after
  # this run's container is deleted; cleanup must never remove that replacement.
  DRILL_OWNED_DOCKER_CONTAINER_IDS[$DRILL_OWNED_DOCKER_CONTAINER_COUNT]="$container_id"
  DRILL_OWNED_DOCKER_CONTAINER_COUNT=$((DRILL_OWNED_DOCKER_CONTAINER_COUNT + 1))
}

drill_cleanup_owned_containers() {
  local container_id index
  for ((index=0; index<DRILL_OWNED_DOCKER_CONTAINER_COUNT; index++)); do
    container_id="${DRILL_OWNED_DOCKER_CONTAINER_IDS[$index]}"
    docker rm -f "$container_id" >/dev/null 2>&1 || true
  done
  DRILL_OWNED_DOCKER_CONTAINER_IDS=()
  DRILL_OWNED_DOCKER_CONTAINER_COUNT=0
}
