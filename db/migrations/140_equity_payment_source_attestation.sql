-- 140: bind linked OPTION payment facts to the authenticated API's OIDC azp assertion.
-- The application signs only after verifying sourceSystem -> client-id allowlisting.
-- PostgreSQL verifies the signature with the DBA-provisioned keyring, so a direct
-- SQL writer using anari_app cannot fabricate a linked VALID/POSTED payment fact.
BEGIN;

DO $migration_140_guard$
BEGIN
  IF EXISTS (SELECT 1 FROM financial_facts WHERE equity_exercise_id IS NOT NULL) THEN
    RAISE EXCEPTION 'EQUITY_PAYMENT_SOURCE_LEGACY_FACTS_REQUIRE_RECONCILIATION'
      USING ERRCODE = '23514';
  END IF;
END
$migration_140_guard$;

ALTER TABLE financial_facts
  ADD COLUMN equity_payment_source_client_id text,
  ADD COLUMN equity_payment_source_attestation_hmac char(64),
  ADD CONSTRAINT financial_facts_equity_payment_source_attestation_shape
    CHECK (
      (equity_exercise_id IS NULL
       AND equity_payment_source_client_id IS NULL
       AND equity_payment_source_attestation_hmac IS NULL)
      OR
      (equity_exercise_id IS NOT NULL
       AND length(btrim(coalesce(equity_payment_source_client_id, ''))) BETWEEN 1 AND 256
       AND equity_payment_source_attestation_hmac IS NOT NULL
       AND equity_payment_source_attestation_hmac ~ '^[a-f0-9]{64}$')
    );

COMMENT ON COLUMN financial_facts.equity_payment_source_client_id IS
  'OIDC azp asserted by the trusted API after sourceSystem allowlist validation; immutable for linked exercise payments.';
COMMENT ON COLUMN financial_facts.equity_payment_source_attestation_hmac IS
  'Purpose-separated HMAC over linked exercise payment/source identity fields; verified by migration 140 trigger with the protected keyring.';

CREATE OR REPLACE FUNCTION verify_equity_exercise_payment_source_attestation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_key bytea;
  v_values text[];
  v_value text;
  v_payload text := '';
  v_expected text;
BEGIN
  IF NEW.equity_exercise_id IS NULL THEN
    IF NEW.equity_payment_source_client_id IS NOT NULL
       OR NEW.equity_payment_source_attestation_hmac IS NOT NULL
    THEN
      RAISE EXCEPTION 'EQUITY_PAYMENT_SOURCE_ATTESTATION_WITHOUT_EXERCISE'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF length(btrim(coalesce(NEW.equity_payment_source_client_id, ''))) NOT BETWEEN 1 AND 256
     OR NEW.equity_payment_source_attestation_hmac IS NULL
     OR btrim(NEW.equity_payment_source_attestation_hmac) !~ '^[a-f0-9]{64}$'
  THEN
    RAISE EXCEPTION 'EQUITY_PAYMENT_SOURCE_ATTESTATION_REQUIRED'
      USING ERRCODE = '23514';
  END IF;

  SELECT hmac_key INTO v_key
    FROM public.equity_artifact_attestation_keyring
   WHERE singleton = true;
  IF NOT FOUND OR octet_length(v_key) <> 32 THEN
    RAISE EXCEPTION 'EQUITY_PAYMENT_SOURCE_ATTESTATION_KEY_NOT_PROVISIONED'
      USING ERRCODE = '23514';
  END IF;

  v_values := ARRAY[
    'ANARI_EQUITY_PAYMENT_SOURCE_V1',
    lower(NEW.tenant_id::text),
    lower(NEW.equity_exercise_id::text),
    btrim(NEW.source_system::text),
    btrim(NEW.source_record_id::text),
    btrim(NEW.equity_payment_source_client_id::text),
    btrim(NEW.fact_type::text),
    trim_scale(NEW.amount)::text,
    upper(btrim(NEW.currency::text)),
    btrim(NEW.quality_status::text),
    btrim(NEW.recognition_status::text),
    btrim(coalesce(NEW.legal_entity_id::text, '')),
    btrim(coalesce(NEW.contract_ref::text, '')),
    btrim(coalesce(NEW.instrument_type::text, '')),
    btrim(coalesce(NEW.document_type::text, '')),
    btrim(coalesce(NEW.document_id::text, '')),
    btrim(coalesce(NEW.accounting_period::text, '')),
    btrim(coalesce(NEW.source_version::text, ''))
  ];
  FOREACH v_value IN ARRAY v_values LOOP
    v_payload := v_payload || octet_length(v_value)::text || ':' || v_value || '|';
  END LOOP;

  v_expected := encode(hmac(convert_to(v_payload, 'UTF8'), v_key, 'sha256'), 'hex');
  IF lower(btrim(NEW.equity_payment_source_attestation_hmac)) <> v_expected THEN
    RAISE EXCEPTION 'EQUITY_PAYMENT_SOURCE_ATTESTATION_INVALID'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION verify_equity_exercise_payment_source_attestation() FROM PUBLIC;
DO $revoke_payment_attestation_function$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anari_app') THEN
    REVOKE ALL ON FUNCTION verify_equity_exercise_payment_source_attestation() FROM anari_app;
  END IF;
END
$revoke_payment_attestation_function$;

CREATE TRIGGER zz_equity_exercise_payment_source_attestation_guard
  BEFORE INSERT OR UPDATE ON financial_facts
  FOR EACH ROW EXECUTE FUNCTION verify_equity_exercise_payment_source_attestation();

COMMIT;
