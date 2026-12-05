#!/usr/bin/env bash
# NPV2-010 / AUD-018：升级路径实测。
#
# 生产是滚动升级：库中已有上一版基线（默认到 089），新版本再应用增量
# 迁移（090+，含 D-07 和结算来源证明）并保持 schema 不变量。本脚本验证：
#   0) 并发迁移 runner 互斥；失败迁移的 DDL 和 checksum ledger 原子回滚；
#   1) 应用 --until 基线（PREVIOUS_RELEASE，默认 089）；
#   2) 全量应用（幂等：已应用跳过、checksum 必须一致）；
#   3) 活动 RLS 门禁（migration-manifest --check，需 DATABASE_URL）；
#   4) 增量 schema 不变量冒烟（090/091/092、123-133 的表/列/索引/触发器 + FORCE RLS）；
#   5) 在升级后的库上跑 store 契约套件（Memory/PG 双跑中的 PG 侧）。
set -euo pipefail

RUN_SUFFIX="$(date +%s)-$RANDOM-$RANDOM"
CONTAINER="${CONTAINER:-anari-incentive-pg-upgrade-$RUN_SUFFIX}"
PORT="${PORT:-$((56500 + RANDOM % 500))}"
PREVIOUS_RELEASE="${PREVIOUS_RELEASE:-089}"
TEST_WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/anari-migrate-runner.XXXXXX")"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Disposable CI-only HMAC key; production keys are provisioned from the secret manager.
export EQUITY_ARTIFACT_ATTESTATION_KEY="0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
source "$ROOT/scripts/docker-container-ownership.sh"
cleanup() {
  drill_cleanup_owned_containers
  rm -rf "$TEST_WORKDIR"
}
trap cleanup EXIT

drill_assert_container_name_available "$CONTAINER"
if ! CONTAINER_ID="$(docker run -d --name "$CONTAINER" \
  -e POSTGRES_USER=anari \
  -e POSTGRES_PASSWORD=anari \
  -e POSTGRES_DB=anari_incentive \
  -p "${PORT}:5432" \
  postgres:16-alpine)"; then
  echo "failed to start PostgreSQL upgrade test container $CONTAINER" >&2
  exit 1
fi
drill_mark_container_created "$CONTAINER" "$CONTAINER_ID"
for _ in $(seq 1 60); do
  docker exec "$CONTAINER" psql -U anari -d anari_incentive -c 'select 1' >/dev/null 2>&1 && break
  sleep 1
done
docker exec "$CONTAINER" psql -U anari -d anari_incentive -c 'select 1' >/dev/null

MIGRATION_URL="postgres://anari:anari@localhost:${PORT}/anari_incentive"
APP_URL="postgres://anari_app:anari_app@localhost:${PORT}/anari_incentive"

echo "== phase 0: migration runner concurrency + atomicity contract =="
docker exec "$CONTAINER" psql -U anari -d postgres -v ON_ERROR_STOP=1 \
  -c "CREATE DATABASE anari_migration_runner_test" >/dev/null
RUNNER_TEST_URL="postgres://anari:anari@localhost:${PORT}/anari_migration_runner_test"
LOCK_FIXTURES="$TEST_WORKDIR/lock-fixtures"
mkdir -p "$LOCK_FIXTURES"
cat > "$LOCK_FIXTURES/001_lock_probe.sql" <<'SQL'
BEGIN;
SELECT pg_sleep(1.5);
CREATE TABLE migration_runner_lock_probe (id integer PRIMARY KEY);
COMMIT;
SQL

# Two processes start together against a clean schema. Exactly one applies the
# migration; the other must wait for the advisory lock, refresh the ledger and
# skip it rather than racing on CREATE TABLE.
MIGRATIONS_DIR="$LOCK_FIXTURES" DATABASE_URL="$RUNNER_TEST_URL" \
  npx tsx scripts/migrate.ts > "$TEST_WORKDIR/migrate-lock-a.log" 2>&1 &
LOCK_PID_A=$!
MIGRATIONS_DIR="$LOCK_FIXTURES" DATABASE_URL="$RUNNER_TEST_URL" \
  npx tsx scripts/migrate.ts > "$TEST_WORKDIR/migrate-lock-b.log" 2>&1 &
LOCK_PID_B=$!
if ! wait "$LOCK_PID_A"; then
  cat "$TEST_WORKDIR/migrate-lock-a.log"
  cat "$TEST_WORKDIR/migrate-lock-b.log"
  echo "concurrent migration runner A failed" >&2
  exit 1
fi
if ! wait "$LOCK_PID_B"; then
  cat "$TEST_WORKDIR/migrate-lock-a.log"
  cat "$TEST_WORKDIR/migrate-lock-b.log"
  echo "concurrent migration runner B failed" >&2
  exit 1
fi
LOCK_COUNT="$(docker exec "$CONTAINER" psql -U anari -d anari_migration_runner_test -tAc \
  "SELECT count(*) FROM schema_migrations WHERE version='001_lock_probe'")"
LOCK_TABLE="$(docker exec "$CONTAINER" psql -U anari -d anari_migration_runner_test -tAc \
  "SELECT to_regclass('public.migration_runner_lock_probe') IS NOT NULL")"
if [ "$LOCK_COUNT" != "1" ] || [ "$LOCK_TABLE" != "t" ]; then
  echo "advisory-lock test failed (ledger=$LOCK_COUNT table=$LOCK_TABLE)" >&2
  exit 1
fi
echo "migration advisory lock OK: concurrent runners produced one migration row"

# A migration's own BEGIN/COMMIT must be folded into the runner transaction so
# DDL and schema_migrations commit together. The same guarantee applies to
# migrations that do not declare an envelope.
cat > "$LOCK_FIXTURES/002_wrapped_failure.sql" <<'SQL'
BEGIN;
CREATE TABLE migration_wrapped_partial (id integer PRIMARY KEY);
SELECT 1 / 0;
COMMIT;
SQL
set +e
MIGRATIONS_DIR="$LOCK_FIXTURES" DATABASE_URL="$RUNNER_TEST_URL" \
  npx tsx scripts/migrate.ts > "$TEST_WORKDIR/migrate-wrapped-failure.log" 2>&1
