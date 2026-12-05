-- These files contain fixed-ID demo tenants/policies and require an explicit
-- session opt-in set only by scripts/seed.ts in SEED_MODE=demo development mode.
DO $demo_seed_guard$
BEGIN
  IF current_setting('app.seed_mode', true) IS DISTINCT FROM 'demo' THEN
    RAISE EXCEPTION 'DEMO_SEED_REQUIRES_EXPLICIT_APP_SEED_MODE';
  END IF;
END
$demo_seed_guard$;

-- Demo seed for the first PostgreSQL-backed vertical slice.
-- Fixed UUIDs match apps/api/src/policy-registry.ts and the test fixtures.


-- Application role for RLS tests / local API. The role deliberately has
-- NOBYPASSRLS so tenant policies actually apply.
DO $role_guard$
DECLARE
  app_role record;
BEGIN
  SELECT oid, rolsuper, rolcanlogin, rolinherit, rolcreatedb, rolcreaterole,
         rolreplication, rolbypassrls
    INTO app_role
    FROM pg_roles
   WHERE rolname = 'anari_app';

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'anari_app role is missing; provision it with a DBA before running seed';
  END IF;

  IF app_role.rolsuper OR NOT app_role.rolcanlogin
     OR NOT app_role.rolinherit OR app_role.rolcreatedb
     OR app_role.rolcreaterole OR app_role.rolreplication
     OR app_role.rolbypassrls THEN
    RAISE EXCEPTION
      'anari_app must be LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; provision it with a DBA before running seed';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_auth_members WHERE member = app_role.oid
  ) THEN
    RAISE EXCEPTION
      'anari_app must not inherit memberships from other PostgreSQL roles';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM pg_db_role_setting setting_row
      CROSS JOIN LATERAL unnest(setting_row.setconfig) AS config(setting)
     WHERE setting_row.setrole IN (0, app_role.oid)
       AND setting_row.setdatabase IN (
         0,
         (SELECT db.oid FROM pg_database db WHERE db.datname = current_database())
       )
       AND (
         config.setting LIKE 'app.platform_admin=%'
         OR config.setting LIKE 'app.tenant_id=%'
       )
  )
  OR NULLIF(current_setting('app.platform_admin', true), '') IS NOT NULL
  OR NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL THEN
    RAISE EXCEPTION
      'anari_app must not inherit persistent app.platform_admin/app.tenant_id defaults from role, database or server settings';
  END IF;
END
$role_guard$;

BEGIN;

INSERT INTO tenants (id, name, slug, default_currency)
VALUES ('00000000-0000-4000-8000-000000000001', 'Anari Energy Demo', 'anari-energy-demo', 'CNY')
ON CONFLICT (id) DO NOTHING;



INSERT INTO people (id, tenant_id, employee_code, display_name)
VALUES
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001', 'E001', 'Sales Lead'),
  ('00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001', 'E002', 'Product Manager'),
  ('00000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000001', 'E003', 'Finance Reviewer')
ON CONFLICT (tenant_id, employee_code) DO NOTHING;

INSERT INTO evaluation_cycles (
  id, tenant_id, name, cycle_type, starts_at, ends_at, timezone, status
)
VALUES (
  '00000000-0000-4000-8000-000000000020',
  '00000000-0000-4000-8000-000000000001',
  '2026 Q4 charging equipment sales cycle',
  'MONTHLY',
  '2026-10-01T00:00:00Z',
  '2026-10-31T23:59:59Z',
  'Asia/Shanghai',
  'COLLECTING'
)
ON CONFLICT (tenant_id, id) DO NOTHING;

