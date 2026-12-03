-- 133: make database-side contract coverage match the application's UTC calendar-day semantics.
-- PostgreSQL timestamptz-to-date casts otherwise depend on the session TimeZone.
BEGIN;

CREATE OR REPLACE FUNCTION settlement_utc_calendar_day(value timestamptz)
RETURNS date
LANGUAGE sql
IMMUTABLE
STRICT
PARALLEL SAFE
AS $$
  SELECT (value AT TIME ZONE 'UTC')::date
$$;

-- Rebuild the two migration-132 guards without modifying the immutable 132 file.
DO $rewrite_contract_guards$
DECLARE
  guard_name text;
  definition text;
  rewritten text;
BEGIN
  FOREACH guard_name IN ARRAY ARRAY[
    'guard_settlement_line_contract_source',
    'guard_settlement_batch_source_complete'
  ] LOOP
    SELECT pg_get_functiondef(p.oid)
      INTO definition
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = guard_name
       AND p.pronargs = 0;

    IF definition IS NULL THEN
      RAISE EXCEPTION 'migration 133 cannot find guard function %', guard_name;
    END IF;

    rewritten := replace(
      definition,
      'ec.start_date <= cy.starts_at::date',
      'settlement_utc_calendar_day(ec.start_date) <= settlement_utc_calendar_day(cy.starts_at)'
    );
    rewritten := replace(
      rewritten,
      'ec.end_date >= cy.ends_at::date',
      'settlement_utc_calendar_day(ec.end_date) >= settlement_utc_calendar_day(cy.ends_at)'
    );

    IF rewritten = definition
       OR position('ec.start_date <= cy.starts_at::date' IN rewritten) > 0
       OR position('ec.end_date >= cy.ends_at::date' IN rewritten) > 0 THEN
      RAISE EXCEPTION
        'migration 133 could not replace every session-dependent date comparison in %',
        guard_name;
    END IF;

    EXECUTE rewritten;
  END LOOP;
END
$rewrite_contract_guards$;

-- Existing snapshots are retained only if they remain exactly authoritative
-- under explicit UTC calendar dates. Ambiguous or drifted history blocks upgrade.
DO $validate_existing_bindings$
DECLARE
  invalid_count bigint;
BEGIN
  SELECT count(*) INTO invalid_count
    FROM settlement_lines sl
    JOIN settlement_batches sb
      ON sb.tenant_id = sl.tenant_id AND sb.id = sl.batch_id
    JOIN evaluation_cycles cy
      ON cy.tenant_id = sb.tenant_id AND cy.id = sb.cycle_id
   WHERE (sl.contract_id IS NOT NULL OR sl.legal_entity_ref IS NOT NULL)
     AND (
       sl.contract_id IS NULL
       OR length(btrim(coalesce(sl.legal_entity_ref, ''))) NOT BETWEEN 1 AND 128
       OR (
         SELECT count(*)
           FROM employment_contracts ec
          WHERE ec.tenant_id = sl.tenant_id
            AND ec.person_id = sl.person_id
            AND upper(btrim(ec.currency)) = upper(btrim(sl.currency))
            AND ec.status = 'ACTIVE'
            AND settlement_utc_calendar_day(ec.start_date)
                <= settlement_utc_calendar_day(cy.starts_at)
            AND (
              ec.end_date IS NULL
              OR settlement_utc_calendar_day(ec.end_date)
                 >= settlement_utc_calendar_day(cy.ends_at)
            )
       ) <> 1
       OR NOT EXISTS (
         SELECT 1
           FROM employment_contracts ec
          WHERE ec.tenant_id = sl.tenant_id
            AND ec.id = sl.contract_id
            AND ec.person_id = sl.person_id
            AND upper(btrim(ec.currency)) = upper(btrim(sl.currency))
            AND ec.status = 'ACTIVE'
            AND settlement_utc_calendar_day(ec.start_date)
                <= settlement_utc_calendar_day(cy.starts_at)
            AND (
              ec.end_date IS NULL
              OR settlement_utc_calendar_day(ec.end_date)
                 >= settlement_utc_calendar_day(cy.ends_at)
            )
            AND btrim(coalesce(ec.legal_entity, '')) = btrim(sl.legal_entity_ref)
       )
     );

  IF invalid_count > 0 THEN
    RAISE EXCEPTION
      'SETTLEMENT_CONTRACT_UTC_PROVENANCE_DRIFT: % existing bound line(s) require manual reconciliation',
      invalid_count;
  END IF;
END
$validate_existing_bindings$;

-- Retry backfill only for wholly unbound DRAFT rows; closed batches are not
-- silently rewritten and remain NO-GO pending authorized reconciliation.
WITH candidate_matches AS (
  SELECT
    sl.tenant_id,
    sl.id AS settlement_line_id,
    ec.id AS contract_id,
    btrim(coalesce(ec.legal_entity, '')) AS legal_entity_ref,
    count(*) OVER (PARTITION BY sl.tenant_id, sl.id) AS match_count
  FROM settlement_lines sl
  JOIN settlement_batches sb
    ON sb.tenant_id = sl.tenant_id AND sb.id = sl.batch_id
  JOIN evaluation_cycles cy
    ON cy.tenant_id = sb.tenant_id AND cy.id = sb.cycle_id
  JOIN employment_contracts ec
    ON ec.tenant_id = sl.tenant_id
   AND ec.person_id = sl.person_id
   AND ec.status = 'ACTIVE'
   AND upper(btrim(ec.currency)) = upper(btrim(sl.currency))
   AND settlement_utc_calendar_day(ec.start_date)
       <= settlement_utc_calendar_day(cy.starts_at)
   AND (
     ec.end_date IS NULL
     OR settlement_utc_calendar_day(ec.end_date)
        >= settlement_utc_calendar_day(cy.ends_at)
   )
  WHERE sl.contract_id IS NULL
    AND sl.legal_entity_ref IS NULL
    AND sb.status = 'DRAFT'
),
unambiguous_matches AS (
  SELECT tenant_id, settlement_line_id, contract_id, legal_entity_ref
    FROM candidate_matches
   WHERE match_count = 1
     AND length(legal_entity_ref) BETWEEN 1 AND 128
)
UPDATE settlement_lines sl
   SET contract_id = um.contract_id,
       legal_entity_ref = um.legal_entity_ref
  FROM unambiguous_matches um
 WHERE sl.tenant_id = um.tenant_id
   AND sl.id = um.settlement_line_id;

COMMENT ON FUNCTION settlement_utc_calendar_day(timestamptz) IS
  'Returns the UTC calendar date for settlement contract provenance independent of PostgreSQL session TimeZone.';

COMMIT;
