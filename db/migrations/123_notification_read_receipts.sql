-- 123: per-viewer read receipts for audience-wide notifications.
-- Shared MANAGER/FINANCE/ADMIN announcements are immutable messages; their
-- read state belongs to each person, not to the shared notification row.
BEGIN;

CREATE TABLE notification_reads (
  tenant_id uuid NOT NULL,
  notification_id uuid NOT NULL,
  person_id uuid NOT NULL,
  read_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, notification_id, person_id),
  FOREIGN KEY (tenant_id, notification_id)
    REFERENCES notifications(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, person_id)
    REFERENCES people(tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_notification_reads_person
  ON notification_reads(tenant_id, person_id, read_at DESC);

ALTER TABLE notification_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_reads FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON notification_reads
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

COMMIT;
