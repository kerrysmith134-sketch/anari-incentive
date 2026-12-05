-- 137: A share-register evidence row is settlement-eligible only after the API
-- reads the controlled Vault object, hashes its actual bytes, and stores the
-- verification metadata. Existing caller-attested rows remain unverified.
BEGIN;
ALTER TABLE equity_exercise_delivery_evidence
  ADD COLUMN artifact_version text NOT NULL DEFAULT 'unverified',
  ADD COLUMN artifact_size_bytes bigint,
  ADD COLUMN artifact_verified_at timestamptz,
  ADD COLUMN artifact_verification_method text NOT NULL DEFAULT 'CALLER_ATTESTED_LEGACY',
  ADD CONSTRAINT equity_delivery_artifact_size_positive CHECK (artifact_size_bytes IS NULL OR artifact_size_bytes > 0),
  ADD CONSTRAINT equity_delivery_artifact_verification_shape CHECK (
    (artifact_verification_method = 'CALLER_ATTESTED_LEGACY' AND artifact_verified_at IS NULL AND artifact_size_bytes IS NULL)
    OR
    (artifact_verification_method = 'VAULT_MOUNT_SHA256_V1' AND artifact_verified_at IS NOT NULL AND artifact_size_bytes > 0
     AND length(btrim(artifact_version)) BETWEEN 1 AND 256)
  );

CREATE OR REPLACE FUNCTION require_verified_equity_exercise_artifact()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_evidence equity_exercise_delivery_evidence%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status = 'APPROVED' AND NEW.status = 'SETTLED' THEN
    SELECT * INTO v_evidence FROM equity_exercise_delivery_evidence
     WHERE tenant_id = NEW.tenant_id AND exercise_id = NEW.id FOR SHARE;
    IF NOT FOUND
       OR v_evidence.artifact_verification_method <> 'VAULT_MOUNT_SHA256_V1'
       OR v_evidence.artifact_verified_at IS NULL
       OR v_evidence.artifact_size_bytes IS NULL OR v_evidence.artifact_size_bytes <= 0
       OR v_evidence.artifact_version IS NULL OR btrim(v_evidence.artifact_version) = ''
    THEN
      RAISE EXCEPTION 'EQUITY_ARTIFACT_CONTENT_VERIFICATION_REQUIRED' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER equity_exercise_verified_artifact_guard
  BEFORE UPDATE OF status ON equity_exercises
  FOR EACH ROW EXECUTE FUNCTION require_verified_equity_exercise_artifact();

COMMENT ON COLUMN equity_exercise_delivery_evidence.artifact_sha256 IS
  'SHA-256 recomputed by the trusted API from controlled Vault object bytes; legacy caller-attested values are not settlement-eligible.';
COMMENT ON COLUMN equity_exercise_delivery_evidence.artifact_version IS
  'Filesystem version fingerprint observed by the controlled-storage reader.';
COMMENT ON COLUMN equity_exercise_delivery_evidence.artifact_verified_at IS
  'Time the trusted API recomputed and matched SHA-256 against the submitted expected digest.';
COMMENT ON COLUMN equity_exercise_delivery_evidence.artifact_verification_method IS
  'Only VAULT_MOUNT_SHA256_V1 is settlement-eligible; legacy caller-attested rows remain NO-GO.';
COMMIT;
