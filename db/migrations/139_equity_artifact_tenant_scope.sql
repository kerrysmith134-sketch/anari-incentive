-- 139: A verified artifact reference must be scoped to the tenant and exercise
-- that own the evidence row. Legacy caller-attested rows remain readable but
-- ineligible; every new VAULT_MOUNT_SHA256_V1 row must use the scoped layout:
-- vault://equity/<tenant-id>/<exercise-id>/<object-path>.
BEGIN;

ALTER TABLE equity_exercise_delivery_evidence
  ADD CONSTRAINT equity_delivery_artifact_ref_tenant_scope
  CHECK (
    artifact_verification_method <> 'VAULT_MOUNT_SHA256_V1'
    OR (
      left(
        artifact_ref,
        length('vault://equity/' || tenant_id::text || '/' || exercise_id::text || '/')
      ) = 'vault://equity/' || tenant_id::text || '/' || exercise_id::text || '/'
      AND length(artifact_ref) >
        length('vault://equity/' || tenant_id::text || '/' || exercise_id::text || '/')
    )
  );

COMMENT ON CONSTRAINT equity_delivery_artifact_ref_tenant_scope
  ON equity_exercise_delivery_evidence IS
  'Verified Vault artifact references are bound to their evidence tenant and exercise; legacy caller-attested rows remain NO-GO.';

COMMIT;
