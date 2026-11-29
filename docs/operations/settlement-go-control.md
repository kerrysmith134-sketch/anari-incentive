# Settlement GO Control (D-07)

## Purpose

The tenant-level settlement GO flag is a fail-closed release control. It prevents a tenant from moving from shadow-only calculations into financially operative payout, settlement, export, or acknowledgement paths before an explicit operational decision.

This flag is **not** a substitute for batch approval, a locked calculation, bank reconciliation, evidence validation, or legal/finance sign-off for an individual payment.

## Runtime contract

The API requires all of the following:

1. The authenticated request resolves to an existing tenant.
2. The tenant's `settings.settlementGo` value is exactly boolean `true`.
3. The tenant lookup completes successfully.

Other outcomes are not authorization:

- A tenant lookup that returns `NotFoundError` remains a normal `404 Not Found`.
- Database and infrastructure errors propagate; they never grant access.
- A missing, false, string, or otherwise non-boolean GO value is denied with `403 SETTLEMENT_GO_REQUIRED`.

There is no catch-all or development-mode bypass in the GO guard.

## Where GO is enforced

The current API gate covers these financially operative actions:

- Incentive award batch export and acknowledgement, export-file download, and payment receipt/GL recording.
- Settlement batch export and acknowledgement, settlement-export creation, and external acknowledgement.
- Payroll CSV, bank-file, and tax-filing exports; payroll payment and reversal.
- Strategic-pool case settlement.
- Bounty acceptance when a `paymentRef` is supplied to record the disbursement.
- Equity exercise settlement (the transition from `APPROVED` to `SETTLED`).

Draft preparation, internal calculation, approval/locking workflows, and read-only reconciliation remain available where their own role, module, approval, and evidence controls permit them.

**Equity exercise evidence remains incomplete.** The current `settleEquityExercise` store operation records only the `SETTLED` state and timestamp; it does not persist the finance operator, an external payment reference, a linked posted financial fact, or share-delivery evidence. The GO guard prevents pre-GO settlement but does not prove that the strike price was received or that the resulting shares were delivered. Do not treat equity exercise settlement as production-ready until that evidence lifecycle is implemented and reconciled.

## Protecting the control plane

The generic endpoint `POST /api/v1/platform/tenants/:id/settings` rejects writes to the protected `settlementGo` and `modules` keys.

Module changes must use the dedicated `PUT /api/v1/platform/tenants/:id/modules` route. This route is restricted to `platform_admin` (tenant-level `admin` is insufficient), and records `TENANT_MODULE_FLAGS_UPDATED` in the target tenant's audit store. The generic settings endpoint cannot be used to bypass that authorization or audit path.

**There is currently no product API that grants or revokes settlement GO.** This is intentional until the dedicated GO decision workflow is implemented. A tenant administrator must not be able to self-authorize a production payout by changing an ordinary settings field. Do not treat a direct database edit as a supported activation procedure.

The demo tenant is explicitly seeded with GO enabled for demonstration and automated test purposes. It must not be used as the production tenant or as evidence that a real tenant has completed its pilot acceptance process.

## Required next control before production activation

Implement a dedicated, auditable GO decision workflow before enabling live payouts for a real tenant. At minimum it should bind:

- the tenant and the exact legal entity/entities in scope;
- the accepted shadow-cycle identifier, source-data snapshot and evidence-manifest hashes;
- finance, management, and legal approval identities and timestamps;
- the approved currency, payout scope, and effective period;
- expiry/review date, revocation reason, and immutable decision history;
- separation of requester and approver, with no self-approval.

The GO decision should reference a persisted PASS result from the pilot acceptance gates. A green CI run alone is not pilot acceptance. Any source-data change, material reconciliation variance, expired decision, or revoked approval must keep or return the tenant to NO-GO.

## Pilot and release checklist

- [ ] Use a non-demo tenant with GO absent/false.
- [ ] Complete the documented shadow cycle with real, anonymized ERP and bank evidence.
- [ ] Verify order-level gross profit, reversals, credit notes, evidence membership, and claim-linked supplements.
- [ ] Require every overall pilot acceptance gate to PASS; N/A is not GO.
- [ ] Obtain finance, management, and legal sign-off with retained evidence.
- [ ] Implement and use the dedicated GO decision workflow.
- [ ] Exercise every guarded route in a production-like environment before allowing external payment execution.
- [ ] Confirm bank execution remains separately controlled and independently reconciled.
