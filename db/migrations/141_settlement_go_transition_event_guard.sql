-- 141: every D-07 decision transition must have exactly one matching
-- append-only event in the same transaction. Event insertion is bound to the
-- decision's current state/version and the preceding hash-chain link; a
-- decision write cannot commit without its corresponding event.
BEGIN;

DO $preflight$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM settlement_go_decisions decision
     WHERE (SELECT count(*)
              FROM settlement_go_events event
             WHERE event.tenant_id = decision.tenant_id
               AND event.decision_id = decision.id) <> decision.version
        OR NOT EXISTS (
          SELECT 1
            FROM settlement_go_events event
           WHERE event.tenant_id = decision.tenant_id
             AND event.decision_id = decision.id
             AND event.sequence = decision.version
        )
  ) THEN
    RAISE EXCEPTION 'SETTLEMENT_GO_EVENT_HISTORY_INCOMPLETE_PRE_MIGRATION'
      USING ERRCODE = '23514';
  END IF;
END
$preflight$;

CREATE OR REPLACE FUNCTION enforce_settlement_go_event_matches_decision()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_decision settlement_go_decisions%ROWTYPE;
  v_prior_hash char(64);
  v_expected_event_type text;
  v_expected_actor uuid;
  v_expected_role text;
  v_expected_stage text;
  v_expected_status text;
  v_expected_reason text;
