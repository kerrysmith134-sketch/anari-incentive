-- 125: enforce settlement GO inside the same PostgreSQL transaction as
-- financially operative writes. Route-level checks remain for useful 403s,
-- while these triggers close the TOCTOU window between preflight and commit.

CREATE FUNCTION assert_tenant_settlement_go(p_tenant_id uuid)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  tenant_slug text;
  tenant_settings jsonb;
  request_id_text text;
  expires_at_text text;
  request_id uuid;
  expires_at timestamptz;
  valid_request boolean := false;
BEGIN
  -- FOR SHARE conflicts with a concurrent UPDATE of tenants.settings. The row
  -- lock is held until the calling financial write transaction commits, so a
  -- revoke either commits first (and this gate denies) or waits until this
  -- already-authorized write completes.
  SELECT slug, COALESCE(settings, '{}'::jsonb)
    INTO tenant_slug, tenant_settings
    FROM tenants
   WHERE id = p_tenant_id
   FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SETTLEMENT_GO_REQUIRED: tenant not found'
      USING ERRCODE = '55000';
  END IF;

  -- Explicit, fixed demo seed exception only. An ordinary tenant cannot create
  -- this exception through the settings API or by choosing a matching slug.
  IF p_tenant_id = '00000000-0000-4000-8000-000000000001'::uuid
     AND tenant_slug = 'anari-energy-demo'
     AND tenant_settings->>'settlementGoDemo' = 'true'
     AND tenant_settings->>'settlementGo' = 'true' THEN
    RETURN;
  END IF;

  IF tenant_settings->>'settlementGo' IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'SETTLEMENT_GO_REQUIRED: tenant has no active settlement GO'
      USING ERRCODE = '55000';
  END IF;

  request_id_text := NULLIF(tenant_settings->>'settlementGoRequestId', '');
  expires_at_text := NULLIF(tenant_settings->>'settlementGoExpiresAt', '');
  IF request_id_text IS NULL OR expires_at_text IS NULL THEN
    RAISE EXCEPTION 'SETTLEMENT_GO_REQUIRED: active GO decision reference is missing'
      USING ERRCODE = '55000';
  END IF;

  BEGIN
    request_id := request_id_text::uuid;
    expires_at := expires_at_text::timestamptz;
  EXCEPTION
    WHEN invalid_text_representation OR datetime_field_overflow THEN
      RAISE EXCEPTION 'SETTLEMENT_GO_REQUIRED: active GO decision reference is malformed'
        USING ERRCODE = '55000';
  END;

  -- Deliberately do not lock the request row here: the tenant row is the
  -- serialization point shared with revoke. Locking request then tenant in
  -- the revoke path would create an avoidable lock-order inversion.
  SELECT EXISTS (
    SELECT 1
      FROM settlement_go_requests request
     WHERE request.tenant_id = p_tenant_id
       AND request.id = request_id
       AND request.status = 'ACTIVE'
       AND request.payload->>'validUntil' = expires_at_text
       AND expires_at > clock_timestamp()
  ) INTO valid_request;

  IF NOT valid_request THEN
    RAISE EXCEPTION 'SETTLEMENT_GO_REQUIRED: linked GO decision is not active or has expired'
      USING ERRCODE = '55000';
  END IF;
END;
$$;

CREATE FUNCTION enforce_tenant_settlement_go_before_write()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM assert_tenant_settlement_go(NEW.tenant_id);
  RETURN NEW;
END;
$$;

-- Incentive award payments: only an actual PAID receipt is a new disbursement.
CREATE TRIGGER incentive_award_payment_requires_settlement_go
  BEFORE INSERT ON incentive_award_payments
  FOR EACH ROW
  WHEN (NEW.status = 'PAID')
  EXECUTE FUNCTION enforce_tenant_settlement_go_before_write();

-- Payroll PAID and REVERSED transitions are both financially operative.
CREATE TRIGGER payroll_run_financial_transition_requires_settlement_go
  BEFORE UPDATE OF status ON payroll_runs
  FOR EACH ROW
  WHEN (
    NEW.status IS DISTINCT FROM OLD.status
    AND NEW.status IN ('PAID', 'REVERSED')
  )
  EXECUTE FUNCTION enforce_tenant_settlement_go_before_write();

-- Exports and external acknowledgements are formal settlement transitions.
CREATE TRIGGER settlement_batch_export_requires_settlement_go
  BEFORE UPDATE OF status ON settlement_batches
  FOR EACH ROW
  WHEN (
    NEW.status IS DISTINCT FROM OLD.status
    AND NEW.status::text IN ('EXPORTED', 'ACKNOWLEDGED')
  )
  EXECUTE FUNCTION enforce_tenant_settlement_go_before_write();

CREATE TRIGGER settlement_export_insert_requires_settlement_go
  BEFORE INSERT ON settlement_exports
  FOR EACH ROW
  EXECUTE FUNCTION enforce_tenant_settlement_go_before_write();

CREATE TRIGGER settlement_acknowledgement_insert_requires_settlement_go
  BEFORE INSERT ON settlement_acknowledgements
  FOR EACH ROW
  EXECUTE FUNCTION enforce_tenant_settlement_go_before_write();

CREATE TRIGGER incentive_award_batch_export_requires_settlement_go
  BEFORE UPDATE OF status ON incentive_award_batches
  FOR EACH ROW
  WHEN (
    NEW.status IS DISTINCT FROM OLD.status
    AND NEW.status IN ('EXPORTED', 'ACKNOWLEDGED')
  )
  EXECUTE FUNCTION enforce_tenant_settlement_go_before_write();

CREATE TRIGGER strategic_pool_settlement_requires_settlement_go
  BEFORE UPDATE OF status ON strategic_pool_cases
  FOR EACH ROW
  WHEN (NEW.status IS DISTINCT FROM OLD.status AND NEW.status = 'SETTLED')
  EXECUTE FUNCTION enforce_tenant_settlement_go_before_write();

CREATE TRIGGER bounty_payment_acceptance_requires_settlement_go
  BEFORE UPDATE OF status, payment_ref ON bounties
  FOR EACH ROW
  WHEN (
    NEW.status = 'ACCEPTED'
    AND NEW.payment_ref IS NOT NULL
    AND (
      NEW.status IS DISTINCT FROM OLD.status
      OR NEW.payment_ref IS DISTINCT FROM OLD.payment_ref
    )
  )
  EXECUTE FUNCTION enforce_tenant_settlement_go_before_write();