WRAPPED_STATUS=$?
set -e
if [ "$WRAPPED_STATUS" -eq 0 ]; then
  cat "$TEST_WORKDIR/migrate-wrapped-failure.log"
  echo "wrapped failing migration unexpectedly succeeded" >&2
  exit 1
fi
WRAPPED_ROWS="$(docker exec "$CONTAINER" psql -U anari -d anari_migration_runner_test -tAc \
  "SELECT count(*) FROM schema_migrations WHERE version='002_wrapped_failure'")"
WRAPPED_TABLE="$(docker exec "$CONTAINER" psql -U anari -d anari_migration_runner_test -tAc \
  "SELECT to_regclass('public.migration_wrapped_partial') IS NOT NULL")"
if [ "$WRAPPED_ROWS" != "0" ] || [ "$WRAPPED_TABLE" != "f" ]; then
  cat "$TEST_WORKDIR/migrate-wrapped-failure.log"
  echo "wrapped migration rollback failed (ledger=$WRAPPED_ROWS table=$WRAPPED_TABLE)" >&2
  exit 1
fi
rm "$LOCK_FIXTURES/002_wrapped_failure.sql"
cat > "$LOCK_FIXTURES/002_unwrapped_failure.sql" <<'SQL'
CREATE TABLE migration_unwrapped_partial (id integer PRIMARY KEY);
SELECT 1 / 0;
SQL
set +e
MIGRATIONS_DIR="$LOCK_FIXTURES" DATABASE_URL="$RUNNER_TEST_URL" \
  npx tsx scripts/migrate.ts > "$TEST_WORKDIR/migrate-unwrapped-failure.log" 2>&1
UNWRAPPED_STATUS=$?
set -e
if [ "$UNWRAPPED_STATUS" -eq 0 ]; then
  cat "$TEST_WORKDIR/migrate-unwrapped-failure.log"
  echo "unwrapped failing migration unexpectedly succeeded" >&2
  exit 1
fi
UNWRAPPED_ROWS="$(docker exec "$CONTAINER" psql -U anari -d anari_migration_runner_test -tAc \
  "SELECT count(*) FROM schema_migrations WHERE version='002_unwrapped_failure'")"
UNWRAPPED_TABLE="$(docker exec "$CONTAINER" psql -U anari -d anari_migration_runner_test -tAc \
  "SELECT to_regclass('public.migration_unwrapped_partial') IS NOT NULL")"
if [ "$UNWRAPPED_ROWS" != "0" ] || [ "$UNWRAPPED_TABLE" != "f" ]; then
  cat "$TEST_WORKDIR/migrate-unwrapped-failure.log"
  echo "unwrapped migration rollback failed (ledger=$UNWRAPPED_ROWS table=$UNWRAPPED_TABLE)" >&2
  exit 1
fi
echo "migration atomicity OK: wrapped and unwrapped failed DDL left no objects or ledger rows"

echo "== phase 1: apply baseline up to ${PREVIOUS_RELEASE} (previous release) =="
DATABASE_URL="$MIGRATION_URL" npx tsx scripts/migrate.ts --until "$PREVIOUS_RELEASE"
BASELINE_COUNT=$(docker exec "$CONTAINER" psql -U anari -d anari_incentive -tAc \
  'select count(*) from schema_migrations')
echo "baseline applied: ${BASELINE_COUNT} migrations"

# 132 的回填验收必须先在旧 schema 上创建历史结算数据，再升级到 132。
# 该路径固定覆盖上一版 089，避免 seed 在 132 之后执行而绕过 backfill。
if [ "$PREVIOUS_RELEASE" != "089" ]; then
  echo "historical settlement provenance fixture requires PREVIOUS_RELEASE=089" >&2
  exit 1
fi
echo "== phase 1a: create pre-132 legacy settlement rows =="
docker exec -i "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 \
  < scripts/fixtures/settlement-contract-provenance-pre132.sql
# Migration and database trigger checks must run under a non-UTC session default.
docker exec "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 \
  -c "ALTER DATABASE anari_incentive SET timezone TO 'Pacific/Honolulu'"
SESSION_TZ=$(docker exec "$CONTAINER" psql -U anari -d anari_incentive -tAc 'SHOW TimeZone')
if [ "$SESSION_TZ" != "Pacific/Honolulu" ]; then
  echo "expected non-UTC session TimeZone, got: $SESSION_TZ" >&2
  exit 1
fi

# Apply through 134 first so the next migration can be exercised against
# realistic legacy equity rows without changing the already-upgraded baseline.
echo "== phase 1b: apply through migration 134 before equity legacy preflight tests =="
DATABASE_URL="$MIGRATION_URL" npx tsx scripts/migrate.ts --until 134

LEGACY_EQUITY_TENANT="00000000-0000-4000-8000-000000000901"
LEGACY_EQUITY_PERSON="00000000-0000-4000-8000-000000000902"
LEGACY_OPTION_GRANT="00000000-0000-4000-8000-000000000903"
LEGACY_SETTLED_EXERCISE="00000000-0000-4000-8000-000000000904"
LEGACY_RSU_GRANT="00000000-0000-4000-8000-000000000905"
LEGACY_RSU_EXERCISE="00000000-0000-4000-8000-000000000906"

