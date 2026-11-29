# Settlement GO Control (D-07)

## Purpose

The D-07 gate is an auditable, time-bounded authorization for financially operative settlement actions. It is not a mutable tenant setting and it does not replace batch approval, locked calculations, bank reconciliation, evidence validation, or individual payment controls.

A tenant without a valid GO decision remains NO-GO. Demo tenants are also NO-GO by default; enabling feature modules does not authorize payouts.

## Runtime contract

Each guarded route must satisfy all of the following:

1. The authenticated request resolves to the tenant owning the target object.
2. A persisted D-07 decision exists with status `APPROVED`.
3. The decision is within its `effectiveFrom` / `expiresAt` window and has not been revoked.
4. Its pilot acceptance run is still the latest persisted run for that cycle.
5. The run is a PASS and its report, source snapshot, and evidence-manifest hashes match the GO decision.
6. Its append-only event chain verifies from the initial `REQUESTED` event through the four ordered events `FINANCE_APPROVED → MANAGEMENT_APPROVED → LEGAL_APPROVED`.
7. The requester's identity and the three approvers are distinct.
8. The approved `payoutScopes` contains the operation being attempted.
9. The actual operation currency is included in the approved currency scope.
10. Where the business object carries a legal-entity key, every affected entity is included in the approved legal-entity scope; missing or blank entity keys fail closed.

A missing decision, expired or revoked decision, stale pilot snapshot, incomplete approvals, hash-chain mismatch, currency mismatch, missing entity key, or scope mismatch returns `403 SETTLEMENT_GO_REQUIRED`. Database and infrastructure errors propagate; they are never interpreted as authorization.

## Execution locking and transaction boundary

Authorization is held for the complete financially operative operation; a preflight `getActiveSettlementGo()` followed by a later unprotected write is not sufficient.

- PostgreSQL opens a short-lived transaction from a dedicated `settlementExecutionPool`. It sets the tenant RLS context with transaction-local `set_config('app.tenant_id', ..., true)`, locks the active approved decision row `FOR SHARE`, and locks the decision's evaluation-cycle row `FOR SHARE` while it revalidates the pilot run and event chain.
- Revocation updates the decision row under `FOR UPDATE`; recording a newer pilot acceptance locks the evaluation-cycle row `FOR UPDATE`. Both therefore wait for an already-authorized operation to complete. New operations cannot acquire an active GO after the revocation commits or after a superseding pilot snapshot is committed.
- Multiple PostgreSQL payout operations can hold compatible shared locks concurrently. The dedicated lock pool prevents a callback from holding a lock connection while waiting for a business write connection from that same pool. Its maximum size is configurable via `SETTLEMENT_EXECUTION_POOL_MAX` (default `4`).
- The Memory adapter uses a tenant-scoped command mutex for execution, request, approval, rejection, revocation and pilot-snapshot writes. This is deliberately more conservative: memory-mode operations for a tenant serialize rather than use a reader/writer lock.
- The route resolves the actual source object's currency and, where supported, legal-entity scope only after acquiring the execution lock. It then performs the export/payment/acknowledgement while the lock remains held.
- Tenant transactions always begin with `BEGIN` and a transaction-local tenant context. A failed operation attempts `ROLLBACK`; if rollback itself fails, the PostgreSQL client is released with the failure so the pool discards it. The original operation error remains the surfaced error. Platform-wide elevation is likewise transaction-local and is never stored on a pooled session.

The execution lock does not replace the business operation's own transaction, idempotency key, payment receipt uniqueness, audit append, or bank reconciliation. The protected operation must still commit those records atomically through its domain store.

## Pilot acceptance evidence

The report command can persist a report as an immutable acceptance candidate:

```bash
DATABASE_URL=postgres://... npm run pilot:report -- \
  --cycle <cycleId> \
  --persist \
  --recorded-by <tenantPersonId>
```

