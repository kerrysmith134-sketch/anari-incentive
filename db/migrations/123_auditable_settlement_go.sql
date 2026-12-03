-- D-07: persist pilot acceptance evidence and the auditable settlement GO control plane.
BEGIN;

CREATE TABLE pilot_acceptance_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  cycle_id uuid NOT NULL,
  verdict text NOT NULL CHECK (verdict IN ('PASS','FAIL')),
  report_hash char(64) NOT NULL CHECK (report_hash ~ '^[0-9a-f]{64}$'),
  source_snapshot_hash char(64) NOT NULL CHECK (source_snapshot_hash ~ '^[0-9a-f]{64}$'),
  evidence_manifest_hash char(64) NOT NULL CHECK (evidence_manifest_hash ~ '^[0-9a-f]{64}$'),
  report jsonb NOT NULL,
  input_snapshot jsonb NOT NULL,
  recorded_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, cycle_id, report_hash),
  FOREIGN KEY (tenant_id, cycle_id) REFERENCES evaluation_cycles(tenant_id, id),
  FOREIGN KEY (tenant_id, recorded_by) REFERENCES people(tenant_id, id),
  CHECK (verdict <> 'PASS' OR report->>'pass' = 'true')
);

CREATE INDEX idx_pilot_acceptance_latest
  ON pilot_acceptance_runs(tenant_id, cycle_id, created_at DESC);

CREATE TABLE settlement_go_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  pilot_acceptance_run_id uuid NOT NULL,
  cycle_id uuid NOT NULL,
  report_hash char(64) NOT NULL CHECK (report_hash ~ '^[0-9a-f]{64}$'),
  source_snapshot_hash char(64) NOT NULL CHECK (source_snapshot_hash ~ '^[0-9a-f]{64}$'),
  evidence_manifest_hash char(64) NOT NULL CHECK (evidence_manifest_hash ~ '^[0-9a-f]{64}$'),
  legal_entity_refs text[] NOT NULL CHECK (cardinality(legal_entity_refs) > 0),
  currencies text[] NOT NULL CHECK (cardinality(currencies) > 0),
  payout_scopes text[] NOT NULL CHECK (
    cardinality(payout_scopes) > 0 AND
    payout_scopes <@ ARRAY[
      'INCENTIVE_AWARD','SETTLEMENT_BATCH','PAYROLL','STRATEGIC_POOL','BOUNTY'
    ]::text[]
  ),
  effective_from timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'REQUESTED'
    CHECK (status IN (
      'REQUESTED','FINANCE_APPROVED','MANAGEMENT_APPROVED',
      'APPROVED','REJECTED','REVOKED'
    )),
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  finance_approved_by uuid,
  finance_approved_at timestamptz,
  management_approved_by uuid,
  management_approved_at timestamptz,
  legal_approved_by uuid,
  legal_approved_at timestamptz,
  rejected_by uuid,
  rejected_at timestamptz,
  rejected_stage text CHECK (rejected_stage IS NULL OR rejected_stage IN ('FINANCE','MANAGEMENT','LEGAL')),
  rejection_reason text,
  revoked_by uuid,
  revoked_at timestamptz,
  revoke_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, pilot_acceptance_run_id)
    REFERENCES pilot_acceptance_runs(tenant_id, id),
  FOREIGN KEY (tenant_id, cycle_id)
    REFERENCES evaluation_cycles(tenant_id, id),
  FOREIGN KEY (tenant_id, requested_by) REFERENCES people(tenant_id, id),
  FOREIGN KEY (tenant_id, finance_approved_by) REFERENCES people(tenant_id, id),
  FOREIGN KEY (tenant_id, management_approved_by) REFERENCES people(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_approved_by) REFERENCES people(tenant_id, id),
  FOREIGN KEY (tenant_id, rejected_by) REFERENCES people(tenant_id, id),
  FOREIGN KEY (tenant_id, revoked_by) REFERENCES people(tenant_id, id),
  CHECK (expires_at > effective_from),
  CHECK (finance_approved_by IS NULL OR finance_approved_by <> requested_by),
  CHECK (management_approved_by IS NULL OR management_approved_by <> requested_by),
  CHECK (legal_approved_by IS NULL OR legal_approved_by <> requested_by),
  CHECK (finance_approved_by IS NULL OR management_approved_by IS NULL OR finance_approved_by <> management_approved_by),
  CHECK (finance_approved_by IS NULL OR legal_approved_by IS NULL OR finance_approved_by <> legal_approved_by),
  CHECK (management_approved_by IS NULL OR legal_approved_by IS NULL OR management_approved_by <> legal_approved_by),
  CHECK (
    status NOT IN ('FINANCE_APPROVED','MANAGEMENT_APPROVED','APPROVED') OR
    (finance_approved_by IS NOT NULL AND finance_approved_at IS NOT NULL)
  ),
  CHECK (
    status NOT IN ('MANAGEMENT_APPROVED','APPROVED') OR
    (management_approved_by IS NOT NULL AND management_approved_at IS NOT NULL)
  ),
  CHECK (
    status <> 'APPROVED' OR
    (legal_approved_by IS NOT NULL AND legal_approved_at IS NOT NULL)
  ),
  CHECK (
    status <> 'REJECTED' OR
    (rejected_by IS NOT NULL AND rejected_at IS NOT NULL AND rejected_stage IS NOT NULL AND length(trim(rejection_reason)) >= 3)
  ),
  CHECK (
    status <> 'REVOKED' OR
    (revoked_by IS NOT NULL AND revoked_at IS NOT NULL AND length(trim(revoke_reason)) >= 3)
  )
);

