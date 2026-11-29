-- ---------------------------------------------------------------------------
-- D-07: award batch membership and amounts must be frozen before payout scope.
-- A batch's line set is editable only while the parent batch is DRAFT. Every
-- line mutation locks the parent row so it cannot race a DRAFT -> SUBMITTED
-- transition and sneak a new line into an already approved/exportable batch.
-- ---------------------------------------------------------------------------

BEGIN;

CREATE OR REPLACE FUNCTION guard_incentive_award_line_batch_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_tenant_id uuid;
  v_batch_id uuid;
  v_status text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_tenant_id := OLD.tenant_id;
    v_batch_id := OLD.batch_id;
  ELSE
    v_tenant_id := NEW.tenant_id;
    v_batch_id := NEW.batch_id;
  END IF;

  IF TG_OP = 'UPDATE'
     AND (
       NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.batch_id IS DISTINCT FROM OLD.batch_id
     ) THEN
    RAISE EXCEPTION 'AWARD_LINE_MEMBERSHIP_IMMUTABLE'
      USING ERRCODE = '23514';
  END IF;

  SELECT status
    INTO v_status
    FROM incentive_award_batches
   WHERE tenant_id = v_tenant_id
     AND id = v_batch_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'AWARD_LINE_BATCH_NOT_FOUND'
      USING ERRCODE = '23503';
  END IF;

  IF v_status <> 'DRAFT' THEN
    RAISE EXCEPTION 'AWARD_LINE_BATCH_IMMUTABLE'
      USING ERRCODE = '23514';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER incentive_award_line_batch_mutation_guard
BEFORE INSERT OR UPDATE OR DELETE ON incentive_award_lines
FOR EACH ROW
EXECUTE FUNCTION guard_incentive_award_line_batch_mutation();

COMMENT ON FUNCTION guard_incentive_award_line_batch_mutation() IS
  'D-07: serializes award line mutations against parent batch state changes and freezes line membership/content after DRAFT.';

COMMIT;