The report hash is calculated over the structured acceptance report. The source-snapshot hash commits to the full input set used for the calculation; the evidence-manifest hash commits to financial facts, claims, work packages, evidence, and evaluation records. The database stores the full report and input snapshot as append-only records.

A PASS report is accepted for GO consideration only when:
- all five overall gates are explicitly `PASS` (N/A is not GO);
- per-order gross-profit reconciliation exists, every order has zero delta, and the overall financial delta is zero;
- the manager-review gate reports zero pending and zero unmeasurable reviews; and
- the report carries the required `NPV2-009-D07-v1` acceptance contract marker.

A report marked FAIL can be retained for audit but can never support GO.

The CLI report is not itself an authorization. It only creates a durable acceptance record.

## Request and approval workflow

Tenant admin requests GO through:

`POST /api/v1/platform/tenants/:tenantId/settlement-go`

The request binds:
- the exact persisted pilot acceptance run and its three hashes;
- one or more legal entity references;
- the ISO 4217 currency scope;
- one or more payout scopes (`INCENTIVE_AWARD`, `SETTLEMENT_BATCH`, `PAYROLL`, `STRATEGIC_POOL`, `BOUNTY`, `EQUITY_EXERCISE`);
- an effective start and expiry.

The ordered approval routes are:

- `POST /api/v1/platform/tenants/:tenantId/settlement-go/:decisionId/approve/finance` — explicit `finance` role.
- `POST /api/v1/platform/tenants/:tenantId/settlement-go/:decisionId/approve/management` — explicit `manager` role.
- `POST /api/v1/platform/tenants/:tenantId/settlement-go/:decisionId/approve/legal` — explicit `legal` role.

The person identity is taken from the authenticated session, not from the request body. The requester and all approvers must be different people. Each stage can reject the request with a reason; a rejection is terminal. An approved decision can be revoked with a retained reason.

Decision events are append-only and SHA-256 hash chained. Runtime authorization revalidates the event sequence, actor separation, pilot hashes, and expiry rather than trusting a standalone boolean or status column.

Decision history and event history are available through:

- `GET /api/v1/platform/tenants/:tenantId/settlement-go`
- `GET /api/v1/platform/tenants/:tenantId/settlement-go/:decisionId/events`

## Guarded actions and payout scope

| Payout scope | Guarded actions |
|---|---|
| `INCENTIVE_AWARD` | Award batch export, acknowledgement, export download, and payment receipts |
| `SETTLEMENT_BATCH` | Settlement batch export/acknowledgement and settlement export creation/external acknowledgement |
| `PAYROLL` | Payroll CSV, bank and tax exports; payroll payment and reversal |
| `STRATEGIC_POOL` | Strategic pool settlement |
| `BOUNTY` | Bounty acceptance when a payment reference records disbursement |
| `EQUITY_EXERCISE` | Approved equity exercise settlement against the grant's explicit legal entity |

Draft preparation and internal calculation remain available without GO. An operator can prepare a settlement draft but cannot turn it into a payout/export/acknowledgement without the appropriate active scope.

## Legal-entity binding and remaining schema gaps

The runtime now resolves the entity dimension where the source record actually carries it:

