-- 138: Database-side HMAC verification proves that share-register evidence
-- metadata was signed by the trusted API after it fetched and hashed the
-- controlled Vault object. The app DB role cannot read the signing key.
BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;

CREATE TABLE equity_artifact_attestation_keyring (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  hmac_key bytea NOT NULL CHECK (octet_length(hmac_key) = 32),
  updated_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON TABLE equity_artifact_attestation_keyring FROM PUBLIC;
DO $revoke_runtime_role$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anari_app') THEN
    REVOKE ALL ON TABLE equity_artifact_attestation_keyring FROM anari_app;
  END IF;
END
$revoke_runtime_role$;

ALTER TABLE equity_exercise_delivery_evidence
  ADD COLUMN artifact_attestation_hmac char(64),
  ADD CONSTRAINT equity_delivery_artifact_attestation_shape
    CHECK (
      (artifact_verification_method = 'CALLER_ATTESTED_LEGACY'
       AND artifact_attestation_hmac IS NULL)
      OR
      (artifact_verification_method = 'VAULT_MOUNT_SHA256_V1'
       AND artifact_attestation_hmac ~ '^[a-f0-9]{64}$')
    );

CREATE OR REPLACE FUNCTION verify_equity_exercise_artifact_attestation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_hmac_key bytea;
  v_payload text := '';
  v_value text;
  v_expected text;
  v_values text[];
BEGIN
  IF NEW.artifact_verification_method <> 'VAULT_MOUNT_SHA256_V1'
     OR NEW.artifact_attestation_hmac IS NULL
     OR btrim(NEW.artifact_attestation_hmac) !~ '^[a-f0-9]{64}$'
  THEN
    RAISE EXCEPTION 'EQUITY_ARTIFACT_ATTESTATION_REQUIRED'
      USING ERRCODE = '23514';
  END IF;

  SELECT hmac_key INTO v_hmac_key
    FROM public.equity_artifact_attestation_keyring
   WHERE singleton = true;
  IF NOT FOUND OR v_hmac_key IS NULL OR octet_length(v_hmac_key) <> 32 THEN
    RAISE EXCEPTION 'EQUITY_ARTIFACT_ATTESTATION_KEY_NOT_PROVISIONED'
      USING ERRCODE = '23514';
  END IF;

  -- Must match equityArtifactAttestationPayload() in the API:
  -- UTF-8 byte-length prefix, colon, value, pipe; fixed field order.
  v_values := ARRAY[
    lower(NEW.tenant_id::text),
    lower(NEW.exercise_id::text),
    lower(NEW.person_id::text),
    trim_scale(NEW.units)::text,
    btrim(NEW.legal_entity_ref),
    btrim(NEW.registry_system),
    btrim(NEW.registry_reference),
    btrim(NEW.artifact_ref),
    lower(btrim(NEW.artifact_sha256)),
    btrim(NEW.artifact_version),
    NEW.artifact_size_bytes::text,
    floor(extract(epoch FROM NEW.artifact_verified_at) * 1000)::bigint::text,
    NEW.artifact_verification_method,
    floor(extract(epoch FROM NEW.issued_at) * 1000)::bigint::text,
    lower(NEW.verified_by::text)
  ];
  FOREACH v_value IN ARRAY v_values LOOP
    v_payload := v_payload || octet_length(v_value)::text || ':' || v_value || '|';
  END LOOP;

  v_expected := encode(public.hmac(convert_to(v_payload, 'UTF8'), v_hmac_key, 'sha256'), 'hex');
  IF lower(btrim(NEW.artifact_attestation_hmac)) <> v_expected THEN
    RAISE EXCEPTION 'EQUITY_ARTIFACT_ATTESTATION_INVALID'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION verify_equity_exercise_artifact_attestation() FROM PUBLIC;

CREATE TRIGGER equity_exercise_delivery_attestation_guard
  BEFORE INSERT ON equity_exercise_delivery_evidence
  FOR EACH ROW
  EXECUTE FUNCTION verify_equity_exercise_artifact_attestation();

COMMENT ON TABLE equity_artifact_attestation_keyring IS
  'DBA-owned HMAC keyring; runtime anari_app must not read or modify this table.';
COMMENT ON COLUMN equity_exercise_delivery_evidence.artifact_attestation_hmac IS
  'HMAC over the complete immutable evidence snapshot, verified by a SECURITY DEFINER trigger using a DBA-provisioned key unavailable to anari_app.';

COMMIT;
