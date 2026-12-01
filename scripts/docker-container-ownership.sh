# Shared Docker container ownership guards for test/drill scripts.
# Source this file after the caller has selected its container names.
# This helper has no Docker side effects when sourced.
DRILL_OWNED_DOCKER_CONTAINER_IDS=()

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
  DRILL_OWNED_DOCKER_CONTAINER_IDS+=("$container_id")
}

drill_cleanup_owned_containers() {
  local container_id
  if [ "${#DRILL_OWNED_DOCKER_CONTAINER_IDS[@]}" -gt 0 ]; then
    for container_id in "${DRILL_OWNED_DOCKER_CONTAINER_IDS[@]}"; do
      docker rm -f "$container_id" >/dev/null 2>&1 || true
    done
  fi
  DRILL_OWNED_DOCKER_CONTAINER_IDS=()
}
