-- Anari Incentive: read-only preflight for equity exercise migrations 135–140.
--
-- Run BEFORE applying migrations 135–140 against the target database, using
-- an explicitly approved read-only operator role that can see every tenant
-- (for example, a controlled BYPASSRLS reporting role). row_security=off is
-- intentional: if the role cannot bypass RLS, PostgreSQL must fail rather
-- than silently return a partial inventory.
--
-- This script performs NO INSERT / UPDATE / DELETE and does not remediate
-- historical rows. Save the output as deployment evidence and reconcile any
-- blockers under a separately approved process before retrying the migration.
--
-- Migrations 135 and 140 abort on:
--   1. ANY existing equity_exercises row with status = 'SETTLED'.
--   2. ANY PENDING / APPROVED exercise whose grant_type is not OPTION.
--
-- Additional readiness reports below (missing linked-payment attestation, missing legal entity / incompatible
-- equity control-account definition) are release blockers to investigate,
-- but are intentionally reported separately from migration 135's exact
-- abort predicates.

BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL row_security = off;

-- 1. Exact migration-135 blocker summary.
SELECT
  count(*) FILTER (
    WHERE exercise.status = 'SETTLED'
  )::bigint AS legacy_settled_exercises,
  count(*) FILTER (
    WHERE exercise.status IN ('PENDING', 'APPROVED')
      AND grant_record.grant_type <> 'OPTION'
  )::bigint AS active_non_option_exercises,
  count(*) FILTER (
    WHERE exercise.status = 'SETTLED'
       OR (
         exercise.status IN ('PENDING', 'APPROVED')
         AND grant_record.grant_type <> 'OPTION'
       )
  )::bigint AS total_migration_135_blockers
FROM equity_exercises AS exercise
JOIN equity_grants AS grant_record
  ON grant_record.tenant_id = exercise.tenant_id
 AND grant_record.id = exercise.grant_id;

-- 2. Full detail for every row that makes migration 135 abort.
SELECT
  exercise.tenant_id,
  exercise.id AS exercise_id,
  exercise.status AS exercise_status,
  grant_record.grant_type,
  grant_record.grant_code,
  exercise.person_id,
  exercise.units,
  exercise.strike_price,
  exercise.total_cost,
  exercise.currency,
  grant_record.legal_entity_ref,
  exercise.requested_by,
  exercise.approved_by,
  exercise.approved_at,
  exercise.created_at,
  exercise.updated_at,
  CASE
    WHEN exercise.status = 'SETTLED'
      THEN 'LEGACY_SETTLED_EQUITY_EXERCISE'
    ELSE 'LEGACY_ACTIVE_NON_OPTION_EXERCISE'
  END AS blocker_code
FROM equity_exercises AS exercise
JOIN equity_grants AS grant_record
  ON grant_record.tenant_id = exercise.tenant_id
 AND grant_record.id = exercise.grant_id
WHERE exercise.status = 'SETTLED'
   OR (
     exercise.status IN ('PENDING', 'APPROVED')
     AND grant_record.grant_type <> 'OPTION'
   )
ORDER BY exercise.tenant_id, exercise.created_at, exercise.id;

-- 3. Separate readiness check: equity grants with no authoritative legal
-- entity. Migration 135 settlement requires a grant-bound legal entity;
-- these rows are not silently assigned an entity by this preflight.
SELECT
  grant_record.tenant_id,
  grant_record.id AS grant_id,
  grant_record.grant_code,
  grant_record.grant_type,
  grant_record.person_id,
  grant_record.legal_entity_ref,
  grant_record.status,
  grant_record.created_at,
  grant_record.updated_at
FROM equity_grants AS grant_record
WHERE grant_record.legal_entity_ref IS NULL
   OR btrim(grant_record.legal_entity_ref) = ''
ORDER BY grant_record.tenant_id, grant_record.created_at, grant_record.id;

-- 4. Separate readiness check: a pre-existing control account with the
-- migration-136 code but incorrect accounting semantics. Missing rows are
-- seeded by migration 136; conflicting definitions must be resolved first.
SELECT
  account.tenant_id,
  account.code,
  account.name,
  account.account_type,
  account.normal_balance
FROM gl_accounts AS account
WHERE account.code = 'EQUITY_CONTRIBUTION'
  AND (
    account.account_type <> 'EQUITY'
    OR account.normal_balance <> 'CREDIT'
  )
ORDER BY account.tenant_id;

-- 5. Migration-140 blocker report: linked FinancialFacts created before 140
-- have no API-issued OIDC source attestation. This JSON-based column probe
-- works both before migration 135 (column absent) and after it (column present).
-- Any returned row must be independently reconciled; migration 140 refuses
-- to infer its source client identity or backfill signatures.
SELECT
  count(*)::bigint AS legacy_linked_equity_payment_facts_without_attestation
FROM financial_facts AS fact
WHERE coalesce(to_jsonb(fact) ? 'equity_exercise_id', false)
  AND nullif(to_jsonb(fact)->>'equity_exercise_id', '') IS NOT NULL;

SELECT
  fact.tenant_id,
  fact.id AS financial_fact_id,
  fact.source_system,
  fact.source_record_id,
  fact.fact_type,
  fact.amount,
  fact.currency,
  fact.quality_status,
  fact.recognition_status,
  to_jsonb(fact)->>'equity_exercise_id' AS equity_exercise_id,
  fact.legal_entity_id,
  fact.contract_ref,
  fact.document_type,
  fact.document_id,
  fact.accounting_period,
  fact.source_version
FROM financial_facts AS fact
WHERE coalesce(to_jsonb(fact) ? 'equity_exercise_id', false)
  AND nullif(to_jsonb(fact)->>'equity_exercise_id', '') IS NOT NULL
ORDER BY fact.tenant_id, fact.created_at, fact.id;

COMMIT;
