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
# The development bootstrap switch must itself be rejected outside NODE_ENV=development.
if NODE_ENV=production ALLOW_DEV_APP_ROLE_BOOTSTRAP=true DATABASE_URL="$MIGRATION_URL" npm run db:seed >"$ROOT/.seed-role-bootstrap-rejected.log" 2>&1; then
  echo "production seed unexpectedly accepted the development bootstrap switch" >&2
  cat "$ROOT/.seed-role-bootstrap-rejected.log" >&2
  rm -f "$ROOT/.seed-role-bootstrap-rejected.log"
  exit 1
fi
if ! grep -q "allowed only when NODE_ENV=development" "$ROOT/.seed-role-bootstrap-rejected.log"; then
  echo "seed rejected the production bootstrap switch for an unexpected reason" >&2
  cat "$ROOT/.seed-role-bootstrap-rejected.log" >&2
  rm -f "$ROOT/.seed-role-bootstrap-rejected.log"
  exit 1
fi
rm -f "$ROOT/.seed-role-bootstrap-rejected.log"
echo "production seed rejected ALLOW_DEV_APP_ROLE_BOOTSTRAP=true"

# The runner must refuse a missing app role in production (no implicit default password).
if SEED_MODE=verify-only NODE_ENV=production DATABASE_URL="$MIGRATION_URL" npm run db:seed >"$ROOT/.seed-role-missing.log" 2>&1; then
  echo "production seed unexpectedly accepted a missing anari_app role" >&2
  cat "$ROOT/.seed-role-missing.log" >&2
  rm -f "$ROOT/.seed-role-missing.log"
  exit 1
fi
if ! grep -q "anari_app role is missing" "$ROOT/.seed-role-missing.log"; then
  echo "seed failed for an unexpected reason while checking a missing role" >&2
  cat "$ROOT/.seed-role-missing.log" >&2
  rm -f "$ROOT/.seed-role-missing.log"
  exit 1
fi
rm -f "$ROOT/.seed-role-missing.log"
ROLE_COUNT="$(docker exec "$CONTAINER" psql -U anari -d anari_incentive -qAt -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM pg_roles WHERE rolname='anari_app'")"
if [ "$ROLE_COUNT" != "0" ]; then
  echo "seed created an app role despite the production missing-role guard" >&2
  exit 1
fi
echo "production seed rejected missing anari_app without creating a default-password role"

# A safe pre-provisioned app role plus verify-only mode must not create demo rows.
docker exec "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 -c \
  "CREATE ROLE anari_app LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'anari_app'"
SEED_MODE=verify-only NODE_ENV=production DATABASE_URL="$MIGRATION_URL" npm run db:seed
DEMO_TENANTS="$(docker exec "$CONTAINER" psql -U anari -d anari_incentive -qAt -v ON_ERROR_STOP=1 -c \
  "SELECT count(*) FROM tenants WHERE slug='anari-energy-demo'")"
METRIC_ROWS="$(docker exec "$CONTAINER" psql -U anari -d anari_incentive -qAt -v ON_ERROR_STOP=1 -c \
  "SELECT count(*) FROM metric_definitions")"
if [ "$DEMO_TENANTS" != "0" ] || [ "$METRIC_ROWS" != "0" ]; then
  echo "production verify-only seed mutated demo/business rows (demo_tenants=$DEMO_TENANTS metric_rows=$METRIC_ROWS)" >&2
  exit 1
fi
echo "production verify-only validated anari_app without creating demo tenant or metric definitions"
RUNTIME_ACL="$(docker exec "$CONTAINER" psql -U anari -d anari_incentive -qAt -v ON_ERROR_STOP=1 -c \
  "SELECT CASE WHEN has_schema_privilege('anari_app','public','USAGE') AND has_table_privilege('anari_app','public.people','SELECT') AND has_table_privilege('anari_app','public.people','INSERT') AND has_table_privilege('anari_app','public.people','UPDATE') AND has_table_privilege('anari_app','public.people','DELETE') THEN 'SAFE' ELSE 'MISSING' END")"
if [ "$RUNTIME_ACL" != "SAFE" ]; then
  echo "production verify-only did not provision required least-privilege runtime ACLs" >&2
  exit 1
fi
docker exec "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 -c \
  "CREATE TABLE public.seed_default_privilege_probe (id integer PRIMARY KEY)"