echo "== phase 1c: migration 135 refuses legacy SETTLED equity exercises =="
docker exec -i "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 <<SQL
INSERT INTO tenants (id,name,slug,default_currency)
VALUES ('$LEGACY_EQUITY_TENANT','Equity Migration Guard Test','equity-migration-guard-test','CNY');
INSERT INTO people (id,tenant_id,employee_code,display_name)
VALUES ('$LEGACY_EQUITY_PERSON','$LEGACY_EQUITY_TENANT','EQ-GUARD-001','Equity Migration Guard');
INSERT INTO equity_grants
  (id,tenant_id,person_id,grant_code,grant_type,total_units,strike_price,currency,
   grant_date,vesting_start,cliff_months,vesting_months,legal_entity_ref)
VALUES
  ('$LEGACY_OPTION_GRANT','$LEGACY_EQUITY_TENANT','$LEGACY_EQUITY_PERSON',
   'EQ-GUARD-OPTION-SETTLED','OPTION',100,1,'CNY',now(),now(),0,12,'ANARI_CN');
INSERT INTO equity_exercises
  (id,tenant_id,grant_id,person_id,units,strike_price,total_cost,currency,status,requested_by)
VALUES
  ('$LEGACY_SETTLED_EXERCISE','$LEGACY_EQUITY_TENANT','$LEGACY_OPTION_GRANT',
   '$LEGACY_EQUITY_PERSON',1,1,1,'CNY','SETTLED','$LEGACY_EQUITY_PERSON');
SQL
LEGACY_SETTLED_FIXTURE_COUNT="$(docker exec "$CONTAINER" psql -U anari -d anari_incentive -tAc "SELECT count(*) FROM equity_exercises WHERE id='$LEGACY_SETTLED_EXERCISE' AND status='SETTLED'")"
if [ "$LEGACY_SETTLED_FIXTURE_COUNT" != "1" ]; then
  echo "legacy SETTLED fixture was not inserted; refusing to treat this as a migration pass" >&2
  exit 1
fi
set +e
DATABASE_URL="$MIGRATION_URL" npx tsx scripts/migrate.ts --until 135 > "$TEST_WORKDIR/migrate-legacy-settled.log" 2>&1
LEGACY_SETTLED_STATUS=$?
set -e
if [ "$LEGACY_SETTLED_STATUS" -eq 0 ] || ! grep -q "LEGACY_SETTLED_EQUITY_EXERCISES_REQUIRE_RECONCILIATION" "$TEST_WORKDIR/migrate-legacy-settled.log"; then
  cat "$TEST_WORKDIR/migrate-legacy-settled.log"
  echo "migration 135 did not fail closed on a legacy SETTLED equity exercise" >&2
  exit 1
fi
LEDGER_135="$(docker exec "$CONTAINER" psql -U anari -d anari_incentive -tAc "SELECT count(*) FROM schema_migrations WHERE version='135_equity_exercise_evidence'")"
DELIVERY_TABLE="$(docker exec "$CONTAINER" psql -U anari -d anari_incentive -tAc "SELECT to_regclass('public.equity_exercise_delivery_evidence') IS NOT NULL")"
PAYMENT_COLUMN="$(docker exec "$CONTAINER" psql -U anari -d anari_incentive -tAc "SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='financial_facts' AND column_name='equity_exercise_id')")"
if [ "$LEDGER_135" != "0" ] || [ "$DELIVERY_TABLE" != "f" ] || [ "$PAYMENT_COLUMN" != "f" ]; then
  echo "failed migration 135 did not roll back all DDL and its migration ledger row" >&2
  exit 1
fi
docker exec -i "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 <<SQL
DELETE FROM equity_exercises WHERE tenant_id='$LEGACY_EQUITY_TENANT';
DELETE FROM equity_grants WHERE tenant_id='$LEGACY_EQUITY_TENANT';
SQL
echo "legacy SETTLED guard OK: migration 135 rejected the row and rolled back its DDL"

echo "== phase 1d: migration 135 refuses active RSU/SAR exercises =="
docker exec -i "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 <<SQL
INSERT INTO equity_grants
  (id,tenant_id,person_id,grant_code,grant_type,total_units,strike_price,currency,
   grant_date,vesting_start,cliff_months,vesting_months,legal_entity_ref)
VALUES
  ('$LEGACY_RSU_GRANT','$LEGACY_EQUITY_TENANT','$LEGACY_EQUITY_PERSON',
   'EQ-GUARD-RSU-PENDING','RSU',100,0,'CNY',now(),now(),0,12,'ANARI_CN');
INSERT INTO equity_exercises
  (id,tenant_id,grant_id,person_id,units,strike_price,total_cost,currency,status,requested_by)
VALUES
  ('$LEGACY_RSU_EXERCISE','$LEGACY_EQUITY_TENANT','$LEGACY_RSU_GRANT',
   '$LEGACY_EQUITY_PERSON',1,0,0,'CNY','PENDING','$LEGACY_EQUITY_PERSON');
SQL
LEGACY_RSU_FIXTURE_COUNT="$(docker exec "$CONTAINER" psql -U anari -d anari_incentive -tAc "SELECT count(*) FROM equity_exercises WHERE id='$LEGACY_RSU_EXERCISE' AND status='PENDING'")"
if [ "$LEGACY_RSU_FIXTURE_COUNT" != "1" ]; then
  echo "legacy RSU fixture was not inserted; refusing to treat this as a migration pass" >&2
  exit 1
fi
set +e
DATABASE_URL="$MIGRATION_URL" npx tsx scripts/migrate.ts --until 135 > "$TEST_WORKDIR/migrate-legacy-rsu.log" 2>&1
LEGACY_RSU_STATUS=$?
set -e
if [ "$LEGACY_RSU_STATUS" -eq 0 ] || ! grep -q "LEGACY_NON_OPTION_EQUITY_EXERCISES_REQUIRE_RECONCILIATION" "$TEST_WORKDIR/migrate-legacy-rsu.log"; then
  cat "$TEST_WORKDIR/migrate-legacy-rsu.log"
  echo "migration 135 did not fail closed on a live legacy RSU/SAR exercise" >&2
  exit 1
