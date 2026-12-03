-- Settlement-line contract provenance: exactly one ACTIVE contract per
-- tenant/person/currency covering the complete inclusive evaluation-cycle dates.
-- Historical rows are backfilled only where one unambiguous source exists.
BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'uq_employment_contracts_tenant_id_id_person'
       AND conrelid = 'employment_contracts'::regclass
  ) THEN
    ALTER TABLE employment_contracts
      ADD CONSTRAINT uq_employment_contracts_tenant_id_id_person
      UNIQUE (tenant_id, id, person_id);
  END IF;
END;
$$;

ALTER TABLE settlement_lines
  ADD COLUMN IF NOT EXISTS contract_id uuid,
  ADD COLUMN IF NOT EXISTS legal_entity_ref text;

-- Count every otherwise matching ACTIVE contract before checking entity data.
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
   AND ec.start_date <= cy.starts_at::date
   AND (ec.end_date IS NULL OR ec.end_date >= cy.ends_at::date)
  WHERE sl.contract_id IS NULL OR sl.legal_entity_ref IS NULL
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

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'fk_settlement_lines_contract_person'
       AND conrelid = 'settlement_lines'::regclass
  ) THEN
    ALTER TABLE settlement_lines
      ADD CONSTRAINT fk_settlement_lines_contract_person
      FOREIGN KEY (tenant_id, contract_id, person_id)
      REFERENCES employment_contracts (tenant_id, id, person_id);
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS idx_settlement_lines_contract_source
  ON settlement_lines (tenant_id, contract_id)
  WHERE contract_id IS NOT NULL;

CREATE OR REPLACE FUNCTION guard_settlement_line_contract_source()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  parent_status settlement_batch_status;
  candidate_count integer := 0;
  selected_contract_matches boolean := false;
BEGIN
  IF TG_OP = 'UPDATE'
     AND ROW(
       NEW.tenant_id, NEW.batch_id, NEW.ledger_id, NEW.person_id,
       NEW.amount, NEW.currency, NEW.contract_id, NEW.legal_entity_ref
     ) IS NOT DISTINCT FROM ROW(
       OLD.tenant_id, OLD.batch_id, OLD.ledger_id, OLD.person_id,
       OLD.amount, OLD.currency, OLD.contract_id, OLD.legal_entity_ref
     ) THEN
    RETURN NEW;
  END IF;

  SELECT status INTO parent_status
    FROM settlement_batches
   WHERE tenant_id = NEW.tenant_id AND id = NEW.batch_id
   FOR UPDATE;
  IF parent_status IS NULL THEN
    RAISE EXCEPTION 'SETTLEMENT_LINE_BATCH_NOT_FOUND' USING ERRCODE = '23503';
  END IF;
  IF parent_status <> 'DRAFT' THEN
    RAISE EXCEPTION 'SETTLEMENT_LINE_SOURCE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  IF NEW.contract_id IS NULL
     OR length(btrim(coalesce(NEW.legal_entity_ref, ''))) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'SETTLEMENT_LINE_CONTRACT_SOURCE_REQUIRED'
      USING ERRCODE = '23514';
  END IF;

  -- Blocks concurrent contract INSERTs through the person FK KEY SHARE lock.
  PERFORM p.id
    FROM people p
   WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.person_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SETTLEMENT_LINE_PERSON_NOT_FOUND' USING ERRCODE = '23503';
  END IF;

  -- Lock every contract for this person, not only current matches: a currently
  -- inactive/out-of-period contract could otherwise be amended into a match
  -- concurrently with this provenance check.
  PERFORM ec.id
    FROM employment_contracts ec
   WHERE ec.tenant_id = NEW.tenant_id
     AND ec.person_id = NEW.person_id
   ORDER BY ec.id
   FOR UPDATE OF ec;

  SELECT
    count(ec.id)::integer,
    coalesce(bool_or(
      ec.id = NEW.contract_id
      AND btrim(coalesce(ec.legal_entity, '')) = btrim(NEW.legal_entity_ref)
    ), false)
    INTO candidate_count, selected_contract_matches
    FROM settlement_batches sb
    JOIN evaluation_cycles cy
      ON cy.tenant_id = sb.tenant_id AND cy.id = sb.cycle_id
    JOIN amount_ledger al
      ON al.tenant_id = sb.tenant_id
     AND al.id = NEW.ledger_id
     AND al.person_id = NEW.person_id
     AND al.cycle_id = sb.cycle_id
     AND al.amount = NEW.amount
     AND upper(btrim(al.currency)) = upper(btrim(NEW.currency))
     AND al.status = 'LOCKED'
    JOIN employment_contracts ec
      ON ec.tenant_id = sb.tenant_id
     AND ec.person_id = NEW.person_id
     AND upper(btrim(ec.currency)) = upper(btrim(NEW.currency))
     AND ec.status = 'ACTIVE'
     AND ec.start_date <= cy.starts_at::date
     AND (ec.end_date IS NULL OR ec.end_date >= cy.ends_at::date)
   WHERE sb.tenant_id = NEW.tenant_id
     AND sb.id = NEW.batch_id
     AND upper(btrim(sb.currency)) = upper(btrim(NEW.currency));

  IF candidate_count <> 1 OR NOT selected_contract_matches THEN
    RAISE EXCEPTION 'SETTLEMENT_LINE_SOURCE_MISMATCH' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS settlement_line_contract_source_guard ON settlement_lines;
