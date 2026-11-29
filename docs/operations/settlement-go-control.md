# Settlement GO Control (D-07)

## Purpose and authority

A tenant remains shadow-only until a persisted Settlement GO decision is approved. The tenant setting `settings.settlementGo` is a cached runtime gate, not the authority to grant GO. For every real tenant grant, the API also resolves the referenced `settlement_go_requests` record and requires `status=ACTIVE`, a matching payload expiry, and an unexpired validity window.

The only no-request exception is the explicitly seeded demo tenant (`settlementGoDemo=true`). That tenant is for automated tests and demonstration only and must never be used as a production tenant.

## Decision workflow

The workflow is tenant-scoped:

- `POST /api/v1/settlement-go-requests`: manager, finance, or admin creates a request under their authenticated active person identity.
- `GET /api/v1/settlement-go-requests` and `GET /api/v1/settlement-go-requests/:id`: authorized tenant roles inspect the request, approvals, and event history.
- `POST /api/v1/settlement-go-requests/:id/approvals`: one authenticated person records one role decision.
- `POST /api/v1/settlement-go-requests/:id/revoke`: tenant admin or platform admin revokes an active grant.

Three distinct active people must approve the exact same payload hash:

| Approval seat | Required authenticated role |
|---|---|
| Finance | `finance` |
| Management | `manager` |
| Legal | `legal` |

The requester cannot approve their own request. One person cannot occupy multiple seats, and each seat can decide only once. The requester/approver identity comes from the authenticated session, never a request-body actor field. A rejection is terminal. The third approval changes the request to ACTIVE and writes the tenant GO setting in the same database transaction.

The approval window is 7 days. GO validity must be between 14 and 90 days. Expired pending requests and expired grants are transitioned to EXPIRED and produce lifecycle events when expiry is reconciled. Revocation atomically changes the tenant gate to false and appends a REVOKED event.

## Evidence bound to the decision

The immutable request payload includes:

- pilot cycle identifier and accounting period;
- legal-entity roster and currency;
- source snapshot SHA-256 and evidence-manifest SHA-256;
- a structured acceptance summary covering 5–10 individually reconciled orders, financial delta, evidence coverage, supplement time, review time, dispute rate, verdicts and report generation time;
- the SHA-256 of that summary, computed by the API rather than supplied by the requester;
- validity end and rationale.

The API rejects a stale summary (older than 7 days), a cycle mismatch, fewer than 5 or more than 10 orders, duplicate order IDs, any non-zero financial delta, evidence coverage below 70%, missing or over-threshold supplement/review samples, dispute rate at or above 10%, or any non-PASS overall verdict. The complete structured summary is persisted in the immutable request payload for each approver to inspect.

These checks validate the submitted summary's structure and arithmetic; they do **not** fetch the underlying ERP exports, evidence objects or source manifest, nor prove those source files are authentic. Finance, management and legal reviewers must verify the source snapshot and evidence-manifest hashes against independently retained artifacts before approving. A green CI run is not a pilot PASS.

## Scope limitation

The current enforcement gate is tenant-wide. The `legalEntityIds` roster is part of the approved payload and audit record; individual payroll/settlement routes do not yet filter every financial record against that roster. Any change in legal-entity scope therefore requires a new approval, but per-entity enforcement remains a further production-hardening task. Do not describe the current implementation as legal-entity-level access control.

## Fail-closed behaviour

- Missing tenant: normal 404; infrastructure/database errors propagate.
- Missing/false/non-boolean GO: 403 `SETTLEMENT_GO_REQUIRED`.
- Real grant with missing request ID, mismatched expiry, missing persisted ACTIVE request, or expired validity: 403.
- Generic tenant-settings API rejects writes to GO, GO metadata, demo marker, and module capability fields.
- Approval and lifecycle event tables are tenant RLS protected and append-only. Request evidence fields and payload hash are immutable.
- A direct setting write cannot create a valid real grant.

The GO decision does not replace batch approval, locked calculations, bank approval, payment execution controls, or individual payment reconciliation.

## Pilot release checklist

- [ ] Use a non-demo tenant with GO absent/false.
- [ ] Complete a shadow cycle using real, anonymized ERP and bank evidence.
- [ ] Verify order-level gross profit, reversals, credit notes, evidence membership, and claim-linked supplements.
- [ ] Require every overall pilot acceptance gate to PASS; N/A is not GO.
- [ ] Independently verify source snapshot, evidence manifest, and PASS report against the retained artifacts.
- [ ] Obtain separate finance, management, and legal approvals from three distinct active people.
- [ ] Verify the granted validity window and legal-entity roster.
- [ ] Exercise every guarded route in a production-like environment.
- [ ] Confirm external bank execution remains separately controlled and independently reconciled.
