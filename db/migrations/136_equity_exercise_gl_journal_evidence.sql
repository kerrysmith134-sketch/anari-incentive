-- 136: A positive-cost OPTION exercise is not SETTLED until its linked
-- payment fact also has a balanced, source-bound PAYMENT journal. Once settled,
-- the journal header and lines are immutable through direct SQL as well.

BEGIN;

-- This is a control account for option-exercise cash proceeds. The legal
-- entity's approved chart maps it to share capital / share premium as required.
INSERT INTO gl_accounts (tenant_id, code, name, account_type, normal_balance)
SELECT tenant.id, 'EQUITY_CONTRIBUTION',
       'Equity Contributions from Option Exercises', 'EQUITY', 'CREDIT'
  FROM tenants AS tenant
ON CONFLICT (tenant_id, code) DO NOTHING;

CREATE OR REPLACE FUNCTION guard_equity_exercise_settlement_evidence()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_grant equity_grants%ROWTYPE;
  v_payment financial_facts%ROWTYPE;
  v_delivery equity_exercise_delivery_evidence%ROWTYPE;
  v_payment_journal gl_journals%ROWTYPE;
  v_journal_line_count bigint;
  v_journal_debit numeric;
  v_journal_credit numeric;
  v_cash_debit numeric;
  v_equity_contribution_credit numeric;
  v_currency_mismatch_count bigint;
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

    -- The integration payment route does not itself create a GL journal.
    -- A human/finance posting must link the exact source fact and prove the
    -- full cash/equity-contribution double-entry before the exercise can become SETTLED.
    SELECT * INTO v_payment_journal
      FROM gl_journals journal
     WHERE journal.tenant_id = NEW.tenant_id
       AND journal.document_type = 'PAYMENT'
       AND journal.document_id = v_payment.document_id
       AND journal.source_fact_id = v_payment.id::text
       AND btrim(journal.legal_entity_id) = btrim(v_grant.legal_entity_ref)
       AND journal.accounting_period = v_payment.accounting_period
       AND upper(btrim(journal.currency)) = upper(btrim(v_payment.currency))
       AND journal.total_debit = v_payment.amount
       AND journal.total_credit = v_payment.amount
     LIMIT 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'EQUITY_EXERCISE_GL_JOURNAL_REQUIRED'
        USING ERRCODE = '23514';
    END IF;

    SELECT count(*)::bigint,
           coalesce(sum(line.debit), 0),
           coalesce(sum(line.credit), 0),
           coalesce(sum(line.debit) FILTER (WHERE line.account_code = 'CASH'), 0),
           coalesce(sum(line.credit) FILTER (WHERE line.account_code = 'EQUITY_CONTRIBUTION'), 0),
           count(*) FILTER (
             WHERE upper(btrim(line.currency)) <> upper(btrim(v_payment.currency))
           )::bigint
      INTO v_journal_line_count,
           v_journal_debit,
           v_journal_credit,
           v_cash_debit,
           v_equity_contribution_credit,
           v_currency_mismatch_count
      FROM gl_journal_lines line
     WHERE line.tenant_id = NEW.tenant_id
       AND line.journal_id = v_payment_journal.id;

    IF v_journal_line_count < 2
       OR v_journal_debit <> v_payment.amount
       OR v_journal_credit <> v_payment.amount
       OR v_cash_debit <> v_payment.amount
       OR v_equity_contribution_credit <> v_payment.amount
       OR v_currency_mismatch_count <> 0
    THEN
      RAISE EXCEPTION 'EQUITY_EXERCISE_GL_JOURNAL_MISMATCH'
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


CREATE OR REPLACE FUNCTION guard_equity_exercise_linked_journal_fact_mutation(
  p_tenant_id uuid,
  p_source_fact_id text
)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_status text;
BEGIN
  IF p_source_fact_id IS NULL OR btrim(p_source_fact_id) = '' THEN
    RETURN;
  END IF;

  SELECT exercise.status INTO v_status
    FROM financial_facts payment
    JOIN equity_exercises exercise
      ON exercise.tenant_id = payment.tenant_id
     AND exercise.id = payment.equity_exercise_id
   WHERE payment.tenant_id = p_tenant_id
     AND payment.id::text = p_source_fact_id
   FOR UPDATE OF exercise;

  IF FOUND AND v_status = 'SETTLED' THEN
    RAISE EXCEPTION 'SETTLED_EQUITY_EXERCISE_GL_JOURNAL_IMMUTABLE'
      USING ERRCODE = '55000';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION guard_equity_exercise_linked_gl_journal_header()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    PERFORM guard_equity_exercise_linked_journal_fact_mutation(
      OLD.tenant_id, OLD.source_fact_id
    );
  END IF;
  IF TG_OP <> 'DELETE' THEN
    PERFORM guard_equity_exercise_linked_journal_fact_mutation(
      NEW.tenant_id, NEW.source_fact_id
    );
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER equity_exercise_gl_journal_header_guard
  BEFORE INSERT OR UPDATE OR DELETE ON gl_journals
  FOR EACH ROW EXECUTE FUNCTION guard_equity_exercise_linked_gl_journal_header();

CREATE OR REPLACE FUNCTION guard_equity_exercise_linked_gl_journal_line()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_source_fact_id text;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    SELECT journal.source_fact_id INTO v_source_fact_id
      FROM gl_journals journal
     WHERE journal.tenant_id = OLD.tenant_id
       AND journal.id = OLD.journal_id;
    PERFORM guard_equity_exercise_linked_journal_fact_mutation(
      OLD.tenant_id, v_source_fact_id
    );
  END IF;

  IF TG_OP <> 'DELETE' THEN
    SELECT journal.source_fact_id INTO v_source_fact_id
      FROM gl_journals journal
     WHERE journal.tenant_id = NEW.tenant_id
       AND journal.id = NEW.journal_id;
    PERFORM guard_equity_exercise_linked_journal_fact_mutation(
      NEW.tenant_id, v_source_fact_id
    );
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER equity_exercise_gl_journal_line_guard
  BEFORE INSERT OR UPDATE OR DELETE ON gl_journal_lines
  FOR EACH ROW EXECUTE FUNCTION guard_equity_exercise_linked_gl_journal_line();

COMMIT;