CREATE TRIGGER settlement_line_contract_source_guard
  BEFORE INSERT OR UPDATE OF
    tenant_id, batch_id, ledger_id, person_id, amount, currency,
    contract_id, legal_entity_ref
  ON settlement_lines
  FOR EACH ROW
  EXECUTE FUNCTION guard_settlement_line_contract_source();

CREATE OR REPLACE FUNCTION guard_settlement_line_source_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  parent_status settlement_batch_status;
BEGIN
  SELECT status INTO parent_status
    FROM settlement_batches
   WHERE tenant_id = OLD.tenant_id AND id = OLD.batch_id
   FOR UPDATE;
  -- Allow FK cascade when the parent batch itself is being deleted.
  IF NOT FOUND THEN RETURN OLD; END IF;
  IF parent_status <> 'DRAFT' THEN
    RAISE EXCEPTION 'SETTLEMENT_LINE_SOURCE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS settlement_line_source_delete_guard ON settlement_lines;
CREATE TRIGGER settlement_line_source_delete_guard
  BEFORE DELETE ON settlement_lines
  FOR EACH ROW
  EXECUTE FUNCTION guard_settlement_line_source_delete();

CREATE OR REPLACE FUNCTION guard_settlement_batch_source_complete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF (
    (TG_OP = 'UPDATE' AND OLD.status = 'DRAFT' AND NEW.status <> 'DRAFT')
    OR (TG_OP = 'INSERT' AND NEW.status <> 'DRAFT')
  ) AND NEW.status <> 'CANCELLED' THEN
    -- Lock parents in stable order to serialize contract insertions.
    PERFORM p.id
      FROM people p
     WHERE p.tenant_id = NEW.tenant_id
       AND p.id IN (
         SELECT DISTINCT sl.person_id
           FROM settlement_lines sl
          WHERE sl.tenant_id = NEW.tenant_id AND sl.batch_id = NEW.id
       )
     ORDER BY p.id
     FOR UPDATE OF p;

    -- Lock every existing contract for the batch's people, including inactive
    -- and out-of-period records that could be amended into a match concurrently.
    PERFORM ec.id
      FROM employment_contracts ec
      JOIN (
        SELECT DISTINCT sl.person_id
          FROM settlement_lines sl
         WHERE sl.tenant_id = NEW.tenant_id AND sl.batch_id = NEW.id
      ) batch_people ON batch_people.person_id = ec.person_id
     WHERE ec.tenant_id = NEW.tenant_id
     ORDER BY ec.person_id, ec.id
     FOR UPDATE OF ec;

    IF NOT EXISTS (
      SELECT 1 FROM settlement_lines sl
       WHERE sl.tenant_id = NEW.tenant_id AND sl.batch_id = NEW.id
    ) OR EXISTS (
      SELECT 1
        FROM settlement_lines sl
        JOIN evaluation_cycles cy
          ON cy.tenant_id = NEW.tenant_id AND cy.id = NEW.cycle_id
       WHERE sl.tenant_id = NEW.tenant_id
         AND sl.batch_id = NEW.id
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
                AND ec.start_date <= cy.starts_at::date
                AND (ec.end_date IS NULL OR ec.end_date >= cy.ends_at::date)
           ) <> 1
           OR NOT EXISTS (
             SELECT 1
               FROM employment_contracts ec
              WHERE ec.tenant_id = sl.tenant_id
                AND ec.id = sl.contract_id
                AND ec.person_id = sl.person_id
                AND upper(btrim(ec.currency)) = upper(btrim(sl.currency))
                AND ec.status = 'ACTIVE'
                AND ec.start_date <= cy.starts_at::date
                AND (ec.end_date IS NULL OR ec.end_date >= cy.ends_at::date)
                AND btrim(coalesce(ec.legal_entity, '')) = btrim(sl.legal_entity_ref)
           )
         )
    ) THEN
      RAISE EXCEPTION 'SETTLEMENT_BATCH_CONTRACT_SOURCE_INCOMPLETE'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS settlement_batch_source_complete_guard ON settlement_batches;
CREATE TRIGGER settlement_batch_source_complete_guard
  BEFORE INSERT OR UPDATE OF status ON settlement_batches
  FOR EACH ROW
  EXECUTE FUNCTION guard_settlement_batch_source_complete();

COMMENT ON FUNCTION guard_settlement_line_contract_source() IS
  'Validates one authoritative contract, ledger/person/cycle/currency/entity provenance and freezes source fields after DRAFT.';
COMMENT ON FUNCTION guard_settlement_batch_source_complete() IS
  'Blocks non-DRAFT batches unless every line retains one unique ACTIVE contract source; serializes contract source changes.';
COMMENT ON FUNCTION guard_settlement_line_source_delete() IS
  'Prevents deletion of settlement evidence after its parent batch has left DRAFT.';

COMMIT;
