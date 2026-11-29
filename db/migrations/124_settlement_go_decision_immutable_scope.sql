-- D-07: lock the authorization payload and enforce one-way decision transitions.
BEGIN;

CREATE OR REPLACE FUNCTION enforce_settlement_go_decision_integrity()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'REQUESTED' OR NEW.version <> 1
       OR NEW.finance_approved_by IS NOT NULL OR NEW.finance_approved_at IS NOT NULL
       OR NEW.management_approved_by IS NOT NULL OR NEW.management_approved_at IS NOT NULL
       OR NEW.legal_approved_by IS NOT NULL OR NEW.legal_approved_at IS NOT NULL
       OR NEW.rejected_by IS NOT NULL OR NEW.rejected_at IS NOT NULL
       OR NEW.rejected_stage IS NOT NULL OR NEW.rejection_reason IS NOT NULL
       OR NEW.revoked_by IS NOT NULL OR NEW.revoked_at IS NOT NULL
       OR NEW.revoke_reason IS NOT NULL THEN
      RAISE EXCEPTION 'settlement GO decisions must be inserted as an unapproved REQUESTED decision'
        USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'settlement_go_decisions is an immutable audit record and cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  -- The request payload is the authorization itself. It must never be editable
  -- after the REQUESTED event has committed.
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.pilot_acceptance_run_id IS DISTINCT FROM OLD.pilot_acceptance_run_id
     OR NEW.cycle_id IS DISTINCT FROM OLD.cycle_id
     OR NEW.report_hash IS DISTINCT FROM OLD.report_hash
     OR NEW.source_snapshot_hash IS DISTINCT FROM OLD.source_snapshot_hash
     OR NEW.evidence_manifest_hash IS DISTINCT FROM OLD.evidence_manifest_hash
     OR NEW.legal_entity_refs IS DISTINCT FROM OLD.legal_entity_refs
     OR NEW.currencies IS DISTINCT FROM OLD.currencies
     OR NEW.payout_scopes IS DISTINCT FROM OLD.payout_scopes
     OR NEW.effective_from IS DISTINCT FROM OLD.effective_from
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
     OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
     OR NEW.requested_at IS DISTINCT FROM OLD.requested_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'settlement GO authorization scope is immutable after request'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'settlement GO decision version must advance exactly once'
      USING ERRCODE = '55000';
  END IF;

  IF NOT (
    (OLD.status = 'REQUESTED' AND NEW.status IN ('FINANCE_APPROVED', 'REJECTED')) OR
    (OLD.status = 'FINANCE_APPROVED' AND NEW.status IN ('MANAGEMENT_APPROVED', 'REJECTED')) OR
    (OLD.status = 'MANAGEMENT_APPROVED' AND NEW.status IN ('APPROVED', 'REJECTED')) OR
    (OLD.status = 'APPROVED' AND NEW.status = 'REVOKED')
  ) THEN
    RAISE EXCEPTION 'invalid settlement GO decision transition: % -> %', OLD.status, NEW.status
      USING ERRCODE = '55000';
  END IF;

  IF NEW.status = 'FINANCE_APPROVED' THEN
    IF OLD.finance_approved_by IS NOT NULL OR OLD.finance_approved_at IS NOT NULL
       OR NEW.finance_approved_by IS NULL OR NEW.finance_approved_at IS NULL
       OR NEW.management_approved_by IS DISTINCT FROM OLD.management_approved_by
       OR NEW.management_approved_at IS DISTINCT FROM OLD.management_approved_at
       OR NEW.legal_approved_by IS DISTINCT FROM OLD.legal_approved_by
       OR NEW.legal_approved_at IS DISTINCT FROM OLD.legal_approved_at
       OR NEW.rejected_by IS DISTINCT FROM OLD.rejected_by
       OR NEW.rejected_at IS DISTINCT FROM OLD.rejected_at
       OR NEW.rejected_stage IS DISTINCT FROM OLD.rejected_stage
       OR NEW.rejection_reason IS DISTINCT FROM OLD.rejection_reason
       OR NEW.revoked_by IS DISTINCT FROM OLD.revoked_by
       OR NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
       OR NEW.revoke_reason IS DISTINCT FROM OLD.revoke_reason THEN
      RAISE EXCEPTION 'invalid finance approval field transition'
        USING ERRCODE = '55000';
    END IF;
  ELSIF NEW.status = 'MANAGEMENT_APPROVED' THEN
    IF NEW.finance_approved_by IS DISTINCT FROM OLD.finance_approved_by
       OR NEW.finance_approved_at IS DISTINCT FROM OLD.finance_approved_at
       OR OLD.management_approved_by IS NOT NULL OR OLD.management_approved_at IS NOT NULL
       OR NEW.management_approved_by IS NULL OR NEW.management_approved_at IS NULL
       OR NEW.legal_approved_by IS DISTINCT FROM OLD.legal_approved_by
       OR NEW.legal_approved_at IS DISTINCT FROM OLD.legal_approved_at
       OR NEW.rejected_by IS DISTINCT FROM OLD.rejected_by
       OR NEW.rejected_at IS DISTINCT FROM OLD.rejected_at
       OR NEW.rejected_stage IS DISTINCT FROM OLD.rejected_stage
       OR NEW.rejection_reason IS DISTINCT FROM OLD.rejection_reason
       OR NEW.revoked_by IS DISTINCT FROM OLD.revoked_by
       OR NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
       OR NEW.revoke_reason IS DISTINCT FROM OLD.revoke_reason THEN
      RAISE EXCEPTION 'invalid management approval field transition'
        USING ERRCODE = '55000';
    END IF;
  ELSIF NEW.status = 'APPROVED' THEN
    IF NEW.finance_approved_by IS DISTINCT FROM OLD.finance_approved_by
       OR NEW.finance_approved_at IS DISTINCT FROM OLD.finance_approved_at
       OR NEW.management_approved_by IS DISTINCT FROM OLD.management_approved_by
       OR NEW.management_approved_at IS DISTINCT FROM OLD.management_approved_at
       OR OLD.legal_approved_by IS NOT NULL OR OLD.legal_approved_at IS NOT NULL
       OR NEW.legal_approved_by IS NULL OR NEW.legal_approved_at IS NULL
       OR NEW.rejected_by IS DISTINCT FROM OLD.rejected_by
       OR NEW.rejected_at IS DISTINCT FROM OLD.rejected_at
       OR NEW.rejected_stage IS DISTINCT FROM OLD.rejected_stage
       OR NEW.rejection_reason IS DISTINCT FROM OLD.rejection_reason
       OR NEW.revoked_by IS DISTINCT FROM OLD.revoked_by
       OR NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
       OR NEW.revoke_reason IS DISTINCT FROM OLD.revoke_reason THEN
      RAISE EXCEPTION 'invalid legal approval field transition'
        USING ERRCODE = '55000';
    END IF;
  ELSIF NEW.status = 'REJECTED' THEN
    IF OLD.rejected_by IS NOT NULL OR OLD.rejected_at IS NOT NULL
       OR NEW.rejected_by IS NULL OR NEW.rejected_at IS NULL
       OR NEW.rejected_stage IS NULL OR NEW.rejection_reason IS NULL
       OR length(trim(NEW.rejection_reason)) < 3
       OR NEW.finance_approved_by IS DISTINCT FROM OLD.finance_approved_by
       OR NEW.finance_approved_at IS DISTINCT FROM OLD.finance_approved_at
       OR NEW.management_approved_by IS DISTINCT FROM OLD.management_approved_by
       OR NEW.management_approved_at IS DISTINCT FROM OLD.management_approved_at
       OR NEW.legal_approved_by IS DISTINCT FROM OLD.legal_approved_by
       OR NEW.legal_approved_at IS DISTINCT FROM OLD.legal_approved_at
       OR NEW.revoked_by IS DISTINCT FROM OLD.revoked_by
       OR NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
       OR NEW.revoke_reason IS DISTINCT FROM OLD.revoke_reason THEN
      RAISE EXCEPTION 'invalid rejection field transition'
        USING ERRCODE = '55000';
    END IF;
    IF (OLD.status = 'REQUESTED' AND NEW.rejected_stage <> 'FINANCE')
       OR (OLD.status = 'FINANCE_APPROVED' AND NEW.rejected_stage <> 'MANAGEMENT')
       OR (OLD.status = 'MANAGEMENT_APPROVED' AND NEW.rejected_stage <> 'LEGAL') THEN
      RAISE EXCEPTION 'rejection stage does not match decision state'
        USING ERRCODE = '55000';
    END IF;
  ELSIF NEW.status = 'REVOKED' THEN
    IF OLD.revoked_by IS NOT NULL OR OLD.revoked_at IS NOT NULL
       OR NEW.revoked_by IS NULL OR NEW.revoked_at IS NULL
       OR NEW.revoke_reason IS NULL OR length(trim(NEW.revoke_reason)) < 3
       OR NEW.finance_approved_by IS DISTINCT FROM OLD.finance_approved_by
       OR NEW.finance_approved_at IS DISTINCT FROM OLD.finance_approved_at
       OR NEW.management_approved_by IS DISTINCT FROM OLD.management_approved_by
       OR NEW.management_approved_at IS DISTINCT FROM OLD.management_approved_at
       OR NEW.legal_approved_by IS DISTINCT FROM OLD.legal_approved_by
       OR NEW.legal_approved_at IS DISTINCT FROM OLD.legal_approved_at
       OR NEW.rejected_by IS DISTINCT FROM OLD.rejected_by
       OR NEW.rejected_at IS DISTINCT FROM OLD.rejected_at
       OR NEW.rejected_stage IS DISTINCT FROM OLD.rejected_stage
       OR NEW.rejection_reason IS DISTINCT FROM OLD.rejection_reason THEN
      RAISE EXCEPTION 'invalid revocation field transition'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER settlement_go_decision_integrity
  BEFORE INSERT OR UPDATE OR DELETE ON settlement_go_decisions
  FOR EACH ROW EXECUTE FUNCTION enforce_settlement_go_decision_integrity();

COMMIT;
