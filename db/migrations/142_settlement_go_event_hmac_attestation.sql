-- 142: database HMAC attestation for every append-only D-07 event.
BEGIN;

ALTER TABLE settlement_go_events
  ADD COLUMN event_attestation_hmac char(64);

CREATE OR REPLACE FUNCTION public.settlement_go_event_attestation_payload(
  p_tenant_id uuid, p_decision_id uuid, p_sequence integer, p_event_type text,
  p_actor_person_id uuid, p_actor_role text, p_previous_hash text,
  p_event_hash text, p_created_at timestamptz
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
    'ANARI_SETTLEMENT_GO_EVENT_V1',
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

-- Backfill historical events while the append-only trigger is transactionally
-- removed. It is restored before this migration commits.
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
     SET event_attestation_hmac = encode(
       public.hmac(
         convert_to(public.settlement_go_event_attestation_payload(
           event.tenant_id, event.decision_id, event.sequence, event.event_type,
           event.actor_person_id, event.actor_role, event.previous_hash,
           event.event_hash, event.created_at
         ), 'UTF8'),
         v_hmac_key,
         'sha256'
       ),
       'hex'
     );

  IF EXISTS (
    SELECT 1 FROM settlement_go_events
     WHERE event_attestation_hmac IS NULL
        OR btrim(event_attestation_hmac) !~ '^[a-f0-9]{64}$'
  ) THEN
    RAISE EXCEPTION 'SETTLEMENT_GO_EVENT_ATTESTATION_BACKFILL_INCOMPLETE'
      USING ERRCODE = '23514';
  END IF;
END
$backfill$;

ALTER TABLE settlement_go_events
  ALTER COLUMN event_attestation_hmac SET NOT NULL,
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
  IF NEW.event_attestation_hmac IS NULL
     OR btrim(NEW.event_attestation_hmac) !~ '^[a-f0-9]{64}$'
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
        NEW.tenant_id, NEW.decision_id, NEW.sequence, NEW.event_type,
        NEW.actor_person_id, NEW.actor_role, NEW.previous_hash,
        NEW.event_hash, NEW.created_at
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
  uuid, uuid, integer, text, uuid, text, text, text, timestamptz
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.verify_settlement_go_event_attestation() FROM PUBLIC;

CREATE TRIGGER settlement_go_event_attestation_guard
  BEFORE INSERT ON settlement_go_events
  FOR EACH ROW EXECUTE FUNCTION public.verify_settlement_go_event_attestation();

CREATE TRIGGER settlement_go_events_immutable
  BEFORE UPDATE OR DELETE ON settlement_go_events
  FOR EACH ROW EXECUTE FUNCTION reject_settlement_go_append_only_mutation();

COMMENT ON COLUMN settlement_go_events.event_attestation_hmac IS
  'Domain-separated HMAC of immutable event identity, actor, predecessor, event hash and timestamp; verified by DB using keyring inaccessible to anari_app.';
COMMENT ON TRIGGER settlement_go_event_attestation_guard ON settlement_go_events IS
  'Verifies trusted API attestation; app-role direct SQL cannot mint D-07 approval/revocation events.';

COMMIT;