BEGIN
  SELECT * INTO v_decision
    FROM settlement_go_decisions
   WHERE tenant_id = NEW.tenant_id
     AND id = NEW.decision_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SETTLEMENT_GO_EVENT_DECISION_NOT_FOUND'
      USING ERRCODE = '23503';
  END IF;

  IF NEW.sequence IS DISTINCT FROM v_decision.version THEN
    RAISE EXCEPTION 'SETTLEMENT_GO_EVENT_SEQUENCE_MISMATCH: event %, decision version %',
      NEW.sequence, v_decision.version
      USING ERRCODE = '23514';
  END IF;

  IF NEW.sequence = 1 THEN
    IF NEW.previous_hash IS NOT NULL THEN
      RAISE EXCEPTION 'SETTLEMENT_GO_EVENT_PREVIOUS_HASH_MISMATCH'
        USING ERRCODE = '23514';
    END IF;
  ELSE
    SELECT event_hash INTO v_prior_hash
      FROM settlement_go_events
     WHERE tenant_id = NEW.tenant_id
       AND decision_id = NEW.decision_id
       AND sequence = NEW.sequence - 1;

    IF NOT FOUND OR NEW.previous_hash IS DISTINCT FROM v_prior_hash THEN
      RAISE EXCEPTION 'SETTLEMENT_GO_EVENT_PREVIOUS_HASH_MISMATCH'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  CASE v_decision.status
    WHEN 'REQUESTED' THEN
      v_expected_event_type := 'REQUESTED';
      v_expected_actor := v_decision.requested_by;
      v_expected_role := 'TENANT_ADMIN';

      IF v_decision.version <> 1
         OR NEW.payload->>'pilotAcceptanceRunId' IS DISTINCT FROM v_decision.pilot_acceptance_run_id::text
         OR NEW.payload->>'cycleId' IS DISTINCT FROM v_decision.cycle_id::text
         OR NEW.payload->>'reportHash' IS DISTINCT FROM btrim(v_decision.report_hash)
         OR NEW.payload->>'sourceSnapshotHash' IS DISTINCT FROM btrim(v_decision.source_snapshot_hash)
         OR NEW.payload->>'evidenceManifestHash' IS DISTINCT FROM btrim(v_decision.evidence_manifest_hash)
         OR NEW.payload->'legalEntityRefs' IS DISTINCT FROM to_jsonb(v_decision.legal_entity_refs)
         OR NEW.payload->'currencies' IS DISTINCT FROM to_jsonb(v_decision.currencies)
         OR NEW.payload->'payoutScopes' IS DISTINCT FROM to_jsonb(v_decision.payout_scopes)
         OR (NEW.payload->>'effectiveFrom')::timestamptz IS DISTINCT FROM v_decision.effective_from
         OR (NEW.payload->>'expiresAt')::timestamptz IS DISTINCT FROM v_decision.expires_at
         OR (NEW.payload->>'requestedAt')::timestamptz IS DISTINCT FROM v_decision.requested_at
         OR (NEW.payload->>'createdAt')::timestamptz IS DISTINCT FROM v_decision.created_at
      THEN
        RAISE EXCEPTION 'SETTLEMENT_GO_REQUESTED_EVENT_PAYLOAD_MISMATCH'
          USING ERRCODE = '23514';
      END IF;

    WHEN 'FINANCE_APPROVED' THEN
      v_expected_event_type := 'FINANCE_APPROVED';
      v_expected_actor := v_decision.finance_approved_by;
      v_expected_role := 'FINANCE';
      v_expected_stage := 'FINANCE';
      v_expected_status := 'FINANCE_APPROVED';

    WHEN 'MANAGEMENT_APPROVED' THEN
      v_expected_event_type := 'MANAGEMENT_APPROVED';
      v_expected_actor := v_decision.management_approved_by;
      v_expected_role := 'MANAGEMENT';
      v_expected_stage := 'MANAGEMENT';
      v_expected_status := 'MANAGEMENT_APPROVED';

    WHEN 'APPROVED' THEN
      v_expected_event_type := 'LEGAL_APPROVED';
      v_expected_actor := v_decision.legal_approved_by;
      v_expected_role := 'LEGAL';
      v_expected_stage := 'LEGAL';
      v_expected_status := 'APPROVED';

    WHEN 'REJECTED' THEN
      v_expected_event_type := 'REJECTED';
      v_expected_actor := v_decision.rejected_by;
      v_expected_role := v_decision.rejected_stage;
      v_expected_stage := v_decision.rejected_stage;
      v_expected_reason := v_decision.rejection_reason;

    WHEN 'REVOKED' THEN
      v_expected_event_type := 'REVOKED';
      v_expected_actor := v_decision.revoked_by;
      v_expected_role := 'ADMIN';
      v_expected_reason := v_decision.revoke_reason;

    ELSE
      RAISE EXCEPTION 'SETTLEMENT_GO_EVENT_DECISION_STATE_UNSUPPORTED: %',
        v_decision.status
        USING ERRCODE = '23514';
  END CASE;

  IF NEW.event_type IS DISTINCT FROM v_expected_event_type
     OR NEW.actor_person_id IS DISTINCT FROM v_expected_actor
     OR NEW.actor_role IS DISTINCT FROM v_expected_role
  THEN
    RAISE EXCEPTION 'SETTLEMENT_GO_EVENT_ACTOR_OR_TYPE_MISMATCH'
      USING ERRCODE = '23514';
  END IF;

  IF v_expected_stage IS NOT NULL
     AND NEW.payload->>'stage' IS DISTINCT FROM v_expected_stage
  THEN
    RAISE EXCEPTION 'SETTLEMENT_GO_EVENT_STAGE_MISMATCH'
      USING ERRCODE = '23514';
  END IF;

  IF v_expected_status IS NOT NULL
     AND NEW.payload->>'status' IS DISTINCT FROM v_expected_status
  THEN
    RAISE EXCEPTION 'SETTLEMENT_GO_EVENT_STATUS_MISMATCH'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.event_type <> 'REQUESTED'
     AND (NEW.payload->>'version')::integer IS DISTINCT FROM NEW.sequence
  THEN
    RAISE EXCEPTION 'SETTLEMENT_GO_EVENT_VERSION_MISMATCH'
      USING ERRCODE = '23514';
  END IF;

  IF v_expected_reason IS NOT NULL
     AND NEW.payload->>'reason' IS DISTINCT FROM v_expected_reason
  THEN
    RAISE EXCEPTION 'SETTLEMENT_GO_EVENT_REASON_MISMATCH'
      USING ERRCODE = '23514';
  END IF;

  IF v_decision.status = 'REJECTED' THEN
    IF (v_decision.rejected_stage = 'FINANCE' AND v_decision.version <> 2)
       OR (v_decision.rejected_stage = 'MANAGEMENT' AND v_decision.version <> 3)
       OR (v_decision.rejected_stage = 'LEGAL' AND v_decision.version <> 4)
    THEN
      RAISE EXCEPTION 'SETTLEMENT_GO_REJECTION_VERSION_MISMATCH'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF v_decision.status = 'REVOKED' AND v_decision.version <> 5 THEN
    RAISE EXCEPTION 'SETTLEMENT_GO_REVOCATION_VERSION_MISMATCH'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER settlement_go_event_decision_guard
  BEFORE INSERT ON settlement_go_events
  FOR EACH ROW EXECUTE FUNCTION enforce_settlement_go_event_matches_decision();

CREATE OR REPLACE FUNCTION require_settlement_go_transition_event()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM settlement_go_events
     WHERE tenant_id = NEW.tenant_id
       AND decision_id = NEW.id
       AND sequence = NEW.version
  ) THEN
    RAISE EXCEPTION 'SETTLEMENT_GO_TRANSITION_EVENT_REQUIRED: decision %, version %',
      NEW.id, NEW.version
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER settlement_go_transition_event_required
  AFTER INSERT OR UPDATE ON settlement_go_decisions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION require_settlement_go_transition_event();

COMMENT ON TRIGGER settlement_go_event_decision_guard
  ON settlement_go_events IS
  'D-07: event sequence, state, actor attribution, payload and previous hash must match the locked decision row.';
COMMENT ON TRIGGER settlement_go_transition_event_required
  ON settlement_go_decisions IS
  'D-07: every decision insert/state transition must append its matching event before transaction commit.';

COMMIT;
