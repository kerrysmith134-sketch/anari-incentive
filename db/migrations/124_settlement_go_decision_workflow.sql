-- 124: auditable, tenant-scoped, three-role settlement GO decisions.
-- The tenant GO flag is activated only in the same transaction that records
-- the third distinct role approval. Approval and event rows are append-only.

-- Preserve the explicit demo seed exception during upgrades. Real tenants
-- must receive a decision record and bounded validity before the gate opens.
UPDATE tenants
   SET settings = COALESCE(settings, '{}'::jsonb) || '{"settlementGoDemo": true}'::jsonb
 WHERE id = '00000000-0000-4000-8000-000000000001'
   AND slug = 'anari-energy-demo'
   AND settings->>'settlementGo' = 'true';

CREATE TABLE settlement_go_requests (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING','ACTIVE','REJECTED','REVOKED','EXPIRED')),
  requested_by uuid NOT NULL,
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 128),
  request_expires_at timestamptz NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  activated_at timestamptz,
  revoked_at timestamptz,
  revoked_by_actor_id text,
  revocation_reason text,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id, requested_by)
    REFERENCES people(tenant_id, id)
);

CREATE UNIQUE INDEX uq_settlement_go_one_pending_per_tenant
  ON settlement_go_requests(tenant_id)
  WHERE status = 'PENDING';

CREATE INDEX idx_settlement_go_requests_tenant_time
  ON settlement_go_requests(tenant_id, requested_at DESC);

CREATE TABLE settlement_go_approvals (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  request_id uuid NOT NULL,
  approver_role text NOT NULL
    CHECK (approver_role IN ('FINANCE','MANAGEMENT','LEGAL')),
  decision text NOT NULL CHECK (decision IN ('APPROVE','REJECT')),
  approver_person_id uuid NOT NULL,
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  reason text NOT NULL CHECK (length(btrim(reason)) >= 10),
  actor_roles jsonb NOT NULL CHECK (jsonb_typeof(actor_roles) = 'array'),
  decided_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, request_id, approver_role),
  UNIQUE (tenant_id, request_id, approver_person_id),
  FOREIGN KEY (tenant_id, request_id)
    REFERENCES settlement_go_requests(tenant_id, id),
  FOREIGN KEY (tenant_id, approver_person_id)
    REFERENCES people(tenant_id, id)
);

CREATE INDEX idx_settlement_go_approvals_request
  ON settlement_go_approvals(tenant_id, request_id, decided_at);

CREATE TABLE settlement_go_events (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  request_id uuid NOT NULL,
  event_type text NOT NULL
    CHECK (event_type IN ('REQUESTED','APPROVAL_RECORDED','REJECTED','ACTIVATED','REVOKED','EXPIRED')),
  actor_id text NOT NULL,
  reason text,
  event_data jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(event_data) = 'object'),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, request_id)
    REFERENCES settlement_go_requests(tenant_id, id)
);

CREATE INDEX idx_settlement_go_events_request
  ON settlement_go_events(tenant_id, request_id, occurred_at);

ALTER TABLE settlement_go_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE settlement_go_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON settlement_go_requests
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE settlement_go_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE settlement_go_approvals FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON settlement_go_approvals
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE settlement_go_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE settlement_go_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON settlement_go_events
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

CREATE FUNCTION protect_settlement_go_immutable_history()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'settlement GO approvals/events are append-only'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER settlement_go_approvals_append_only
  BEFORE UPDATE OR DELETE ON settlement_go_approvals
  FOR EACH ROW EXECUTE FUNCTION protect_settlement_go_immutable_history();

CREATE TRIGGER settlement_go_events_append_only
  BEFORE UPDATE OR DELETE ON settlement_go_events
  FOR EACH ROW EXECUTE FUNCTION protect_settlement_go_immutable_history();

CREATE FUNCTION protect_settlement_go_request_payload()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.payload IS DISTINCT FROM OLD.payload
     OR NEW.payload_hash IS DISTINCT FROM OLD.payload_hash
     OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.request_expires_at IS DISTINCT FROM OLD.request_expires_at
     OR NEW.requested_at IS DISTINCT FROM OLD.requested_at THEN
    RAISE EXCEPTION 'settlement GO request evidence is immutable'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.status IN ('REJECTED','REVOKED','EXPIRED') THEN
    RAISE EXCEPTION 'terminal settlement GO request cannot be changed'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'ACTIVE' AND NEW.status NOT IN ('REVOKED','EXPIRED') THEN
    RAISE EXCEPTION 'active settlement GO request can only be revoked'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'PENDING' AND NEW.status NOT IN ('PENDING','ACTIVE','REJECTED','EXPIRED') THEN
    RAISE EXCEPTION 'invalid settlement GO request transition'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER settlement_go_request_payload_immutable
  BEFORE UPDATE ON settlement_go_requests
  FOR EACH ROW EXECUTE FUNCTION protect_settlement_go_request_payload();