CREATE UNIQUE INDEX uq_settlement_go_inflight_tenant
  ON settlement_go_decisions(tenant_id)
  WHERE status IN ('REQUESTED','FINANCE_APPROVED','MANAGEMENT_APPROVED');

CREATE INDEX idx_settlement_go_active_lookup
  ON settlement_go_decisions(tenant_id, status, effective_from, expires_at);

CREATE TABLE settlement_go_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  decision_id uuid NOT NULL,
  sequence integer NOT NULL CHECK (sequence > 0),
  event_type text NOT NULL CHECK (event_type IN (
    'REQUESTED','FINANCE_APPROVED','MANAGEMENT_APPROVED',
    'LEGAL_APPROVED','REJECTED','REVOKED'
  )),
  actor_person_id uuid NOT NULL,
  actor_role text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  previous_hash char(64) CHECK (previous_hash IS NULL OR previous_hash ~ '^[0-9a-f]{64}$'),
  event_hash char(64) NOT NULL CHECK (event_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, decision_id, sequence),
  FOREIGN KEY (tenant_id, decision_id) REFERENCES settlement_go_decisions(tenant_id, id),
  FOREIGN KEY (tenant_id, actor_person_id) REFERENCES people(tenant_id, id)
);

CREATE OR REPLACE FUNCTION reject_settlement_go_append_only_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only and cannot be updated or deleted', TG_TABLE_NAME
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER pilot_acceptance_runs_immutable
  BEFORE UPDATE OR DELETE ON pilot_acceptance_runs
  FOR EACH ROW EXECUTE FUNCTION reject_settlement_go_append_only_mutation();

CREATE TRIGGER settlement_go_events_immutable
  BEFORE UPDATE OR DELETE ON settlement_go_events
  FOR EACH ROW EXECUTE FUNCTION reject_settlement_go_append_only_mutation();

ALTER TABLE pilot_acceptance_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE pilot_acceptance_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_or_platform_isolation ON pilot_acceptance_runs
  USING (
    tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
    OR current_setting('app.platform_admin', true) = 'on'
  )
  WITH CHECK (
    tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
    OR current_setting('app.platform_admin', true) = 'on'
  );

ALTER TABLE settlement_go_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE settlement_go_decisions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_or_platform_isolation ON settlement_go_decisions
  USING (
    tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
    OR current_setting('app.platform_admin', true) = 'on'
  )
  WITH CHECK (
    tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
    OR current_setting('app.platform_admin', true) = 'on'
  );

ALTER TABLE settlement_go_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE settlement_go_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_or_platform_isolation ON settlement_go_events
  USING (
    tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
    OR current_setting('app.platform_admin', true) = 'on'
  )
  WITH CHECK (
    tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
    OR current_setting('app.platform_admin', true) = 'on'
  );

COMMENT ON TABLE pilot_acceptance_runs IS
  'Immutable snapshot of a persisted NPV2-009 shadow-cycle acceptance report and its source/evidence hashes.';
COMMENT ON TABLE settlement_go_decisions IS
  'D-07 formal settlement authorization; ordered finance, management and legal approvals, explicit scope and expiry.';
COMMENT ON TABLE settlement_go_events IS
  'Append-only SHA-256 hash-chained audit events for every settlement GO request, approval, rejection and revocation.';

COMMIT;