- Incentive award export, acknowledgement and payment resolve the complete set of per-line `IncentiveAwardLine.legalEntityRef` values from the persisted batch while holding the D-07 execution lock. New batch creation requires a trimmed, nonblank entity on every line through Zod, the TenantPort and both Memory/PostgreSQL adapters. Migration 129 adds `incentive_award_lines.legal_entity_ref`, requires bindings on inserts and freezes valid source ownership; legacy NULL/blank lines may be remediated once and remain NO-GO until then. Payment adapters derive the accounting `legalEntityId` from the source line; a caller-supplied value is only a consistency assertion and a mismatch is rejected.
- Payroll exports, bank/tax files, payroll payment and reversal resolve each payroll line's employment contract and require every contract's `legalEntity` to be present and approved. New employment contract creation now requires a trimmed, nonblank `legalEntity` (1–128 characters) in the Zod API contract, TenantPort and both Memory/PostgreSQL adapters. Historical NULL contracts remain readable but are not eligible for a guarded payout until remediated.
- Equity exercise settlement resolves the source `EquityGrant.legalEntityRef` inside the execution lock; newly created grants require an explicit nonblank entity reference at both the API contract and Memory/PostgreSQL adapter boundaries, while historical grants with a NULL entity remain NO-GO. The adapter maps the persisted `legal_entity_ref` column back into the domain record. No entity is inferred from tenant settings.
- Bounty payment acceptance resolves `Bounty.legalEntityRef` from the persisted bounty row inside the execution lock. New bounty creation requires a nonblank entity in Zod/OpenAPI and both Memory/PostgreSQL adapters. Migration 128 enforces the binding in PostgreSQL and prevents a valid source entity from being changed; historical NULL/blank bounties remain NO-GO until one-time remediation.
- Strategic-pool settlement resolves `StrategicPoolCase.legalEntityRef` from the persisted source case inside the execution lock. New case creation requires a nonblank entity in Zod/OpenAPI, TenantPort and both Memory/PostgreSQL adapters. Migration 131 enforces new inserts and prevents a valid source binding from changing; historical NULL/blank cases remain NO-GO until one-time remediation. The entity reference is captured when the pool obligation is created, not supplied again at settlement time. Migration 131 does not establish a foreign key to a canonical legal-entity master: the source binding is an accountable request-time assertion, and payout remains constrained by the independently approved D-07 entity allowlist. A canonical entity registry/reference validation is still a separate hardening item.
- All guarded payout paths resolve the actual source currency and a non-empty legal-entity list inside the execution lock. The public TenantPort contract now requires `legalEntityRefs: string[]`; both Memory and PostgreSQL adapters reject missing, empty, blank or unapproved entity lists. The `EQUITY_EXERCISE` payout scope is accepted by the domain type, request contract and OpenAPI schema; the maximum scope count is six.

The following source objects still do not persist a sufficiently authoritative legal-entity reference at the payout object level:

- Settlement batch lines/batches (`SettlementLine` / `SettlementBatch`).

The remaining unresolved path is settlement-batch operations. Their route resolvers are explicitly fail-closed: they return an empty entity list and both Memory and PostgreSQL authorization adapters reject execution before invoking the operation callback. Strategic-pool cases now have a persisted source binding resolved under lock; historical unbound cases remain NO-GO until remediated. Award-batch and Bounty paths also resolve persisted source bindings under lock; legacy unbound rows still remain NO-GO. Payout category and currency approval are necessary but not sufficient. Settlement batches remain production NO-GO until every line has a database-verifiable source contract binding and the guard passes that exact reference. Do not infer the legal entity from the tenant's list of allowed entities or accept a payment-time assertion as source ownership evidence.

### Settlement-batch source-binding design gate

The current `amount_ledger` row records `person_id`, `cycle_id` and `currency`, but no employment-contract ID. `settlement_lines` likewise has no contract reference or legal-entity snapshot. `employment_contracts` contains the person, currency, effective dates, status and `legal_entity`; `evaluation_cycles` contains `starts_at` / `ends_at`. However, the employment-contract schema does not enforce non-overlapping ACTIVE contracts per person/currency at the database layer. The Payroll route detects overlaps at runtime, which is not enough to make settlement-line ownership authoritative by itself.

Before opening `SETTLEMENT_BATCH`, implement the following as one vertical slice:

1. In the settlement-batch creation transaction, lock the evaluation-cycle row and the relevant `people` rows, then lock all candidate employment-contract rows. The person-row lock must serialize a concurrent contract insert that references the same person; the contract-row locks must serialize updates to existing effective dates/status.
2. For every eligible locked ledger entry, require exactly one ACTIVE employment contract matching the same tenant, person and currency whose effective interval overlaps the evaluation cycle. Missing, blank-entity or ambiguous matches reject the whole batch; do not silently pick the latest contract.
3. Persist both `contract_id` and `legal_entity_ref` on each `settlement_line` in the same transaction. Add a composite tenant/contract foreign key and a database trigger that verifies the contract's person, currency, entity and cycle coverage. A line's source identity, amount, contract and entity must not be editable after the parent batch leaves DRAFT; status/active/acknowledgement workflow fields may still transition under their own rules.
4. Mirror the exact-one-contract resolver in Memory. The HTTP body must not accept contract IDs or entity references from a caller; they are resolved from platform source records.
5. Make every batch export/acknowledgement resolver read the persisted line-level entity set under the D-07 execution lock. Legacy lines with no exact contract provenance remain NO-GO until individually reconciled and remediated.

This design avoids putting a caller-selected entity on a batch and handles mixed-entity batches correctly: each line carries its own source contract and entity, while the GO decision must approve the complete distinct entity set.

## Immutable authorization payload

The original `REQUESTED` event is the cryptographic commitment to the complete authorization, not only to the pilot hashes. Runtime authorization compares the decision row against the event payload for:

- Pilot acceptance run and cycle IDs.
- Report, source-snapshot and evidence-manifest hashes.
- Legal-entity references, currencies and payout scopes.
- Effective-from and expiry timestamps.
- Requester identity, request timestamp and creation timestamp.

Each approval event is also checked for its exact actor role, stage, resulting status and monotonic version (Finance v2, Management v3, Legal v4), in addition to event type order, distinct actor identities and the hash chain.

The D-07 schema changes are deliberately split into ordered migrations:

- Migration 124 adds `equity_grants.legal_entity_ref` and extends the approved payout-scope constraint with `EQUITY_EXERCISE`. Historical grant rows remain NULL rather than receiving an inferred entity.
- Migration 125 adds a database trigger that rejects changes to the pilot snapshot, legal entities, currencies, payout scopes, effective/expiry window, requester identity and request timestamps. Approval and revocation fields remain mutable for the workflow.
- Migration 126 adds the decision state-machine trigger. It rejects deletes, pre-approved inserts, version skips and transitions outside the ordered approval/rejection/revocation state machine.
- Migration 127 requires a nonblank legal entity on every newly inserted employment contract and equity grant. It freezes an already-valid `employment_contracts.legal_entity` and `equity_grants.legal_entity_ref` at the database layer, including direct SQL updates; legacy NULL/blank values may be remediated once to a valid entity and are immutable thereafter.
- Migration 128 adds `bounties.legal_entity_ref`, requires a valid binding for new Bounty records and freezes it after insertion; legacy NULL/blank rows may be remediated once.
- Migration 129 adds `incentive_award_lines.legal_entity_ref`, requires a valid binding for new award lines and freezes it after insertion; legacy NULL/blank rows may be remediated once.
- Migration 130 locks the parent award batch for every source-line insert/update/delete and permits those mutations only while the batch is DRAFT. This serializes membership/content edits against DRAFT → SUBMITTED and freezes amounts, people, entity ownership and line membership before approval/export/payout.
- Migration 131 adds `strategic_pool_cases.legal_entity_ref`, requires a nonblank entity on new cases, and freezes a valid source binding against direct SQL changes; legacy NULL/blank values may be remediated once.

Both Memory and PostgreSQL revalidate the complete REQUESTED event commitment and the semantic contract of every approval event. The PostgreSQL upgrade smoke test verifies the 124 legal-entity column/scope constraint, both 125/126 trigger-function pairs, the 127 payroll/equity, 128 Bounty, 129/130 award-line, and 131 strategic-pool source-entity trigger-function pairs, plus FORCE RLS on the D-07 audit tables. Direct mutation attempts for every authorization field, invalid state rollback, row deletion and pre-approved insert are covered by PostgreSQL integration tests.

## Storage and security