fi
LEDGER_135="$(docker exec "$CONTAINER" psql -U anari -d anari_incentive -tAc "SELECT count(*) FROM schema_migrations WHERE version='135_equity_exercise_evidence'")"
if [ "$LEDGER_135" != "0" ]; then
  echo "migration 135 ledger row unexpectedly persisted after the RSU/SAR preflight failure" >&2
  exit 1
fi
docker exec -i "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 <<SQL
DELETE FROM equity_exercises WHERE tenant_id='$LEGACY_EQUITY_TENANT';
DELETE FROM equity_grants WHERE tenant_id='$LEGACY_EQUITY_TENANT';
DELETE FROM people WHERE tenant_id='$LEGACY_EQUITY_TENANT';
DELETE FROM tenants WHERE id='$LEGACY_EQUITY_TENANT';
SQL
echo "legacy RSU/SAR guard OK: migration 135 rejected the active exercise"

echo "== phase 2: rolling upgrade (apply remainder, idempotent) =="
# Stop at 141, create a real legacy SHA-256 D-07 event, then let migration 142
# validate the existing history and HMAC-backfill it under the table lock.
DATABASE_URL="$MIGRATION_URL" npx tsx scripts/migrate.ts --until 141
DATABASE_URL="$MIGRATION_URL" npx tsx scripts/settlement-go-pre142-fixture.ts seed
DATABASE_URL="$MIGRATION_URL" npm run db:migrate
DATABASE_URL="$MIGRATION_URL" npx tsx scripts/settlement-go-pre142-fixture.ts verify
# 二次幂等：全部 skip，checksum 必须一致（历史迁移不可变）
DATABASE_URL="$MIGRATION_URL" npm run db:migrate | grep -q "migrations complete"

echo "== phase 2a: attestation keyring idempotency and rotation refusal =="
KEYRING_BEFORE="$(docker exec "$CONTAINER" psql -U anari -d anari_incentive -tAc \
  "SELECT encode(hmac_key, 'hex') FROM equity_artifact_attestation_keyring WHERE singleton=true")"
if [ -z "$KEYRING_BEFORE" ]; then
  echo "equity artifact attestation keyring was not provisioned" >&2
  exit 1
fi
ALTERNATE_EQUITY_KEY="ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
set +e
DATABASE_URL="$MIGRATION_URL" EQUITY_ARTIFACT_ATTESTATION_KEY="$ALTERNATE_EQUITY_KEY" \
  npx tsx scripts/migrate.ts > "$TEST_WORKDIR/migrate-key-mismatch.log" 2>&1
KEY_MISMATCH_STATUS=$?
set -e
if [ "$KEY_MISMATCH_STATUS" -eq 0 ]; then
  cat "$TEST_WORKDIR/migrate-key-mismatch.log"
  echo "migration runner unexpectedly rotated the equity artifact attestation key" >&2
  exit 1
fi
if ! grep -q "automatic rotation is forbidden" "$TEST_WORKDIR/migrate-key-mismatch.log"; then
  cat "$TEST_WORKDIR/migrate-key-mismatch.log"
  echo "migration runner rejected the alternate key for an unexpected reason" >&2
  exit 1
fi
KEYRING_AFTER="$(docker exec "$CONTAINER" psql -U anari -d anari_incentive -tAc \
  "SELECT encode(hmac_key, 'hex') FROM equity_artifact_attestation_keyring WHERE singleton=true")"
if [ "$KEYRING_AFTER" != "$KEYRING_BEFORE" ]; then
  echo "equity artifact attestation keyring changed after a rejected rotation attempt" >&2
  exit 1
fi
DATABASE_URL="$MIGRATION_URL" npm run db:migrate | grep -q "migrations complete"
echo "equity artifact attestation keyring OK: same key is idempotent; different key is rejected without mutation"

echo "== phase 2b: wrong attestation key must not commit later migrations =="
KEYRING_TEST_DB="anari_equity_keyring_runner_test"
KEYRING_TEST_URL="postgres://anari:anari@localhost:$PORT/$KEYRING_TEST_DB"
docker exec "$CONTAINER" psql -U anari -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE $KEYRING_TEST_DB" >/dev/null
KEYRING_FIXTURES="$TEST_WORKDIR/equity-keyring-migrations"
mkdir -p "$KEYRING_FIXTURES"
cat > "$KEYRING_FIXTURES/138_attestation_keyring.sql" <<'SQL'
CREATE TABLE equity_artifact_attestation_keyring (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  hmac_key bytea NOT NULL CHECK (octet_length(hmac_key) = 32)
);
SQL
cat > "$KEYRING_FIXTURES/139_preexisting_probe.sql" <<'SQL'
CREATE TABLE keyring_preexisting_probe (id integer PRIMARY KEY);
SQL
cat > "$KEYRING_FIXTURES/140_pending_probe.sql" <<'SQL'
CREATE TABLE keyring_pending_probe (id integer PRIMARY KEY);
SQL
MIGRATIONS_DIR="$KEYRING_FIXTURES" DATABASE_URL="$KEYRING_TEST_URL" npx tsx scripts/migrate.ts --until 139
set +e
MIGRATIONS_DIR="$KEYRING_FIXTURES" DATABASE_URL="$KEYRING_TEST_URL" EQUITY_ARTIFACT_ATTESTATION_KEY="$ALTERNATE_EQUITY_KEY" \
  npx tsx scripts/migrate.ts > "$TEST_WORKDIR/migrate-keyring-pending-mismatch.log" 2>&1
KEYRING_PENDING_MISMATCH_STATUS=$?
set -e
if [ "$KEYRING_PENDING_MISMATCH_STATUS" -eq 0 ] || ! grep -q "automatic rotation is forbidden" "$TEST_WORKDIR/migrate-keyring-pending-mismatch.log"; then
  cat "$TEST_WORKDIR/migrate-keyring-pending-mismatch.log"
  echo "wrong attestation key was not rejected before pending migration execution" >&2
  exit 1
