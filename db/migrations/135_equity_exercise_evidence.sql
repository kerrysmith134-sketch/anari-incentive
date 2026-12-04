-- 135: OPTION exercise settlement requires immutable Legal-verified share-register
-- delivery evidence. Positive-cost OPTION also requires one exact linked POSTED
-- payment; zero-strike OPTION settlement is cashless. RSU/SAR require dedicated lifecycles and remain NO-GO
-- until its fair-value cash-settlement model is implemented.

BEGIN;

ALTER TABLE financial_facts
  ADD COLUMN equity_exercise_id uuid,
  ADD CONSTRAINT financial_facts_equity_exercise_fk
    FOREIGN KEY (tenant_id, equity_exercise_id)
    REFERENCES equity_exercises(tenant_id, id),
  ADD CONSTRAINT financial_facts_equity_exercise_payment_shape
    CHECK (
      equity_exercise_id IS NULL OR (
        fact_type = 'EQUITY_EXERCISE_PAYMENT'
        AND recognition_status = 'POSTED'
        AND quality_status = 'VALID'
        AND instrument_type = 'PAYMENT'
        AND document_type = 'PAYMENT'
        AND document_id IS NOT NULL
        AND amount > 0
        AND legal_entity_id IS NOT NULL
        AND contract_ref IS NOT NULL
        AND accounting_period IS NOT NULL
        AND source_version IS NOT NULL
      )
    );

ALTER TABLE financial_fact_revisions
  ADD COLUMN equity_exercise_id uuid;

CREATE UNIQUE INDEX uq_financial_facts_equity_exercise_payment
  ON financial_facts(tenant_id, equity_exercise_id)
  WHERE equity_exercise_id IS NOT NULL;

CREATE TABLE equity_exercise_delivery_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  exercise_id uuid NOT NULL,
  person_id uuid NOT NULL,
  units numeric(20,6) NOT NULL CHECK (units > 0),
  legal_entity_ref text NOT NULL
    CHECK (length(btrim(legal_entity_ref)) BETWEEN 1 AND 128),
  registry_system text NOT NULL
    CHECK (length(btrim(registry_system)) BETWEEN 1 AND 128),
  registry_reference text NOT NULL
    CHECK (length(btrim(registry_reference)) BETWEEN 1 AND 256),
  artifact_ref text NOT NULL
    CHECK (length(btrim(artifact_ref)) BETWEEN 1 AND 1024),
  artifact_sha256 char(64) NOT NULL
    CHECK (artifact_sha256 ~ '^[a-f0-9]{64}$'),
  issued_at timestamptz NOT NULL,
  verified_by uuid NOT NULL,
  verified_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, exercise_id),
  FOREIGN KEY (tenant_id, exercise_id)
    REFERENCES equity_exercises(tenant_id, id),
  FOREIGN KEY (tenant_id, person_id)
    REFERENCES people(tenant_id, id),
  FOREIGN KEY (tenant_id, verified_by)
    REFERENCES people(tenant_id, id)
);

CREATE INDEX idx_equity_delivery_person
  ON equity_exercise_delivery_evidence(tenant_id, person_id, issued_at DESC);

ALTER TABLE equity_exercise_delivery_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE equity_exercise_delivery_evidence FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_or_platform_isolation
  ON equity_exercise_delivery_evidence
  USING (
    tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
    OR current_setting('app.platform_admin', true) = 'on'
  )
  WITH CHECK (
    tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
    OR current_setting('app.platform_admin', true) = 'on'
  );

ALTER TABLE equity_exercises
  ADD COLUMN settled_by uuid,
  ADD CONSTRAINT equity_exercises_settled_by_fk
    FOREIGN KEY (tenant_id, settled_by)
    REFERENCES people(tenant_id, id);

-- The pre-135 lifecycle could mark exercises SETTLED without payment or
-- share-register proof. Never silently grandfather those rows into the new
-- evidence-backed lifecycle. Inventory and reconcile them before retrying.
DO $preflight$
BEGIN
  IF EXISTS (SELECT 1 FROM equity_exercises WHERE status = 'SETTLED') THEN
    RAISE EXCEPTION 'LEGACY_SETTLED_EQUITY_EXERCISES_REQUIRE_RECONCILIATION'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM equity_exercises exercise
      JOIN equity_grants grant_record
        ON grant_record.tenant_id = exercise.tenant_id
       AND grant_record.id = exercise.grant_id
     WHERE exercise.status IN ('PENDING','APPROVED')
       AND grant_record.grant_type <> 'OPTION'
  ) THEN
    RAISE EXCEPTION 'LEGACY_NON_OPTION_EQUITY_EXERCISES_REQUIRE_RECONCILIATION'
      USING ERRCODE = '23514';
  END IF;