- `pilot_acceptance_runs` is append-only.
- `settlement_go_events` is append-only.
- Tenant-scoped tables have RLS enabled and forced.
- A partial unique index permits at most one in-flight request per tenant.
- Approval state changes are performed transactionally with row locking and an audit-event append.
- Generic tenant settings reject writes to protected `settlementGo` and `modules` keys. Even a direct legacy `settings.settlementGo = true` value is ignored by the runtime gate.
- Feature-module flags and settlement GO are independent controls.

## Execution-time locking and PostgreSQL transactions

Every formal payout/export/acknowledgement route must call the lock-scoped `withSettlementGoExecution` wrapper with a `resolveScope` callback. Static scope snapshots read before the lock are not accepted.

The TenantPort contract is `withSettlementGoAuthorization`:

1. PostgreSQL opens a tenant-context transaction on the dedicated settlement execution pool.
2. It locks the active approved decision with `FOR SHARE`, then locks its pilot evaluation-cycle row with `FOR SHARE`.
3. Only after both locks are held does it run the required `resolveScope` to read the current source object's currency and legal-entity references. Currency must be nonblank and present in the approved GO currency list. The legal-entity list must be present and non-empty; every value must be nonblank and included in the approved GO entity list. Missing source ownership, an empty list, a blank value or any unapproved entity denies authorization before the operation callback runs.
4. It executes the complete business operation while those locks remain held, then commits and releases the lock connection.
5. Revocation locks the decision row with `FOR UPDATE`; a new pilot acceptance snapshot locks the cycle row with `FOR UPDATE`. Both wait until an already-authorized operation finishes. A newer pilot snapshot cannot race the active execution.

The lock-only pool is deliberately separate from the normal platform/business pools. This allows a guarded callback to use ordinary TenantPort transactions without deadlocking by trying to acquire a second connection from the pool currently holding its authorization lock. Its size is controlled by `SETTLEMENT_EXECUTION_POOL_MAX` (default 4, valid range 1–32); production sizing must account for the number of API replicas and the database connection budget. Shutdown drains the app before closing the business, platform and execution pools.

Memory uses the same tenant-keyed mutex for pilot snapshot writes, GO request/approval/rejection/revocation and guarded execution. The semantic lock contract is therefore exercised by both adapters.

PostgreSQL query rules:

- `tenantQuery` delegates to `transactionFor`; each tenant-scoped statement runs after `BEGIN` and transaction-local `set_config('app.tenant_id', ..., true)`.
- `platformQuery` delegates to `transaction`; explicit platform elevation is transaction-local via `set_config('app.platform_admin', 'on', true)`. `createPlatformPool` itself never enables a connection-wide administrator flag.
- `transaction` and `transactionFor` commit on success, attempt rollback on failure, and discard the client if rollback itself fails while preserving the original operation error.
- The remaining direct pool queries in TenantPort are limited to global `tenants` and `subscription_plans` catalog operations; tenant-owned RLS tables must use `tenantQuery` / `transactionFor`.

## Production release conditions

Do not enable live payout actions until all of these conditions are met:

- [ ] PR #7 per-order financial reconciliation and PR #11 complete manager-review evidence are merged and deployed.
- [ ] PR #9 route guards are merged and deployed.
- [ ] The D-07 workflow migration has been applied and RLS/append-only protections verified in the production database.
- [ ] The pilot report is generated from the intended tenant, cycle, real anonymized ERP/bank evidence and correct legal entities.
- [ ] All five overall acceptance gates and every per-order financial comparison pass.
- [ ] Finance, management, and legal approval are made by three distinct authenticated people.
- [ ] All requested currencies, legal entities and payout scopes are explicitly approved.
- [ ] Rejection, expiry, stale-snapshot invalidation, revocation, and wrong-scope denial are tested in a production-like environment.
- [ ] Each guarded route is tested end-to-end; bank execution remains separately controlled and independently reconciled.

A green CI run, a demo tenant, a feature-module flag, or an ordinary tenant setting is never evidence of production GO.
