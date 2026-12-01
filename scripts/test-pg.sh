#!/usr/bin/env bash
set -euo pipefail
RUN_SUFFIX="$(date +%s)-$RANDOM-$RANDOM"
CONTAINER="${CONTAINER:-anari-incentive-pg-test-$RUN_SUFFIX}"
PORT="${PORT:-$((55000 + RANDOM % 1000))}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$ROOT/scripts/docker-container-ownership.sh"

cleanup() { drill_cleanup_owned_containers; }
trap cleanup EXIT

drill_assert_container_name_available "$CONTAINER"
if ! CONTAINER_ID="$(docker run -d --name "$CONTAINER" \
  -e POSTGRES_USER=anari \
  -e POSTGRES_PASSWORD=anari \
  -e POSTGRES_DB=anari_incentive \
  -p "${PORT}:5432" \
  postgres:16-alpine)"; then
  echo "failed to start PostgreSQL test container $CONTAINER" >&2
  exit 1
fi
drill_mark_container_created "$CONTAINER" "$CONTAINER_ID"
for _ in $(seq 1 60); do
  docker exec "$CONTAINER" psql -U anari -d anari_incentive -c 'select 1' >/dev/null 2>&1 && break
  sleep 1
done
docker exec "$CONTAINER" psql -U anari -d anari_incentive -c 'select 1' >/dev/null
MIGRATION_URL="postgres://anari:anari@localhost:${PORT}/anari_incentive"
DATABASE_URL="$MIGRATION_URL" npm run db:migrate
# AUD-018：活动库 RLS 质量检查（FORCE RLS / 宽策略 / BYPASSRLS 角色属性）。
DATABASE_URL="$MIGRATION_URL" npx tsx scripts/migration-manifest.ts --check
# Simulate a pre-existing but over-privileged app role. The seed must repair
# role attributes (including SUPERUSER/BYPASSRLS) without changing its password.
docker exec "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 -c \
  "CREATE ROLE anari_app LOGIN INHERIT SUPERUSER CREATEDB CREATEROLE REPLICATION BYPASSRLS PASSWORD 'anari_app'"
DATABASE_URL="$MIGRATION_URL" npm run db:seed
APP_ROLE_FLAGS="$(docker exec "$CONTAINER" psql -U anari -d anari_incentive -qAt -v ON_ERROR_STOP=1 -c \
  "SELECT CASE WHEN NOT rolsuper AND rolinherit AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls THEN 'SAFE' ELSE 'UNSAFE' END FROM pg_roles WHERE rolname='anari_app'")"
if [ "$APP_ROLE_FLAGS" != "SAFE" ]; then
  echo "anari_app role privilege hardening failed: ${APP_ROLE_FLAGS:-missing role}" >&2
  exit 1
fi
echo "anari_app role privilege hardening OK"
DATABASE_URL="postgres://anari_app:anari_app@localhost:${PORT}/anari_incentive" \
  CI=1 npx vitest run apps/api/src/__tests__/pg-store.test.ts \
    apps/api/src/__tests__/store-contract.test.ts \
    apps/api/src/__tests__/integration-pg-contract.test.ts \
    apps/api/src/__tests__/shadow-e2e-pg.test.ts < /dev/null
