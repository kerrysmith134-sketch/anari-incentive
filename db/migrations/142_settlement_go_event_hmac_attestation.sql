-- 142: database HMAC attestation for append-only D-07 events.
-- Historical rows are re-attested only after the migrator verifies their old
-- hash chain, actors and request snapshot. Live API events use another domain.
BEGIN;

ALTER TABLE settlement_go_events
  ADD COLUMN event_attestation_method text,
  ADD COLUMN event_attestation_hmac char(64);

CREATE OR REPLACE FUNCTION public.settlement_go_event_attestation_payload(
  p_attestation_method text,
  p_tenant_id uuid,
  p_decision_id uuid,
  p_sequence integer,
  p_event_type text,
  p_actor_person_id uuid,
  p_actor_role text,
  p_previous_hash text,
  p_event_hash text,
  p_created_at timestamptz
)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog
AS $$
  SELECT string_agg(
    octet_length(fields.value)::text || ':' || fields.value || '|',
    '' ORDER BY fields.ordinality
  )
  FROM unnest(ARRAY[
    CASE p_attestation_method
      WHEN 'API_HMAC_V1' THEN 'ANARI_SETTLEMENT_GO_EVENT_API_V1'
      WHEN 'MIGRATION_BACKFILL_V1' THEN 'ANARI_SETTLEMENT_GO_EVENT_MIGRATION_BACKFILL_V1'
      ELSE 'ANARI_SETTLEMENT_GO_EVENT_INVALID_V1'
    END,
    lower(p_tenant_id::text),
    lower(p_decision_id::text),
    p_sequence::text,
    p_event_type,
    lower(p_actor_person_id::text),
    p_actor_role,
    lower(coalesce(p_previous_hash, '')),
    lower(btrim(p_event_hash)),
    ((extract(epoch FROM date_trunc('milliseconds', p_created_at)) * 1000)::bigint)::text
  ]::text[]) WITH ORDINALITY AS fields(value, ordinality);
$$;

-- Historical D-07 rows are re-attested inside this transaction only after the
-- migrator independently verifies their legacy hash chain and scope snapshots.
DROP TRIGGER settlement_go_events_immutable ON settlement_go_events;

DO $backfill$
DECLARE
  v_hmac_key bytea;
BEGIN
  SELECT hmac_key INTO v_hmac_key
    FROM public.equity_artifact_attestation_keyring
   WHERE singleton = true;
  IF NOT FOUND OR v_hmac_key IS NULL OR octet_length(v_hmac_key) <> 32 THEN
    RAISE EXCEPTION 'SETTLEMENT_GO_EVENT_ATTESTATION_KEY_NOT_PROVISIONED'
      USING ERRCODE = '23514';
  END IF;

  UPDATE settlement_go_events AS event
     SET event_attestation_method = 'MIGRATION_BACKFILL_V1',
         event_attestation_hmac = encode(
           public.hmac(
             convert_to(public.settlement_go_event_attestation_payload(
               'MIGRATION_BACKFILL_V1',
               event.tenant_id,
               event.decision_id,
               event.sequence,
               event.event_type,
               event.actor_person_id,
               event.actor_role,
               event.previous_hash,
               event.event_hash,
               event.created_at
             ), 'UTF8'),
             v_hmac_key,
             'sha256'
           ),
           'hex'
         );

  IF EXISTS (
    SELECT 1
      FROM settlement_go_events
     WHERE event_attestation_method IS DISTINCT FROM 'MIGRATION_BACKFILL_V1'
        OR event_attestation_hmac IS NULL
        OR btrim(event_attestation_hmac) !~ '^[a-f0-9]{64}$'
  ) THEN
    RAISE EXCEPTION 'SETTLEMENT_GO_EVENT_ATTESTATION_BACKFILL_INCOMPLETE'
      USING ERRCODE = '23514';
  END IF;
END
$backfill$;

ALTER TABLE settlement_go_events
  ALTER COLUMN event_attestation_method SET NOT NULL,
  ALTER COLUMN event_attestation_hmac SET NOT NULL,
  ADD CONSTRAINT settlement_go_event_attestation_method_check
    CHECK (event_attestation_method IN ('API_HMAC_V1', 'MIGRATION_BACKFILL_V1')),
  ADD CONSTRAINT settlement_go_event_attestation_hmac_shape
    CHECK (btrim(event_attestation_hmac) ~ '^[a-f0-9]{64}$');

CREATE OR REPLACE FUNCTION public.verify_settlement_go_event_attestation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_hmac_key bytea;
  v_expected text;
