-- Persist the start of human evaluation review.
--
-- This timestamp is consumed by the NPV2-009 pilot review-duration metric.
-- Existing rows intentionally remain NULL; consumers fall back to the draft
-- creation time for historical decisions.
ALTER TABLE evaluation_decisions
  ADD COLUMN review_started_at timestamptz;

COMMENT ON COLUMN evaluation_decisions.review_started_at IS
  'Server-recorded start of the human review session; NULL for historical decisions without this evidence.';
