-- Settlement-line contract provenance (exactly-one contract per person/currency/cycle).
-- Historical rows are backfilled only when the source contract is unambiguous.
-- Unresolved legacy rows remain NULL and are blocked from leaving DRAFT / D-07 GO.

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

-- Preserve historical evidence only when one contract exactly covers the
-- full cycle for the same person and currency. Do not guess on gaps/overlaps.
WITH candidate_matches AS (
  SELECT
    sl.tenant_id,
    sl.id AS settlement_line_id,
    ec.id AS contract_id,
    btrim(ec.legal_entity) AS legal_entity_ref,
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
   AND ec.start_date <= cy.starts_at
   AND (ec.end_date IS NULL OR ec.end_date >= cy.ends_at)
   AND length(btrim(coalesce(ec.legal_entity, ''))) > 0
  WHERE sl.contract_id IS NULL OR sl.legal_entity_ref IS NULL
),
unambiguous_matches AS (
  SELECT tenant_id, settlement_line_id, contract_id, legal_entity_ref
  FROM candidate_matches
  WHERE match_count = 1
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
  valid_source boolean;
BEGIN
  -- Ordinary lifecycle updates (e.g. status/active) do not rewrite provenance.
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

  -- Serialize source edits against batch state transitions.
  SELECT status INTO parent_status
    FROM settlement_batches
   WHERE tenant_id = NEW.tenant_id AND id = NEW.batch_id
   FOR UPDATE;
  IF parent_status IS NULL THEN
    RAISE EXCEPTION 'SETTLEMENT_LINE_BATCH_NOT_FOUND' USING ERRCODE = '23503';
  END IF;
  IF parent_status <> 'DRAFT' THEN
    RAISE EXCEPTION 'SETTLEMENT_LINE_SOURCE_IMMUTABLE'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.contract_id IS NULL
     OR length(btrim(coalesce(NEW.legal_entity_ref, ''))) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'SETTLEMENT_LINE_CONTRACT_SOURCE_REQUIRED'
      USING ERRCODE = '23514';
  END IF;

  SELECT EXISTS (
    SELECT 1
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
       AND ec.id = NEW.contract_id
       AND ec.person_id = NEW.person_id
       AND upper(btrim(ec.currency)) = upper(btrim(NEW.currency))
       AND ec.status = 'ACTIVE'
       AND ec.start_date <= cy.starts_at
       AND (ec.end_date IS NULL OR ec.end_date >= cy.ends_at)
       AND btrim(ec.legal_entity) = btrim(NEW.legal_entity_ref)
     WHERE sb.tenant_id = NEW.tenant_id
       AND sb.id = NEW.batch_id
       AND upper(btrim(sb.currency)) = upper(btrim(NEW.currency))
  ) INTO valid_source;

  IF NOT valid_source THEN
    RAISE EXCEPTION 'SETTLEMENT_LINE_SOURCE_MISMATCH'
      USING ERRCODE = '23514';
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

CREATE OR REPLACE FUNCTION guard_settlement_batch_source_complete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status = 'DRAFT'
     AND NEW.status <> 'DRAFT'
     AND NEW.status <> 'CANCELLED'
     AND EXISTS (
       SELECT 1
         FROM settlement_lines sl
        WHERE sl.tenant_id = NEW.tenant_id
          AND sl.batch_id = NEW.id
          AND (
            sl.contract_id IS NULL
            OR length(btrim(coalesce(sl.legal_entity_ref, ''))) NOT BETWEEN 1 AND 128
          )
     ) THEN
    RAISE EXCEPTION 'SETTLEMENT_BATCH_CONTRACT_SOURCE_INCOMPLETE'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS settlement_batch_source_complete_guard ON settlement_batches;
CREATE TRIGGER settlement_batch_source_complete_guard
  BEFORE UPDATE OF status ON settlement_batches
  FOR EACH ROW
  EXECUTE FUNCTION guard_settlement_batch_source_complete();

COMMENT ON FUNCTION guard_settlement_line_contract_source() IS
  'Validates settlement line ledger/person/cycle/contract/currency/entity provenance and freezes source fields after DRAFT.';
COMMENT ON FUNCTION guard_settlement_batch_source_complete() IS
  'Prevents a settlement batch with unresolved contract provenance from leaving DRAFT (cancellation remains possible).';

COMMIT;