fi
PENDING_PROBE_TABLE="$(docker exec "$CONTAINER" psql -U anari -d "$KEYRING_TEST_DB" -tAc "SELECT to_regclass('public.keyring_pending_probe') IS NOT NULL")"
PENDING_PROBE_LEDGER="$(docker exec "$CONTAINER" psql -U anari -d "$KEYRING_TEST_DB" -tAc "SELECT count(*) FROM schema_migrations WHERE version='140_pending_probe'")"
if [ "$PENDING_PROBE_TABLE" != "f" ] || [ "$PENDING_PROBE_LEDGER" != "0" ]; then
  echo "key mismatch committed a later migration or its ledger row" >&2
  exit 1
fi
MIGRATIONS_DIR="$KEYRING_FIXTURES" DATABASE_URL="$KEYRING_TEST_URL" npx tsx scripts/migrate.ts
PENDING_PROBE_TABLE="$(docker exec "$CONTAINER" psql -U anari -d "$KEYRING_TEST_DB" -tAc "SELECT to_regclass('public.keyring_pending_probe') IS NOT NULL")"
if [ "$PENDING_PROBE_TABLE" != "t" ]; then
  echo "valid attestation key did not resume the pending migration" >&2
  exit 1
fi
echo "attestation key preflight OK: wrong key did not advance schema; correct key resumed"

TOTAL_COUNT=$(docker exec "$CONTAINER" psql -U anari -d anari_incentive -tAc \
  'select count(*) from schema_migrations')
echo "after upgrade: ${TOTAL_COUNT} migrations (baseline ${BASELINE_COUNT})"
if [ "$TOTAL_COUNT" -le "$BASELINE_COUNT" ]; then
  echo "upgrade did not apply any new migration" >&2
  exit 1
fi

echo "== phase 3: live RLS / manifest gate on upgraded schema =="
DATABASE_URL="$MIGRATION_URL" npx tsx scripts/migration-manifest.ts --check

echo "== phase 4: schema invariants (090/091/092/123-133 + legacy backfill) =="
docker exec -i "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 <<'SQL'
DO $$
DECLARE
  missing text;