INSERT INTO policy_versions (
  id, tenant_id, policy_code, version, scope, status,
  effective_from, rule_ast, rule_schema_version, content_hash,
  approved_by, approved_at, published_at
)
VALUES (
  '00000000-0000-4000-8000-000000000100',
  '00000000-0000-4000-8000-000000000001',
  'GENERIC_CONTRIBUTION_V1',
  1,
  '{"legalEntity":"anari-demo","jurisdiction":"CN","roles":["OWNER","CONTRIBUTOR"]}'::jsonb,
  'PUBLISHED',
  '2026-10-01T00:00:00Z',
  '{"code":"GENERIC_CONTRIBUTION_V1","version":1,"currency":"CNY","poolRate":"0.05","poolCap":"100000","rounding":"HALF_UP","calculator":"SIMPLE_POOL","minimumWage":{"monthlyMinimum":"2690","checked":false}}'::jsonb,
  '1.0',
  'demo-policy-hash-v1',
  '00000000-0000-4000-8000-000000000003',
  '2026-10-01T00:00:00Z',
  '2026-10-01T00:00:00Z'
)
ON CONFLICT (tenant_id, policy_code, version) DO NOTHING;

INSERT INTO policy_versions (
  id, tenant_id, policy_code, version, scope, status,
  effective_from, rule_ast, rule_schema_version, content_hash,
  approved_by, approved_at, published_at
)
VALUES (
  '00000000-0000-4000-8000-000000000101',
  '00000000-0000-4000-8000-000000000001',
  'CHARGING_PROJECT_CONTRIBUTION_V1',
  1,
  '{"legalEntity":"anari-demo","jurisdiction":"CN","projectTypes":["DC_FAST_CHARGING_STATION","PV_BESS_CHARGING"]}'::jsonb,
  'PUBLISHED',
  '2026-10-01T00:00:00Z',
  '{"code":"CHARGING_PROJECT_CONTRIBUTION_V1","version":1,"currency":"CNY","poolRate":"0.04","poolCap":"150000","rounding":"HALF_UP","cashCollectionWeight":"0.4","retentionHoldbackRate":"0.05","calculator":"CASH_WEIGHTED_RETENTION_POOL","qualityGate":{"requireAcceptance":true,"blockOnSafetyIncident":true},"minimumWage":{"monthlyMinimum":"2690","checked":false}}'::jsonb,
  '1.0',
  'demo-policy-hash-charging-v1',
  '00000000-0000-4000-8000-000000000003',
  '2026-10-01T00:00:00Z',
  '2026-10-01T00:00:00Z'
)
ON CONFLICT (tenant_id, policy_code, version) DO NOTHING;

INSERT INTO policy_versions (
  id, tenant_id, policy_code, version, scope, status,
  effective_from, rule_ast, rule_schema_version, content_hash,
  approved_by, approved_at, published_at
)
VALUES (
  '00000000-0000-4000-8000-000000000102',
  '00000000-0000-4000-8000-000000000001',
  'CHARGING_EQUIPMENT_SALES_V1',
  1,
  '{"legalEntity":"anari-demo","jurisdiction":"CN","salesModels":["DIRECT","CHANNEL"]}'::jsonb,
  'PUBLISHED',
  '2026-10-01T00:00:00Z',
  '{"code":"CHARGING_EQUIPMENT_SALES_V1","version":1,"currency":"CNY","poolRate":"0.035","poolCap":"120000","rounding":"HALF_UP","cashCollectionWeight":"0.5","afterSalesReserveRate":"0.03","calculator":"CASH_WEIGHTED_RESERVE_CHANNEL_POOL","creditGate":{"requireCreditApproval":true,"blockOnQualityHold":true},"minimumWage":{"monthlyMinimum":"2690","checked":false}}'::jsonb,
  '1.0',
  'demo-policy-hash-equipment-v1',
  '00000000-0000-4000-8000-000000000003',
  '2026-10-01T00:00:00Z',
  '2026-10-01T00:00:00Z'
)
ON CONFLICT (tenant_id, policy_code, version) DO NOTHING;

COMMIT;


GRANT USAGE ON SCHEMA public TO anari_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO anari_app;
-- Operational migration metadata and attestation secrets are not application data.
REVOKE ALL ON TABLE public.schema_migrations FROM anari_app;
DO $protect_equity_keyring$
BEGIN
  IF to_regclass('public.equity_artifact_attestation_keyring') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.equity_artifact_attestation_keyring FROM PUBLIC;
    REVOKE ALL ON TABLE public.equity_artifact_attestation_keyring FROM anari_app;
  END IF;
END
$protect_equity_keyring$;