END;
$preflight$;

ALTER TABLE equity_exercises
  ADD CONSTRAINT equity_exercises_settled_actor_required
    CHECK (
      status <> 'SETTLED'
      OR (settled_at IS NOT NULL AND settled_by IS NOT NULL)
    );

-- The current EquityExercise formula is units x strike price and is
-- therefore reserved for OPTION grants. RSU share release and SAR cash
-- settlement must use separate lifecycles, even for direct SQL writers.
CREATE OR REPLACE FUNCTION guard_option_only_equity_exercise()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_grant_type text;
BEGIN
  SELECT grant_type INTO v_grant_type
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

CREATE TRIGGER equity_exercises_option_only_guard
  BEFORE INSERT OR UPDATE ON equity_exercises
  FOR EACH ROW EXECUTE FUNCTION guard_option_only_equity_exercise();

-- The payment fact is a one-time external financial assertion. It can be
-- replayed with the same source identity, but cannot be rewritten afterward.
CREATE OR REPLACE FUNCTION guard_equity_exercise_payment_fact()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_exercise equity_exercises%ROWTYPE;
  v_grant equity_grants%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.equity_exercise_id IS NOT NULL THEN
      RAISE EXCEPTION 'EQUITY_EXERCISE_PAYMENT_FACT_IMMUTABLE'
        USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.equity_exercise_id IS NOT NULL THEN
    RAISE EXCEPTION 'EQUITY_EXERCISE_PAYMENT_FACT_IMMUTABLE'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.equity_exercise_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_exercise
    FROM equity_exercises
   WHERE tenant_id = NEW.tenant_id
     AND id = NEW.equity_exercise_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'EQUITY_EXERCISE_NOT_FOUND'
      USING ERRCODE = '23503';
  END IF;

  SELECT * INTO v_grant
    FROM equity_grants
   WHERE tenant_id = NEW.tenant_id
     AND id = v_exercise.grant_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'EQUITY_GRANT_NOT_FOUND'
      USING ERRCODE = '23503';
  END IF;

  IF v_exercise.status <> 'APPROVED'
     OR v_grant.grant_type <> 'OPTION'
     OR v_exercise.total_cost <= 0
     OR NEW.fact_type <> 'EQUITY_EXERCISE_PAYMENT'
     OR NEW.recognition_status <> 'POSTED'
     OR NEW.quality_status <> 'VALID'
     OR NEW.instrument_type <> 'PAYMENT'
     OR NEW.document_type <> 'PAYMENT'
     OR length(btrim(coalesce(NEW.document_id, ''))) = 0
     OR NEW.amount <> v_exercise.total_cost
     OR upper(btrim(NEW.currency)) <> upper(btrim(v_exercise.currency))
     OR btrim(coalesce(NEW.legal_entity_id, '')) <>
        btrim(coalesce(v_grant.legal_entity_ref, ''))
     OR btrim(coalesce(NEW.contract_ref, '')) <> btrim(v_grant.grant_code)
     OR NEW.accounting_period IS NULL
     OR NEW.source_version IS NULL
  THEN
    RAISE EXCEPTION 'EQUITY_EXERCISE_PAYMENT_FACT_MISMATCH'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER equity_exercise_payment_fact_guard
  BEFORE INSERT OR UPDATE OR DELETE ON financial_facts
  FOR EACH ROW EXECUTE FUNCTION guard_equity_exercise_payment_fact();

-- An external payment linked to an already-settled exercise cannot be quietly
-- reversed; that needs a separate clawback/recovery business operation.
CREATE OR REPLACE FUNCTION guard_settled_equity_payment_reversal()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_exercise_status text;
BEGIN
  IF NEW.document_type = 'REVERSAL' THEN
    -- Serialize reversal against the SETTLED transition. If settlement owns
    -- the exercise row first, this waits and then sees SETTLED; if reversal
    -- owns it first, settlement waits and subsequently sees the reversal fact.
    SELECT exercise.status INTO v_exercise_status
      FROM financial_facts payment
      JOIN equity_exercises exercise
        ON exercise.tenant_id = payment.tenant_id
       AND exercise.id = payment.equity_exercise_id
     WHERE payment.tenant_id = NEW.tenant_id
       AND (
         payment.id::text = coalesce(NEW.reversal_of, '')
         OR payment.id::text = coalesce(NEW.related_fact_id, '')
       )
     LIMIT 1
     FOR UPDATE OF exercise;
    IF FOUND AND v_exercise_status = 'SETTLED' THEN
      RAISE EXCEPTION 'SETTLED_EQUITY_PAYMENT_REVERSAL_REQUIRES_RECOVERY'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER settled_equity_payment_reversal_guard
  BEFORE INSERT OR UPDATE ON financial_facts
  FOR EACH ROW EXECUTE FUNCTION guard_settled_equity_payment_reversal();

