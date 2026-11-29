-- ---------------------------------------------------------------------------
-- D-07: immutable authorization binding.
--
-- Approval state and revocation metadata may change through the ordered
-- workflow, but the request's pilot snapshot, legal entities, currencies,
-- payout scopes and effective window are immutable after REQUESTED.
-- Every approved decision is checked against its append-only REQUESTED event.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION reject_settlement_go_authorization_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(
    NEW.id,
    NEW.tenant_id,
    NEW.pilot_acceptance_run_id,
    NEW.cycle_id,
    NEW.report_hash,
    NEW.source_snapshot_hash,
    NEW.evidence_manifest_hash,
    NEW.legal_entity_refs,
    NEW.currencies,
    NEW.payout_scopes,
    NEW.effective_from,
    NEW.expires_at,
    NEW.requested_by,
    NEW.requested_at,
    NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.id,
    OLD.tenant_id,
    OLD.pilot_acceptance_run_id,
    OLD.cycle_id,
    OLD.report_hash,
    OLD.source_snapshot_hash,
    OLD.evidence_manifest_hash,
    OLD.legal_entity_refs,
    OLD.currencies,
    OLD.payout_scopes,
    OLD.effective_from,
    OLD.expires_at,
    OLD.requested_by,
    OLD.requested_at,
    OLD.created_at
  ) THEN
    RAISE EXCEPTION 'settlement GO authorization binding is immutable'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER settlement_go_authorization_immutable
  BEFORE UPDATE ON settlement_go_decisions
  FOR EACH ROW EXECUTE FUNCTION reject_settlement_go_authorization_mutation();

COMMENT ON TRIGGER settlement_go_authorization_immutable
  ON settlement_go_decisions IS
  'Prevents post-request changes to pilot evidence, entity/currency/payout scope and validity window; ordered approval/rejection/revocation metadata remains mutable.';