FUTURE_TABLE_ACL="$(docker exec "$CONTAINER" psql -U anari -d anari_incentive -qAt -v ON_ERROR_STOP=1 -c \
  "SELECT CASE WHEN has_table_privilege('anari_app','public.seed_default_privilege_probe','SELECT') AND has_table_privilege('anari_app','public.seed_default_privilege_probe','INSERT') THEN 'SAFE' ELSE 'MISSING' END")"
docker exec "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 -c \
  "DROP TABLE public.seed_default_privilege_probe"
if [ "$FUTURE_TABLE_ACL" != "SAFE" ]; then
  echo "migrator-owner default privileges were not applied to a newly created table" >&2
  exit 1
fi
echo "production verify-only provisioned current and future runtime table ACLs"
docker exec "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 -c \
  "DROP OWNED BY anari_app; DROP ROLE anari_app"

# Local development bootstrap is permitted only through an explicit opt-in.
SEED_MODE=demo ALLOW_DEV_APP_ROLE_BOOTSTRAP=true NODE_ENV=development DATABASE_URL="$MIGRATION_URL" npm run db:seed
APP_ROLE_FLAGS="$(docker exec "$CONTAINER" psql -U anari -d anari_incentive -qAt -v ON_ERROR_STOP=1 -c \
  "SELECT CASE WHEN NOT r.rolsuper AND r.rolcanlogin AND r.rolinherit AND NOT r.rolcreatedb AND NOT r.rolcreaterole AND NOT r.rolreplication AND NOT r.rolbypassrls AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid) AND NOT EXISTS (SELECT 1 FROM pg_db_role_setting s CROSS JOIN LATERAL unnest(s.setconfig) AS setting WHERE s.setrole=r.oid AND (setting LIKE 'app.platform_admin=%' OR setting LIKE 'app.tenant_id=%')) THEN 'SAFE' ELSE 'UNSAFE' END FROM pg_roles r WHERE r.rolname='anari_app'")"
if [ "$APP_ROLE_FLAGS" != "SAFE" ]; then
  echo "explicit development app-role bootstrap produced unsafe attributes: ${APP_ROLE_FLAGS:-missing role}" >&2
  exit 1
fi
echo "explicit development app-role bootstrap created a least-privilege role"
docker exec "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 -c \
  "DROP OWNED BY anari_app; DROP ROLE anari_app"

# A safe role must still be rejected when database-level RLS context defaults
# are inherited by every new pooled connection. Verify both the runner and
# direct SQL seed guard fail before any seed mutation.
docker exec "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 -c \
  "CREATE ROLE anari_app LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'anari_app'"
docker exec "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 -c \
  "ALTER DATABASE anari_incentive SET app.platform_admin = 'on'"
if SEED_MODE=verify-only NODE_ENV=production DATABASE_URL="$MIGRATION_URL" npm run db:seed >"$ROOT/.seed-db-guc-rejection.log" 2>&1; then
  echo "seed unexpectedly accepted a database-level RLS elevation default" >&2
  cat "$ROOT/.seed-db-guc-rejection.log" >&2
  rm -f "$ROOT/.seed-db-guc-rejection.log"
  exit 1
fi
if ! grep -q "persistent app.platform_admin/app.tenant_id defaults" "$ROOT/.seed-db-guc-rejection.log"; then
  echo "runner rejected a database-level GUC for an unexpected reason" >&2
  cat "$ROOT/.seed-db-guc-rejection.log" >&2
  rm -f "$ROOT/.seed-db-guc-rejection.log"
  exit 1
fi
rm -f "$ROOT/.seed-db-guc-rejection.log"
# Direct execution of demo SQL must also fail without the session opt-in.
if docker exec -i "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 \
  < "$ROOT/db/seed/001_demo.sql" >"$ROOT/.seed-sql-opt-in-rejection.log" 2>&1; then
  echo "direct demo SQL unexpectedly ran without app.seed_mode=demo" >&2
  cat "$ROOT/.seed-sql-opt-in-rejection.log" >&2
  rm -f "$ROOT/.seed-sql-opt-in-rejection.log"
  exit 1
