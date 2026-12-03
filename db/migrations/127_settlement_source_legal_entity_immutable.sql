-- ---------------------------------------------------------------------------
-- D-07: legal-entity ownership of payout source records is a stable binding.
-- New employment contracts and equity grants must carry a nonblank entity.
-- Legacy NULL/blank bindings can be remediated once to a nonblank value; once
-- a valid entity is bound, the value cannot be changed or cleared.
-- ---------------------------------------------------------------------------

BEGIN;

CREATE OR REPLACE FUNCTION guard_employment_contract_legal_entity()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.legal_entity IS NULL
       OR length(btrim(NEW.legal_entity)) NOT BETWEEN 1 AND 128 THEN
      RAISE EXCEPTION 'CONTRACT_LEGAL_ENTITY_REQUIRED'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.legal_entity IS DISTINCT FROM NEW.legal_entity THEN
    IF length(btrim(COALESCE(OLD.legal_entity, ''))) > 0 THEN
      RAISE EXCEPTION 'EMPLOYMENT_CONTRACT_LEGAL_ENTITY_IMMUTABLE'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.legal_entity IS NULL
       OR length(btrim(NEW.legal_entity)) NOT BETWEEN 1 AND 128 THEN
      RAISE EXCEPTION 'CONTRACT_LEGAL_ENTITY_REQUIRED'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER employment_contract_legal_entity_guard
BEFORE INSERT OR UPDATE OF legal_entity ON employment_contracts
FOR EACH ROW
EXECUTE FUNCTION guard_employment_contract_legal_entity();

CREATE OR REPLACE FUNCTION guard_equity_grant_legal_entity_ref()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.legal_entity_ref IS NULL
       OR length(btrim(NEW.legal_entity_ref)) NOT BETWEEN 1 AND 128 THEN
      RAISE EXCEPTION 'EQUITY_GRANT_LEGAL_ENTITY_REQUIRED'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.legal_entity_ref IS DISTINCT FROM NEW.legal_entity_ref THEN
    IF length(btrim(COALESCE(OLD.legal_entity_ref, ''))) > 0 THEN
      RAISE EXCEPTION 'EQUITY_GRANT_LEGAL_ENTITY_IMMUTABLE'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.legal_entity_ref IS NULL
       OR length(btrim(NEW.legal_entity_ref)) NOT BETWEEN 1 AND 128 THEN
      RAISE EXCEPTION 'EQUITY_GRANT_LEGAL_ENTITY_REQUIRED'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER equity_grant_legal_entity_guard
BEFORE INSERT OR UPDATE OF legal_entity_ref ON equity_grants
FOR EACH ROW
EXECUTE FUNCTION guard_equity_grant_legal_entity_ref();

COMMENT ON FUNCTION guard_employment_contract_legal_entity() IS
  'D-07: requires entity on new employment contracts and freezes a valid binding; permits one-time legacy NULL/blank remediation.';
COMMENT ON FUNCTION guard_equity_grant_legal_entity_ref() IS
  'D-07: requires entity on new equity grants and freezes a valid binding; permits one-time legacy NULL remediation.';

COMMIT;