BEGIN
  -- 091：notifications.idempotency_key + 部分唯一索引
  SELECT string_agg(item, ',') INTO missing FROM (
    SELECT 'notifications.idempotency_key' AS item
     WHERE NOT EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema='public' AND table_name='notifications'
          AND column_name='idempotency_key')
    UNION ALL
    SELECT 'uq_notifications_idempotency'
     WHERE NOT EXISTS (
       SELECT 1 FROM pg_indexes
        WHERE schemaname='public' AND indexname='uq_notifications_idempotency')
  ) gaps;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'missing after upgrade: %', missing;
  END IF;

  -- 092：三张可观测性表存在且 FORCE RLS
  SELECT string_agg(t, ',') INTO missing FROM (
    SELECT t FROM unnest(ARRAY[
      'agent_feedback_labels','agent_model_usage','agent_ai_off_baseline']) AS t
     WHERE NOT EXISTS (
       SELECT 1 FROM pg_class c
        WHERE c.relname = t AND c.relrowsecurity AND c.relforcerowsecurity)
  ) gaps;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'tables missing or not FORCE RLS: %', missing;
  END IF;

  -- 090：contribution_events append-only 触发器
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger tg
      JOIN pg_class c ON c.oid = tg.tgrelid
     WHERE c.relname = 'contribution_events' AND NOT tg.tgisinternal
       AND tg.tgname LIKE '%append_only%'
  ) THEN
    RAISE EXCEPTION 'contribution_events append-only trigger missing';
  END IF;

  -- 089：metric snapshot 不可变触发器
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger tg
      JOIN pg_class c ON c.oid = tg.tgrelid
     WHERE c.relname = 'metric_measurement_snapshots' AND NOT tg.tgisinternal
  ) THEN
    RAISE EXCEPTION 'metric snapshot immutability trigger missing';
  END IF;

  -- 124：股权行权必须能绑定权威 legal entity；历史记录可为 NULL 但不得推断。
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema='public'
       AND table_name='equity_grants'
       AND column_name='legal_entity_ref'
  ) THEN
    RAISE EXCEPTION 'equity_grants.legal_entity_ref missing after migration 124';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname='settlement_go_decisions_payout_scopes_check'
       AND pg_get_constraintdef(oid) LIKE '%EQUITY_EXERCISE%'
  ) THEN
    RAISE EXCEPTION 'EQUITY_EXERCISE payout scope missing after migration 124';
  END IF;

  -- 125：授权范围/请求身份字段不可变，但审批状态字段仍可按流程更新。
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger tg
      JOIN pg_class c ON c.oid = tg.tgrelid
     WHERE c.relname = 'settlement_go_decisions'
       AND NOT tg.tgisinternal
       AND tg.tgname = 'settlement_go_authorization_immutable'
  ) THEN
    RAISE EXCEPTION 'settlement_go_authorization_immutable trigger missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = 'reject_settlement_go_authorization_mutation'
  ) THEN
    RAISE EXCEPTION 'reject_settlement_go_authorization_mutation function missing';
  END IF;

  -- 126：阻止预先审批插入、删除、跳版本和非法工作流状态跃迁。
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger tg
      JOIN pg_class c ON c.oid = tg.tgrelid
     WHERE c.relname = 'settlement_go_decisions'
       AND NOT tg.tgisinternal
       AND tg.tgname = 'settlement_go_decision_integrity'
  ) THEN
    RAISE EXCEPTION 'settlement_go_decision_integrity trigger missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = 'enforce_settlement_go_decision_integrity'
  ) THEN
    RAISE EXCEPTION 'enforce_settlement_go_decision_integrity function missing';
  END IF;

  -- 141：每次 D-07 状态跃迁必须有同事务事件，事件 actor/state/hash link 要匹配。
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger tg
      JOIN pg_class c ON c.oid = tg.tgrelid
     WHERE c.relname = 'settlement_go_events'
       AND NOT tg.tgisinternal
       AND tg.tgname = 'settlement_go_event_decision_guard'
  ) THEN
    RAISE EXCEPTION 'settlement_go_event_decision_guard trigger missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger tg
      JOIN pg_class c ON c.oid = tg.tgrelid
     WHERE c.relname = 'settlement_go_decisions'
       AND NOT tg.tgisinternal
       AND tg.tgname = 'settlement_go_transition_event_required'
       AND tg.tgdeferrable AND tg.tginitdeferred
  ) THEN
    RAISE EXCEPTION 'deferred settlement_go_transition_event_required trigger missing';
  END IF;

  -- 142：DB 必须要求签名字段、验证 HMAC，并继续保护事件 append-only。
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema='public'
       AND table_name='settlement_go_events'
       AND column_name IN ('event_attestation_method','event_attestation_hmac')
       AND is_nullable='NO'
     GROUP BY table_name
     HAVING count(*)=2
  ) THEN
    RAISE EXCEPTION 'settlement_go_events attestation method/HMAC missing or nullable';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger tg
      JOIN pg_class c ON c.oid = tg.tgrelid
     WHERE c.relname = 'settlement_go_events'
       AND NOT tg.tgisinternal
       AND tg.tgname = 'settlement_go_event_attestation_guard'
  ) THEN
    RAISE EXCEPTION 'settlement_go_event_attestation_guard trigger missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger tg
      JOIN pg_class c ON c.oid = tg.tgrelid
     WHERE c.relname = 'settlement_go_events'
       AND NOT tg.tgisinternal
       AND tg.tgname = 'settlement_go_events_immutable'
  ) THEN
    RAISE EXCEPTION 'settlement_go_events_immutable trigger missing after HMAC backfill';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = 'verify_settlement_go_event_attestation'
       AND p.prosecdef
  ) THEN
    RAISE EXCEPTION 'SECURITY DEFINER verify_settlement_go_event_attestation function missing';
  END IF;

  -- 127：工资合同与股权授予的来源法人绑定在入库后不可漂移。
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger tg
      JOIN pg_class c ON c.oid = tg.tgrelid
     WHERE c.relname = 'employment_contracts'
       AND NOT tg.tgisinternal
       AND tg.tgname = 'employment_contract_legal_entity_guard'
  ) THEN
    RAISE EXCEPTION 'employment_contract_legal_entity_guard trigger missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger tg
      JOIN pg_class c ON c.oid = tg.tgrelid
     WHERE c.relname = 'equity_grants'
       AND NOT tg.tgisinternal
       AND tg.tgname = 'equity_grant_legal_entity_guard'
  ) THEN
    RAISE EXCEPTION 'equity_grant_legal_entity_guard trigger missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = 'guard_employment_contract_legal_entity'
  ) THEN
    RAISE EXCEPTION 'guard_employment_contract_legal_entity function missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = 'guard_equity_grant_legal_entity_ref'
  ) THEN
    RAISE EXCEPTION 'guard_equity_grant_legal_entity_ref function missing';
  END IF;

  -- 128：Bounty 源义务必须保存稳定的法定实体绑定。
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema='public'
       AND table_name='bounties'
       AND column_name='legal_entity_ref'
  ) THEN
    RAISE EXCEPTION 'bounties.legal_entity_ref missing after migration 128';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger tg
      JOIN pg_class c ON c.oid = tg.tgrelid
     WHERE c.relname = 'bounties'
       AND NOT tg.tgisinternal
       AND tg.tgname = 'bounty_legal_entity_guard'
  ) THEN
    RAISE EXCEPTION 'bounty_legal_entity_guard trigger missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = 'guard_bounty_legal_entity_ref'
  ) THEN
    RAISE EXCEPTION 'guard_bounty_legal_entity_ref function missing';
  END IF;

  -- 129：每条制度奖励的来源义务必须绑定一个不可变法人实体。
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema='public'
       AND table_name='incentive_award_lines'
       AND column_name='legal_entity_ref'
  ) THEN
    RAISE EXCEPTION 'incentive_award_lines.legal_entity_ref missing after migration 129';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger tg
      JOIN pg_class c ON c.oid = tg.tgrelid
     WHERE c.relname = 'incentive_award_lines'
       AND NOT tg.tgisinternal
       AND tg.tgname = 'incentive_award_line_legal_entity_guard'
  ) THEN
    RAISE EXCEPTION 'incentive_award_line_legal_entity_guard trigger missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = 'guard_incentive_award_line_legal_entity_ref'
  ) THEN
    RAISE EXCEPTION 'guard_incentive_award_line_legal_entity_ref function missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger tg
      JOIN pg_class c ON c.oid = tg.tgrelid
     WHERE c.relname = 'incentive_award_lines'
       AND NOT tg.tgisinternal
       AND tg.tgname = 'incentive_award_line_batch_mutation_guard'
  ) THEN
    RAISE EXCEPTION 'incentive_award_line_batch_mutation_guard trigger missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = 'guard_incentive_award_line_batch_mutation'
  ) THEN
    RAISE EXCEPTION 'guard_incentive_award_line_batch_mutation function missing';
  END IF;

  -- 131：战略池结算必须读取持久化且不可变的来源法人。
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema='public'
       AND table_name='strategic_pool_cases'
       AND column_name='legal_entity_ref'
  ) THEN
    RAISE EXCEPTION 'strategic_pool_cases.legal_entity_ref missing after migration 131';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger tg
      JOIN pg_class c ON c.oid = tg.tgrelid
     WHERE c.relname = 'strategic_pool_cases'
       AND NOT tg.tgisinternal
       AND tg.tgname = 'strategic_pool_legal_entity_guard'
  ) THEN
    RAISE EXCEPTION 'strategic_pool_legal_entity_guard trigger missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = 'guard_strategic_pool_legal_entity_ref'
  ) THEN
    RAISE EXCEPTION 'guard_strategic_pool_legal_entity_ref function missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_class c
     WHERE c.relname = 'strategic_pool_cases'
       AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'strategic_pool_cases must retain FORCE RLS after migration 131';
  END IF;

  -- 123/124/125/126/127/128/129/130/131 audit and authorization tables remain tenant-isolated and forced through RLS.
  SELECT string_agg(t, ',') INTO missing FROM (
    SELECT t FROM unnest(ARRAY[
      'pilot_acceptance_runs','settlement_go_decisions','settlement_go_events'
    ]) AS t
     WHERE NOT EXISTS (
       SELECT 1 FROM pg_class c
        WHERE c.relname = t AND c.relrowsecurity AND c.relforcerowsecurity)
  ) gaps;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'D-07 audit tables missing or not FORCE RLS: %', missing;
  END IF;

  -- 132：结算明细必须持久化合同和来源法人，且存在复合 FK、来源索引与三个数据库守卫。
  SELECT string_agg(item, ',') INTO missing FROM (
    SELECT 'settlement_lines.contract_id' AS item
     WHERE NOT EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema='public' AND table_name='settlement_lines'
          AND column_name='contract_id')
    UNION ALL
    SELECT 'settlement_lines.legal_entity_ref'
     WHERE NOT EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema='public' AND table_name='settlement_lines'
          AND column_name='legal_entity_ref')
    UNION ALL
    SELECT 'fk_settlement_lines_contract_person'
     WHERE NOT EXISTS (
       SELECT 1 FROM pg_constraint
        WHERE conrelid='settlement_lines'::regclass
          AND conname='fk_settlement_lines_contract_person'
          AND contype='f')
    UNION ALL
    SELECT 'idx_settlement_lines_contract_source'
     WHERE NOT EXISTS (
       SELECT 1 FROM pg_indexes
        WHERE schemaname='public' AND indexname='idx_settlement_lines_contract_source')
    UNION ALL
    SELECT 'settlement_line_contract_source_guard'
     WHERE NOT EXISTS (
       SELECT 1 FROM pg_trigger tg
        JOIN pg_class c ON c.oid=tg.tgrelid
        WHERE c.relname='settlement_lines' AND NOT tg.tgisinternal
          AND tg.tgname='settlement_line_contract_source_guard')
    UNION ALL
    SELECT 'settlement_line_source_delete_guard'
     WHERE NOT EXISTS (
       SELECT 1 FROM pg_trigger tg
        JOIN pg_class c ON c.oid=tg.tgrelid
        WHERE c.relname='settlement_lines' AND NOT tg.tgisinternal
          AND tg.tgname='settlement_line_source_delete_guard')
    UNION ALL
    SELECT 'settlement_batch_source_complete_guard'
     WHERE NOT EXISTS (
       SELECT 1 FROM pg_trigger tg
        JOIN pg_class c ON c.oid=tg.tgrelid
        WHERE c.relname='settlement_batches' AND NOT tg.tgisinternal
          AND tg.tgname='settlement_batch_source_complete_guard')
    UNION ALL
    SELECT 'guard_settlement_line_contract_source'
     WHERE NOT EXISTS (
       SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname='public' AND p.proname='guard_settlement_line_contract_source')
    UNION ALL
    SELECT 'guard_settlement_line_source_delete'
     WHERE NOT EXISTS (
       SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname='public' AND p.proname='guard_settlement_line_source_delete')
    UNION ALL
    SELECT 'guard_settlement_batch_source_complete'
     WHERE NOT EXISTS (
       SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname='public' AND p.proname='guard_settlement_batch_source_complete')
  ) gaps;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'migration 132/133 schema gaps: %', missing;
  END IF;

  -- Backfill fixture created at migration 089, before 132 was applied.
  IF NOT EXISTS (
    SELECT 1 FROM settlement_lines
     WHERE id='00000000-0000-4000-8000-000000000500'
       AND contract_id='00000000-0000-4000-8000-000000000200'
       AND legal_entity_ref='LEGACY_ANARI_CN'
  ) THEN
    RAISE EXCEPTION 'migration 132/133 did not backfill the unique full-cycle contract';
  END IF;

  SELECT string_agg(case_name, ',') INTO missing
    FROM (VALUES
      ('ambiguous', '00000000-0000-4000-8000-000000000501'::uuid),
      ('partial_period', '00000000-0000-4000-8000-000000000502'::uuid),
      ('currency_mismatch', '00000000-0000-4000-8000-000000000503'::uuid),
      ('ended_contract', '00000000-0000-4000-8000-000000000504'::uuid),
      ('blank_legal_entity', '00000000-0000-4000-8000-000000000505'::uuid),
      ('missing_contract', '00000000-0000-4000-8000-000000000506'::uuid)
    ) AS expected(case_name, line_id)
    LEFT JOIN settlement_lines sl ON sl.id=expected.line_id
   WHERE sl.id IS NULL
      OR sl.contract_id IS NOT NULL
      OR sl.legal_entity_ref IS NOT NULL;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'migration 132/133 incorrectly backfilled legacy lines: %', missing;
  END IF;
