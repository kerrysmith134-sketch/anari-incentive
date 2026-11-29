-- ---------------------------------------------------------------------------
-- D-07: each incentive award obligation is owned by one immutable legal entity.
-- New rows must carry a nonblank binding. Historical NULL/blank rows may be
-- remediated once; once valid, the source entity cannot be changed.
-- ---------------------------------------------------------------------------

BEGIN;

ALTER TABLE incentive_award_lines
  ADD COLUMN IF NOT EXISTS legal_entity_ref text;

CREATE OR REPLACE FUNCTION guard_incentive_award_line_legal_entity_ref()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.legal_entity_ref IS NULL
       OR length(btrim(NEW.legal_entity_ref)) NOT BETWEEN 1 AND 128 THEN
      RAISE EXCEPTION 'AWARD_LINE_LEGAL_ENTITY_REQUIRED'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.legal_entity_ref IS DISTINCT FROM NEW.legal_entity_ref THEN
    IF length(btrim(COALESCE(OLD.legal_entity_ref, ''))) > 0 THEN
      RAISE EXCEPTION 'AWARD_LINE_LEGAL_ENTITY_IMMUTABLE'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.legal_entity_ref IS NULL
       OR length(btrim(NEW.legal_entity_ref)) NOT BETWEEN 1 AND 128 THEN
      RAISE EXCEPTION 'AWARD_LINE_LEGAL_ENTITY_REQUIRED'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER incentive_award_line_legal_entity_guard
BEFORE INSERT OR UPDATE OF legal_entity_ref ON incentive_award_lines
FOR EACH ROW
EXECUTE FUNCTION guard_incentive_award_line_legal_entity_ref();

COMMENT ON FUNCTION guard_incentive_award_line_legal_entity_ref() IS
  'D-07: requires an entity on new award lines and freezes valid ownership; permits one-time legacy NULL/blank remediation.';

COMMIT;
