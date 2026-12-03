-- ---------------------------------------------------------------------------
-- D-07: bounty payout ownership is bound to the source obligation.
-- New bounty records require a nonblank legal entity. Legacy NULL/blank
-- bindings may be remediated exactly once; a valid binding is immutable.
-- ---------------------------------------------------------------------------

BEGIN;

ALTER TABLE bounties
  ADD COLUMN IF NOT EXISTS legal_entity_ref text;

CREATE OR REPLACE FUNCTION guard_bounty_legal_entity_ref()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.legal_entity_ref IS NULL
       OR length(btrim(NEW.legal_entity_ref)) NOT BETWEEN 1 AND 128 THEN
      RAISE EXCEPTION 'BOUNTY_LEGAL_ENTITY_REQUIRED'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.legal_entity_ref IS DISTINCT FROM NEW.legal_entity_ref THEN
    IF length(btrim(COALESCE(OLD.legal_entity_ref, ''))) > 0 THEN
      RAISE EXCEPTION 'BOUNTY_LEGAL_ENTITY_IMMUTABLE'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.legal_entity_ref IS NULL
       OR length(btrim(NEW.legal_entity_ref)) NOT BETWEEN 1 AND 128 THEN
      RAISE EXCEPTION 'BOUNTY_LEGAL_ENTITY_REQUIRED'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER bounty_legal_entity_guard
BEFORE INSERT OR UPDATE OF legal_entity_ref ON bounties
FOR EACH ROW
EXECUTE FUNCTION guard_bounty_legal_entity_ref();

COMMENT ON FUNCTION guard_bounty_legal_entity_ref() IS
  'D-07: requires entity on new bounties and freezes a valid binding; permits one-time legacy NULL/blank remediation.';

COMMIT;