END $$;
SQL

# Exercise the new trigger on pre-existing rows, not only on rows created by PgStore.
docker exec -i "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 <<'SQL'
DO $legacy_source_guard$
BEGIN
  BEGIN
    UPDATE settlement_lines
       SET legal_entity_ref='FORGED_ENTITY'
     WHERE id='00000000-0000-4000-8000-000000000500';
    RAISE EXCEPTION 'migration 132/133 accepted a forged entity snapshot'
      USING ERRCODE='P0001';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    UPDATE settlement_lines
       SET legal_entity_ref='CALLER_SELECTED_ENTITY'
     WHERE id='00000000-0000-4000-8000-000000000506';
    RAISE EXCEPTION 'migration 132/133 accepted an unbound historical line'
      USING ERRCODE='P0001';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END $legacy_source_guard$;
SQL

echo "== phase 4b: exercise UTC backfill and both guards under Pacific/Honolulu =="
docker exec -i "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 <<'SQL'
DO $utc_calendar_guard_test$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
     JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public'
      AND p.proname='settlement_utc_calendar_day'
      AND p.pronargs=1
      AND p.prorettype='date'::regtype
  ) THEN
    RAISE EXCEPTION 'migration 133 UTC calendar-day function missing';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_proc p
     JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public'
      AND p.proname IN (
        'guard_settlement_line_contract_source',
        'guard_settlement_batch_source_complete'
      )
      AND (
        p.prosrc LIKE '%cy.starts_at::date%'
        OR p.prosrc LIKE '%cy.ends_at::date%'
      )
  ) THEN
    RAISE EXCEPTION 'migration 133 left session-dependent date casts in settlement guards';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM settlement_lines
     WHERE id='00000000-0000-4000-8000-000000000507'
       AND contract_id='00000000-0000-4000-8000-000000000207'
       AND legal_entity_ref='LEGACY_ANARI_TZ'
  ) THEN
    RAISE EXCEPTION 'migration 133 did not backfill UTC boundary fixture';
  END IF;

  UPDATE settlement_lines
     SET legal_entity_ref=legal_entity_ref || ' '
   WHERE id='00000000-0000-4000-8000-000000000507';
  UPDATE settlement_lines
     SET legal_entity_ref=btrim(legal_entity_ref)
   WHERE id='00000000-0000-4000-8000-000000000507';

  UPDATE settlement_batches
     SET status='RECONCILING'
   WHERE id='00000000-0000-4000-8000-000000000401';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'UTC boundary fixture batch not found';
  END IF;