fi
if ! grep -q "DEMO_SEED_REQUIRES_EXPLICIT_APP_SEED_MODE" "$ROOT/.seed-sql-opt-in-rejection.log"; then
  echo "direct demo SQL failed without opt-in for an unexpected reason" >&2
  cat "$ROOT/.seed-sql-opt-in-rejection.log" >&2
  rm -f "$ROOT/.seed-sql-opt-in-rejection.log"
  exit 1
fi
rm -f "$ROOT/.seed-sql-opt-in-rejection.log"
if { printf '%s\n' "SET app.seed_mode = 'demo';"; cat "$ROOT/db/seed/001_demo.sql"; } | \
  docker exec -i "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 \
  >"$ROOT/.seed-sql-db-guc-rejection.log" 2>&1; then
  echo "direct SQL seed unexpectedly accepted a database-level RLS elevation default" >&2
  cat "$ROOT/.seed-sql-db-guc-rejection.log" >&2
  rm -f "$ROOT/.seed-sql-db-guc-rejection.log"
  exit 1
fi
if ! grep -q "must not inherit persistent app.platform_admin/app.tenant_id defaults" "$ROOT/.seed-sql-db-guc-rejection.log"; then
  echo "direct SQL seed rejected a database-level GUC for an unexpected reason" >&2
  cat "$ROOT/.seed-sql-db-guc-rejection.log" >&2
  rm -f "$ROOT/.seed-sql-db-guc-rejection.log"
  exit 1
fi
rm -f "$ROOT/.seed-sql-db-guc-rejection.log"
docker exec "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 -c \
  "ALTER DATABASE anari_incentive RESET app.platform_admin; DROP OWNED BY anari_app; DROP ROLE anari_app"
echo "database-level RLS context defaults were rejected by runner and direct SQL seed"

# Simulate a pre-existing but over-privileged app role. The seed must reject
# it; only the separate DBA step below may repair SUPERUSER/BYPASSRLS attributes.
docker exec "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 -c \
  "CREATE ROLE anari_app LOGIN INHERIT SUPERUSER CREATEDB CREATEROLE REPLICATION BYPASSRLS PASSWORD 'anari_app'"
docker exec "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 -c \
  "ALTER ROLE anari_app SET app.platform_admin = 'on'; ALTER ROLE anari_app SET app.tenant_id = '00000000-0000-4000-8000-0000000000ff'"
if SEED_MODE=verify-only NODE_ENV=production DATABASE_URL="$MIGRATION_URL" npm run db:seed >"$ROOT/.seed-role-rejection.log" 2>&1; then
  echo "seed unexpectedly accepted an over-privileged anari_app role" >&2
  cat "$ROOT/.seed-role-rejection.log" >&2
  rm -f "$ROOT/.seed-role-rejection.log"
  exit 1
fi
if ! grep -q "anari_app must be LOGIN INHERIT" "$ROOT/.seed-role-rejection.log"; then
  echo "seed failed for an unexpected reason while checking anari_app" >&2
  cat "$ROOT/.seed-role-rejection.log" >&2
  rm -f "$ROOT/.seed-role-rejection.log"
  exit 1
fi
rm -f "$ROOT/.seed-role-rejection.log"
echo "unsafe anari_app role was rejected as expected"

# The DBA path, not the migrator seed, repairs the role and removes persistent
# role defaults. The production seed then accepts the explicitly safe role.
docker exec "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 -c \
  "ALTER ROLE anari_app WITH LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; ALTER ROLE anari_app RESET app.platform_admin; ALTER ROLE anari_app RESET app.tenant_id"
SEED_MODE=verify-only NODE_ENV=production DATABASE_URL="$MIGRATION_URL" npm run db:seed
APP_ROLE_FLAGS="$(docker exec "$CONTAINER" psql -U anari -d anari_incentive -qAt -v ON_ERROR_STOP=1 -c \
  "SELECT CASE WHEN NOT r.rolsuper AND r.rolcanlogin AND r.rolinherit AND NOT r.rolcreatedb AND NOT r.rolcreaterole AND NOT r.rolreplication AND NOT r.rolbypassrls AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid) AND NOT EXISTS (SELECT 1 FROM pg_db_role_setting s CROSS JOIN LATERAL unnest(s.setconfig) AS setting WHERE s.setrole=r.oid AND (setting LIKE 'app.platform_admin=%' OR setting LIKE 'app.tenant_id=%')) THEN 'SAFE' ELSE 'UNSAFE' END FROM pg_roles r WHERE r.rolname='anari_app'")"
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
