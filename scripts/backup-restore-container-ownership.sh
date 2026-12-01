# Shared ownership guards for scripts/backup-restore-drill.sh.
# This file has no top-level side effects so its behavior can be contract-tested.
: "${SRC_CONTAINER:?SRC_CONTAINER must be set before sourcing container ownership helpers}"
: "${DST_CONTAINER:?DST_CONTAINER must be set before sourcing container ownership helpers}"

SRC_CONTAINER_CREATED=0
DST_CONTAINER_CREATED=0

drill_assert_container_name_available() {
  local name="$1"
  if docker container inspect "$name" >/dev/null 2>&1; then
    printf '[FAIL] refusing to overwrite pre-existing Docker container: %s\n' "$name" >&2
    return 1
  fi
  return 0
}

drill_mark_container_created() {
  local name="$1"
  case "$name" in
    "$SRC_CONTAINER") SRC_CONTAINER_CREATED=1 ;;
    "$DST_CONTAINER") DST_CONTAINER_CREATED=1 ;;
    *)
      printf '[FAIL] refusing to claim unregistered drill container: %s\n' "$name" >&2
      return 1
      ;;
  esac
}

drill_cleanup_owned_containers() {
  if [ "$SRC_CONTAINER_CREATED" = "1" ]; then
    docker rm -f "$SRC_CONTAINER" >/dev/null 2>&1 || true
    SRC_CONTAINER_CREATED=0
  fi
  if [ "$DST_CONTAINER_CREATED" = "1" ]; then
    docker rm -f "$DST_CONTAINER" >/dev/null 2>&1 || true
    DST_CONTAINER_CREATED=0
  fi
}
