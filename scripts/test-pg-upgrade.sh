#!/usr/bin/env bash
# NPV2-010 / AUD-018：升级路径实测。
#
# 生产是滚动升级：库中已有上一版基线（默认到 089），新版本再应用增量
# 迁移（090+，含 123-126 D-07/股权授权）并保持 schema 不变量。本脚本在全新容器里复现这条路径：
#   1) 应用 --until 基线（PREVIOUS_RELEASE，默认 089）；
#   2) 全量应用（幂等：已应用跳过、checksum 必须一致）；
#   3) 活动 RLS 门禁（migration-manifest --check，需 DATABASE_URL）；
#   4) 增量 schema 不变量冒烟（090/091/092、123-131 的表/列/索引/触发器 + FORCE RLS）；
#   5) 在升级后的库上跑 store 契约套件（Memory/PG 双跑中的 PG 侧）。
set -euo pipefail

CONTAINER="${CONTAINER:-anari-incentive-pg-upgrade}"
PORT="${PORT:-$((56500 + RANDOM % 500))}"
PREVIOUS_RELEASE="${PREVIOUS_RELEASE:-089}"
cleanup() { docker rm -f "$CONTAINER" >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup

docker run -d --name "$CONTAINER" \
  -e POSTGRES_USER=anari \
  -e POSTGRES_PASSWORD=anari \
  -e POSTGRES_DB=anari_incentive \
  -p "${PORT}:5432" \
  postgres:16-alpine >/dev/null
for _ in $(seq 1 60); do
  docker exec "$CONTAINER" psql -U anari -d anari_incentive -c 'select 1' >/dev/null 2>&1 && break
  sleep 1
done
docker exec "$CONTAINER" psql -U anari -d anari_incentive -c 'select 1' >/dev/null

MIGRATION_URL="postgres://anari:anari@localhost:${PORT}/anari_incentive"
APP_URL="postgres://anari_app:anari_app@localhost:${PORT}/anari_incentive"

echo "== phase 1: apply baseline up to ${PREVIOUS_RELEASE} (previous release) =="
DATABASE_URL="$MIGRATION_URL" npx tsx scripts/migrate.ts --until "$PREVIOUS_RELEASE"
BASELINE_COUNT=$(docker exec "$CONTAINER" psql -U anari -d anari_incentive -tAc \
  'select count(*) from schema_migrations')
echo "baseline applied: ${BASELINE_COUNT} migrations"

echo "== phase 2: rolling upgrade (apply remainder, idempotent) =="
DATABASE_URL="$MIGRATION_URL" npm run db:migrate
# 二次幂等：全部 skip，checksum 必须一致（历史迁移不可变）
DATABASE_URL="$MIGRATION_URL" npm run db:migrate | grep -q "migrations complete"
TOTAL_COUNT=$(docker exec "$CONTAINER" psql -U anari -d anari_incentive -tAc \
  'select count(*) from schema_migrations')
echo "after upgrade: ${TOTAL_COUNT} migrations (baseline ${BASELINE_COUNT})"
if [ "$TOTAL_COUNT" -le "$BASELINE_COUNT" ]; then
  echo "upgrade did not apply any new migration" >&2
  exit 1
fi

echo "== phase 3: live RLS / manifest gate on upgraded schema =="
DATABASE_URL="$MIGRATION_URL" npx tsx scripts/migration-manifest.ts --check

echo "== phase 4: incremental schema invariants (090/091/092/123-131) =="
docker exec "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 <<'SQL'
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
END $$;
SQL
echo "incremental invariants OK"

echo "== phase 5: store contract on the upgraded database =="
DATABASE_URL="$MIGRATION_URL" npm run db:seed

echo "== phase 5a: strategic-pool source entity trigger behavior =="
docker exec "$CONTAINER" psql -U anari -d anari_incentive -v ON_ERROR_STOP=1 <<'SQL'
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