BEGIN
  -- Live INSERTs must be API-signed. MIGRATION_BACKFILL_V1 is only
  -- written by migration 142's locked UPDATE of pre-existing history.
  IF NEW.event_attestation_method IS DISTINCT FROM 'API_HMAC_V1' THEN
    RAISE EXCEPTION 'SETTLEMENT_GO_EVENT_BACKFILL_INSERT_FORBIDDEN'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.event_attestation_hmac IS NULL
     OR btrim(NEW.event_attestation_hmac) !~ '^[a-f0-9]{64}

  SELECT hmac_key INTO v_hmac_key
    FROM public.equity_artifact_attestation_keyring
   WHERE singleton = true;
  IF NOT FOUND OR v_hmac_key IS NULL OR octet_length(v_hmac_key) <> 32 THEN
    RAISE EXCEPTION 'SETTLEMENT_GO_EVENT_ATTESTATION_KEY_NOT_PROVISIONED'
      USING ERRCODE = '23514';
  END IF;

  v_expected := encode(
    public.hmac(
      convert_to(public.settlement_go_event_attestation_payload(
        NEW.event_attestation_method,
        NEW.tenant_id,
        NEW.decision_id,
        NEW.sequence,
        NEW.event_type,
        NEW.actor_person_id,
        NEW.actor_role,
        NEW.previous_hash,
        NEW.event_hash,
        NEW.created_at
      ), 'UTF8'),
      v_hmac_key,
      'sha256'
    ),
    'hex'
  );

  IF lower(btrim(NEW.event_attestation_hmac)) <> v_expected THEN
    RAISE EXCEPTION 'SETTLEMENT_GO_EVENT_ATTESTATION_INVALID'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.settlement_go_event_attestation_payload(
  text, uuid, uuid, integer, text, uuid, text, text, text, timestamptz
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.verify_settlement_go_event_attestation() FROM PUBLIC;

CREATE TRIGGER settlement_go_event_attestation_guard
  BEFORE INSERT ON settlement_go_events
  FOR EACH ROW
  EXECUTE FUNCTION public.verify_settlement_go_event_attestation();

CREATE TRIGGER settlement_go_events_immutable
  BEFORE UPDATE OR DELETE ON settlement_go_events
  FOR EACH ROW
  EXECUTE FUNCTION reject_settlement_go_append_only_mutation();

COMMENT ON COLUMN settlement_go_events.event_attestation_method IS
  'API_HMAC_V1 identifies live API-signed events; MIGRATION_BACKFILL_V1 identifies legacy events re-attested by the migrator after integrity verification.';
COMMENT ON COLUMN settlement_go_events.event_attestation_hmac IS
  'Domain-separated HMAC over the immutable event envelope and provenance method; verified by DB using keyring inaccessible to anari_app.';
COMMENT ON TRIGGER settlement_go_event_attestation_guard ON settlement_go_events IS
  'Verifies event source method and HMAC; app-role direct SQL cannot forge D-07 approval or revocation evidence.';

COMMIT;

  THEN
    RAISE EXCEPTION 'SETTLEMENT_GO_EVENT_ATTESTATION_REQUIRED'
      USING ERRCODE = '23514';
  END IF;

  SELECT hmac_key INTO v_hmac_key
    FROM public.equity_artifact_attestation_keyring
   WHERE singleton = true;
  IF NOT FOUND OR v_hmac_key IS NULL OR octet_length(v_hmac_key) <> 32 THEN
    RAISE EXCEPTION 'SETTLEMENT_GO_EVENT_ATTESTATION_KEY_NOT_PROVISIONED'
      USING ERRCODE = '23514';
  END IF;

  v_expected := encode(
    public.hmac(
      convert_to(public.settlement_go_event_attestation_payload(
        NEW.event_attestation_method,
        NEW.tenant_id,
        NEW.decision_id,
        NEW.sequence,
        NEW.event_type,
        NEW.actor_person_id,
        NEW.actor_role,
        NEW.previous_hash,
        NEW.event_hash,
        NEW.created_at
      ), 'UTF8'),
      v_hmac_key,
      'sha256'
    ),
    'hex'
  );

  IF lower(btrim(NEW.event_attestation_hmac)) <> v_expected THEN
    RAISE EXCEPTION 'SETTLEMENT_GO_EVENT_ATTESTATION_INVALID'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.settlement_go_event_attestation_payload(
  text, uuid, uuid, integer, text, uuid, text, text, text, timestamptz
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.verify_settlement_go_event_attestation() FROM PUBLIC;

CREATE TRIGGER settlement_go_event_attestation_guard
  BEFORE INSERT ON settlement_go_events
  FOR EACH ROW
  EXECUTE FUNCTION public.verify_settlement_go_event_attestation();

CREATE TRIGGER settlement_go_events_immutable
  BEFORE UPDATE OR DELETE ON settlement_go_events
  FOR EACH ROW
  EXECUTE FUNCTION reject_settlement_go_append_only_mutation();

COMMENT ON COLUMN settlement_go_events.event_attestation_method IS
  'API_HMAC_V1 identifies live API-signed events; MIGRATION_BACKFILL_V1 identifies legacy events re-attested by the migrator after integrity verification.';
COMMENT ON COLUMN settlement_go_events.event_attestation_hmac IS
  'Domain-separated HMAC over the immutable event envelope and provenance method; verified by DB using keyring inaccessible to anari_app.';
COMMENT ON TRIGGER settlement_go_event_attestation_guard ON settlement_go_events IS
  'Verifies event source method and HMAC; app-role direct SQL cannot forge D-07 approval or revocation evidence.';

COMMIT;
