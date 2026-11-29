-- ---------------------------------------------------------------------------
-- D-07: Equity exercise settlement scope and authoritative legal-entity link.
--
-- Existing equity grants remain nullable so historical records are not
-- assigned an inferred legal entity. New API-created grants require an
-- explicit legalEntityRef; the settlement route fails closed for legacy rows.
-- ---------------------------------------------------------------------------

ALTER TABLE equity_grants
  ADD COLUMN legal_entity_ref text;

ALTER TABLE equity_grants
  ADD CONSTRAINT equity_grants_legal_entity_ref_nonblank
  CHECK (
    legal_entity_ref IS NULL OR
    (length(btrim(legal_entity_ref)) BETWEEN 1 AND 128)
  );

CREATE INDEX idx_equity_grants_legal_entity
  ON equity_grants(tenant_id, legal_entity_ref)
  WHERE legal_entity_ref IS NOT NULL;

ALTER TABLE settlement_go_decisions
  DROP CONSTRAINT IF EXISTS settlement_go_decisions_payout_scopes_check;

ALTER TABLE settlement_go_decisions
  ADD CONSTRAINT settlement_go_decisions_payout_scopes_check
  CHECK (
    cardinality(payout_scopes) > 0 AND
    payout_scopes <@ ARRAY[
      'INCENTIVE_AWARD',
      'SETTLEMENT_BATCH',
      'PAYROLL',
      'STRATEGIC_POOL',
      'BOUNTY',
      'EQUITY_EXERCISE'
    ]::text[]
  );

COMMENT ON COLUMN equity_grants.legal_entity_ref IS
  'Authoritative legal entity for equity exercise settlement; NULL legacy rows are not eligible for live settlement.';