END $utc_calendar_guard_test$;
SQL

# Return the disposable DB to its original default before seeding and PG store tests.
docker exec "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 \
  -c "ALTER DATABASE anari_incentive RESET timezone"
echo "incremental invariants, legacy backfill and UTC session-independence OK"

echo "== phase 5: store contract on the upgraded database =="
# The upgrade fixture uses an isolated disposable cluster. Seed itself never
# invents an application password; provision the test-only RLS role explicitly.
docker exec "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 \
  -c "CREATE ROLE anari_app LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'anari_app'"
DATABASE_URL="$MIGRATION_URL" npm run db:seed

echo "== phase 5a: strategic-pool source entity trigger behavior =="
docker exec -i "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 <<'SQL'
DO $sp_guard_test$
DECLARE
  tenant uuid;
  case_id uuid;
  legacy_id uuid;
BEGIN
  SELECT id INTO tenant FROM tenants LIMIT 1;
  IF tenant IS NULL THEN
    RAISE EXCEPTION 'seed did not create a tenant for strategic-pool trigger test';
  END IF;

  -- Blank bindings on new source obligations must be rejected.
  BEGIN
    INSERT INTO strategic_pool_cases
      (tenant_id, cycle_id, pool_amount, cap_amount, currency,
       legal_entity_ref, rationale, requested_by)
    VALUES
      (tenant, gen_random_uuid(), 1, 1, 'CNY', '   ',
       'upgrade trigger test', 'upgrade-test');
    RAISE EXCEPTION 'blank strategic-pool entity insert unexpectedly succeeded'
      USING ERRCODE = 'P0001';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  -- Simulate a pre-migration legacy NULL row, then prove exactly one repair is possible.
  ALTER TABLE strategic_pool_cases DISABLE TRIGGER strategic_pool_legal_entity_guard;
  INSERT INTO strategic_pool_cases
    (tenant_id, cycle_id, pool_amount, cap_amount, currency,
     legal_entity_ref, rationale, requested_by)
  VALUES
    (tenant, gen_random_uuid(), 1, 1, 'CNY', NULL,
     'legacy remediation test', 'upgrade-test')
  RETURNING id INTO legacy_id;
  ALTER TABLE strategic_pool_cases ENABLE TRIGGER strategic_pool_legal_entity_guard;

  UPDATE strategic_pool_cases
     SET legal_entity_ref='ANARI_CN'
   WHERE tenant_id=tenant AND id=legacy_id;

  BEGIN
    UPDATE strategic_pool_cases
       SET legal_entity_ref='ANARI_US'
     WHERE tenant_id=tenant AND id=legacy_id;
    RAISE EXCEPTION 'strategic-pool entity reassignment unexpectedly succeeded'
      USING ERRCODE = 'P0001';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  DELETE FROM strategic_pool_cases WHERE tenant_id=tenant AND id=legacy_id;

  -- A valid new source binding must be immutable immediately.
  INSERT INTO strategic_pool_cases
    (tenant_id, cycle_id, pool_amount, cap_amount, currency,
     legal_entity_ref, rationale, requested_by)
  VALUES
    (tenant, gen_random_uuid(), 1, 1, 'CNY', 'ANARI_CN',
     'new binding immutability test', 'upgrade-test')
  RETURNING id INTO case_id;

  BEGIN
    UPDATE strategic_pool_cases
       SET legal_entity_ref='ANARI_US'
     WHERE tenant_id=tenant AND id=case_id;
    RAISE EXCEPTION 'new strategic-pool entity reassignment unexpectedly succeeded'
      USING ERRCODE = 'P0001';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  DELETE FROM strategic_pool_cases WHERE tenant_id=tenant AND id=case_id;
END $sp_guard_test$;
SQL

DATABASE_URL="$APP_URL" npx vitest run \
  apps/api/src/__tests__/pg-store.test.ts \
  apps/api/src/__tests__/store-contract.test.ts

echo "upgrade path OK: ${BASELINE_COUNT} -> ${TOTAL_COUNT} migrations"
