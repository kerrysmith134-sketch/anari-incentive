#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/anari-container-ownership-test.XXXXXX")"
export TMP
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$TMP/bin"
export MOCK_DOCKER_EXISTING="$TMP/existing"
export MOCK_DOCKER_RACE="$TMP/race"
export MOCK_DOCKER_LOG="$TMP/docker.log"
: > "$MOCK_DOCKER_EXISTING"
: > "$MOCK_DOCKER_RACE"
: > "$MOCK_DOCKER_LOG"

cat > "$TMP/bin/docker" <<'DOCKER'
#!/usr/bin/env bash
set -Eeuo pipefail
printf '%s\n' "$*" >> "$MOCK_DOCKER_LOG"

case "${1:-}" in
  container)
    [ "${2:-}" = "inspect" ] || exit 90
    name="${3:?container name required}"
    grep -Fxq "$name" "$MOCK_DOCKER_EXISTING"
    ;;
  run)
    name=""
    while [ "$#" -gt 0 ]; do
      if [ "$1" = "--name" ]; then
        name="${2:?missing --name value}"
        break
      fi
      shift
    done
    [ -n "$name" ] || exit 91
    # Simulate a concurrent actor winning the name after our inspect check.
    if grep -Fxq "$name" "$MOCK_DOCKER_RACE"; then
      printf '%s\n' "$name" >> "$MOCK_DOCKER_EXISTING"
      echo "mock name conflict: $name" >&2
      exit 125
    fi
    if grep -Fxq "$name" "$MOCK_DOCKER_EXISTING"; then
      echo "mock pre-existing name conflict: $name" >&2
      exit 125
    fi
    printf '%s\n' "$name" >> "$MOCK_DOCKER_EXISTING"
    echo "mock-container-id-$name"
    ;;
  rm)
    [ "${2:-}" = "-f" ] || exit 92
    name="${3:?container name required}"
    printf '%s\n' "$name" >> "$TMP/removals.log"
    ;;
  *)
    echo "unexpected docker command: $*" >&2
    exit 99
    ;;
esac
DOCKER
chmod +x "$TMP/bin/docker"
export PATH="$TMP/bin:$PATH"

new_case() {
  : > "$MOCK_DOCKER_EXISTING"
  : > "$MOCK_DOCKER_RACE"
  : > "$MOCK_DOCKER_LOG"
  : > "$TMP/removals.log"
  SRC_CONTAINER="anari-drill-src-test"
  DST_CONTAINER="anari-drill-dst-test"
  source "$ROOT/scripts/docker-container-ownership.sh"
}

assert_no_removals() {
  if [ -s "$TMP/removals.log" ]; then
    echo "unexpected removal(s):" >&2
    cat "$TMP/removals.log" >&2
    exit 1
  fi
}

# A pre-existing source name must fail closed and must not be removed.
new_case
printf '%s\n' "$SRC_CONTAINER" > "$MOCK_DOCKER_EXISTING"
if drill_assert_container_name_available "$SRC_CONTAINER"; then
  echo "pre-existing source container was incorrectly accepted" >&2
  exit 1
fi
drill_cleanup_owned_containers
assert_no_removals

# A pre-existing restore name must also remain untouched.
new_case
printf '%s\n' "$DST_CONTAINER" > "$MOCK_DOCKER_EXISTING"
if drill_assert_container_name_available "$DST_CONTAINER"; then
  echo "pre-existing restore container was incorrectly accepted" >&2
  exit 1
fi
drill_cleanup_owned_containers
assert_no_removals

# Stand-alone PostgreSQL test suites use the same ownership contract.
new_case
PG_TEST_CONTAINER="anari-incentive-pg-test"
printf '%s\\n' "$PG_TEST_CONTAINER" > "$MOCK_DOCKER_EXISTING"
if drill_assert_container_name_available "$PG_TEST_CONTAINER"; then
  echo "pre-existing PG test container was incorrectly accepted" >&2
  exit 1
fi
drill_cleanup_owned_containers
assert_no_removals

new_case
PG_UPGRADE_CONTAINER="anari-incentive-pg-upgrade"
printf '%s\\n' "$PG_UPGRADE_CONTAINER" > "$MOCK_DOCKER_EXISTING"
if drill_assert_container_name_available "$PG_UPGRADE_CONTAINER"; then
  echo "pre-existing PG upgrade container was incorrectly accepted" >&2
  exit 1
fi
drill_cleanup_owned_containers
assert_no_removals

# Simulate a race: inspect says free, another actor claims the name, docker run
# fails. Because this process never received a successful run result, cleanup
# must not remove the concurrent actor's container.
new_case
PG_UPGRADE_CONTAINER="anari-incentive-pg-upgrade"
drill_assert_container_name_available "$PG_UPGRADE_CONTAINER"
printf '%s\n' "$PG_UPGRADE_CONTAINER" > "$MOCK_DOCKER_RACE"
if docker run -d --name "$PG_UPGRADE_CONTAINER" postgres:16 >/dev/null 2>&1; then
  echo "race simulation unexpectedly created a container" >&2
  exit 1
fi
drill_cleanup_owned_containers
assert_no_removals

# Successful source/restore containers are owned and are the only names
# cleanup may remove.
new_case
PG_TEST_CONTAINER="anari-incentive-pg-test"
PG_UPGRADE_CONTAINER="anari-incentive-pg-upgrade"
for name in "$SRC_CONTAINER" "$DST_CONTAINER" "$PG_TEST_CONTAINER" "$PG_UPGRADE_CONTAINER"; do
  drill_assert_container_name_available "$name"
  container_id="$(docker run -d --name "$name" postgres:16)"
  drill_mark_container_created "$name" "$container_id"
done
drill_cleanup_owned_containers
for name in "$SRC_CONTAINER" "$DST_CONTAINER" "$PG_TEST_CONTAINER" "$PG_UPGRADE_CONTAINER"; do
  grep -Fxq "mock-container-id-$name" "$TMP/removals.log"
  ! grep -Fxq "$name" "$TMP/removals.log"
done
[ "$(wc -l < "$TMP/removals.log" | tr -d ' ')" = "4" ]

echo "Docker container ownership contract OK"