-- Share-register evidence is append-only. Its reference and hash are retained
-- as an immutable proof pointer; the artifact itself lives in controlled storage.
CREATE OR REPLACE FUNCTION guard_equity_exercise_delivery_evidence()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_exercise equity_exercises%ROWTYPE;
  v_grant equity_grants%ROWTYPE;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'EQUITY_EXERCISE_DELIVERY_EVIDENCE_APPEND_ONLY'
      USING ERRCODE = '55000';
  END IF;

  SELECT * INTO v_exercise
    FROM equity_exercises
   WHERE tenant_id = NEW.tenant_id
     AND id = NEW.exercise_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'EQUITY_EXERCISE_NOT_FOUND'
      USING ERRCODE = '23503';
  END IF;

  SELECT * INTO v_grant
    FROM equity_grants
   WHERE tenant_id = NEW.tenant_id
     AND id = v_exercise.grant_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'EQUITY_GRANT_NOT_FOUND'
      USING ERRCODE = '23503';
  END IF;

  IF v_exercise.status <> 'APPROVED'
     OR v_grant.grant_type <> 'OPTION'
     OR NEW.person_id <> v_exercise.person_id
     OR NEW.units <> v_exercise.units
     OR btrim(NEW.legal_entity_ref) <>
        btrim(coalesce(v_grant.legal_entity_ref, ''))
     OR NEW.verified_by IN (v_exercise.requested_by, v_exercise.approved_by)
     OR v_exercise.approved_at IS NULL
     OR NEW.issued_at < v_exercise.approved_at
     OR NEW.issued_at > now()
  THEN
    RAISE EXCEPTION 'EQUITY_EXERCISE_DELIVERY_EVIDENCE_MISMATCH'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER equity_exercise_delivery_evidence_guard
  BEFORE INSERT OR UPDATE OR DELETE ON equity_exercise_delivery_evidence
  FOR EACH ROW EXECUTE FUNCTION guard_equity_exercise_delivery_evidence();

