-- 135: Only OPTION grants may enter the EquityExercise lifecycle.
--
-- RSU share release and SAR cash settlement have different economic and tax
-- semantics. The current EquityExercise amount is units × strike price and is
-- therefore an option-exercise calculation only. Fail closed at the database
-- boundary so a direct SQL write cannot move RSU/SAR grants into this workflow.

BEGIN;

CREATE OR REPLACE FUNCTION guard_option_only_equity_exercise()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_grant_type text;
BEGIN
  SELECT grant_type
    INTO v_grant_type
    FROM equity_grants
   WHERE tenant_id = NEW.tenant_id
     AND id = NEW.grant_id
   FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'EQUITY_EXERCISE_GRANT_NOT_FOUND'
      USING ERRCODE = '23503';
  END IF;

  IF v_grant_type <> 'OPTION' THEN
    RAISE EXCEPTION 'EQ_EXERCISE_OPTION_ONLY'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS equity_exercises_option_only_guard
  ON equity_exercises;

CREATE TRIGGER equity_exercises_option_only_guard
  BEFORE INSERT OR UPDATE ON equity_exercises
  FOR EACH ROW
  EXECUTE FUNCTION guard_option_only_equity_exercise();

COMMENT ON FUNCTION guard_option_only_equity_exercise() IS
  'Migration 135: RSU release and SAR cash settlement must not use the OPTION-only EquityExercise formula/state machine.';

COMMIT;