-- No direct SQL path may transition an exercise to SETTLED without the
-- applicable payment (positive-cost OPTION only) and delivery evidence.
-- The row remains locked while the API performs the status update.
CREATE OR REPLACE FUNCTION guard_equity_exercise_settlement_evidence()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_grant equity_grants%ROWTYPE;
  v_payment financial_facts%ROWTYPE;
  v_delivery equity_exercise_delivery_evidence%ROWTYPE;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- New rows always start as untouched PENDING requests. Direct SQL must
    -- not fabricate a prior approval or a completed settlement.
    IF NEW.status <> 'PENDING'
       OR NEW.approved_by IS NOT NULL
       OR NEW.approved_at IS NOT NULL
       OR NEW.settled_by IS NOT NULL
       OR NEW.settled_at IS NOT NULL
    THEN
      RAISE EXCEPTION 'EQUITY_EXERCISE_INITIAL_STATE_INVALID'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'EQUITY_EXERCISE_DELETE_FORBIDDEN'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.status = 'SETTLED' THEN
    RAISE EXCEPTION 'SETTLED_EQUITY_EXERCISE_IMMUTABLE'
      USING ERRCODE = '55000';
  END IF;

  -- Only the existing application lifecycle transitions are permitted.
  -- PENDING -> APPROVED is a one-person approval, never self-approved.
  IF OLD.status = 'PENDING' AND NEW.status = 'APPROVED' THEN
    IF OLD.approved_by IS NOT NULL
       OR OLD.approved_at IS NOT NULL
       OR NEW.approved_by IS NULL
       OR NEW.approved_at IS NULL
       OR NEW.approved_by = OLD.requested_by
       OR NEW.settled_by IS NOT NULL
       OR NEW.settled_at IS NOT NULL
       OR NEW.version <> OLD.version + 1
       OR NEW.id IS DISTINCT FROM OLD.id
       OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.grant_id IS DISTINCT FROM OLD.grant_id
       OR NEW.person_id IS DISTINCT FROM OLD.person_id
       OR NEW.units IS DISTINCT FROM OLD.units
       OR NEW.strike_price IS DISTINCT FROM OLD.strike_price
       OR NEW.total_cost IS DISTINCT FROM OLD.total_cost
       OR NEW.currency IS DISTINCT FROM OLD.currency
       OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
    THEN
      RAISE EXCEPTION 'EQUITY_EXERCISE_APPROVAL_INTEGRITY_FAILED'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  -- APPROVED -> SETTLED may change only settlement attribution/timestamps.
  -- The approved economic snapshot and approver identity stay immutable.
  IF OLD.status <> 'APPROVED' OR NEW.status <> 'SETTLED' THEN
    RAISE EXCEPTION 'EQUITY_EXERCISE_INVALID_STATE_TRANSITION'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.version <> OLD.version + 1
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.grant_id IS DISTINCT FROM OLD.grant_id
     OR NEW.person_id IS DISTINCT FROM OLD.person_id
     OR NEW.units IS DISTINCT FROM OLD.units
     OR NEW.strike_price IS DISTINCT FROM OLD.strike_price
     OR NEW.total_cost IS DISTINCT FROM OLD.total_cost
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
     OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
     OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.settled_by IS NULL
     OR NEW.settled_at IS NULL
     OR NEW.settled_by IN (OLD.requested_by, OLD.approved_by)
  THEN
    RAISE EXCEPTION 'EQUITY_EXERCISE_APPROVED_FIELDS_IMMUTABLE'
      USING ERRCODE = '23514';
  END IF;

  SELECT * INTO v_grant
    FROM equity_grants
   WHERE tenant_id = NEW.tenant_id
     AND id = NEW.grant_id;
  IF NOT FOUND OR v_grant.grant_type <> 'OPTION' OR NEW.total_cost < 0 THEN
    RAISE EXCEPTION 'EQUITY_EXERCISE_TYPE_NOT_SUPPORTED'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.total_cost > 0 THEN
    SELECT * INTO v_payment
      FROM financial_facts
     WHERE tenant_id = NEW.tenant_id
       AND equity_exercise_id = NEW.id
     FOR SHARE;
    IF NOT FOUND
       OR v_payment.fact_type <> 'EQUITY_EXERCISE_PAYMENT'
       OR v_payment.recognition_status <> 'POSTED'
       OR v_payment.quality_status <> 'VALID'
       OR v_payment.instrument_type <> 'PAYMENT'
       OR v_payment.document_type <> 'PAYMENT'
       OR v_payment.amount <> NEW.total_cost
       OR upper(btrim(v_payment.currency)) <> upper(btrim(NEW.currency))
       OR btrim(coalesce(v_payment.legal_entity_id, '')) <>
          btrim(coalesce(v_grant.legal_entity_ref, ''))
       OR btrim(coalesce(v_payment.contract_ref, '')) <> btrim(v_grant.grant_code)
    THEN
      RAISE EXCEPTION 'EQUITY_EXERCISE_PAYMENT_EVIDENCE_REQUIRED'
        USING ERRCODE = '23514';
    END IF;

    IF EXISTS (
      SELECT 1 FROM financial_facts reversal
       WHERE reversal.tenant_id = NEW.tenant_id
         AND reversal.document_type = 'REVERSAL'
         AND (
           reversal.reversal_of = v_payment.id::text
           OR reversal.related_fact_id = v_payment.id::text
         )
    ) THEN
      RAISE EXCEPTION 'EQUITY_EXERCISE_PAYMENT_REVERSED'
        USING ERRCODE = '23514';
    END IF;
  ELSIF EXISTS (
    SELECT 1 FROM financial_facts
     WHERE tenant_id = NEW.tenant_id
       AND equity_exercise_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'EQUITY_EXERCISE_ZERO_COST_MUST_NOT_HAVE_PAYMENT_FACT'
      USING ERRCODE = '23514';
  END IF;

  SELECT * INTO v_delivery
    FROM equity_exercise_delivery_evidence
   WHERE tenant_id = NEW.tenant_id
     AND exercise_id = NEW.id
   FOR SHARE;
  IF NOT FOUND
     OR v_delivery.person_id <> NEW.person_id
     OR v_delivery.units <> NEW.units
     OR btrim(v_delivery.legal_entity_ref) <>
        btrim(coalesce(v_grant.legal_entity_ref, ''))
     OR v_delivery.verified_by IN (NEW.requested_by, NEW.approved_by, NEW.settled_by)
  THEN
    RAISE EXCEPTION 'EQUITY_EXERCISE_DELIVERY_EVIDENCE_REQUIRED'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER equity_exercise_settlement_evidence_guard
  BEFORE INSERT OR UPDATE OR DELETE ON equity_exercises
  FOR EACH ROW EXECUTE FUNCTION guard_equity_exercise_settlement_evidence();

COMMENT ON TABLE equity_exercise_delivery_evidence IS
  'Immutable Legal-verified external share-register evidence required before OPTION exercises can become SETTLED. Positive-cost OPTION also requires a linked POSTED payment fact. RSU/SAR require dedicated settlement lifecycles.';

COMMIT;
