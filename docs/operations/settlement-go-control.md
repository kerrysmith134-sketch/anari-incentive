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
- Equity exercise settlement resolves the source `EquityGrant.legalEntityRef` inside the execution lock; newly created grants require an explicit nonblank entity reference at both the API contract and Memory/PostgreSQL adapter boundaries, while historical grants with a NULL entity remain NO-GO. The current `EquityExercise` lifecycle is OPTION-only because its economics are units multiplied by strike price. A zero-strike OPTION is cashless; a positive-strike OPTION requires one VALID POSTED PAYMENT FinancialFact linked by `equityExerciseId` with exact amount, currency, legal entity and grant contract. Every OPTION exercise also requires one immutable Legal-verified external share-register evidence record matching holder, units and entity. RSU share release and SAR fair-value cash settlement remain NO-GO until separate lifecycle models exist. Linked payment facts require both the `integration` role and a configured service-principal identity; ordinary admin or human integration-role sessions are not sufficient. The settlement actor must be distinct from requester, approver and delivery verifier. PostgreSQL triggers restrict exercises to `PENDING → APPROVED → SETTLED`, require an independent approver, freeze the approved economic snapshot, reject direct pre-settled inserts and serialize payment reversals against settlement. Migration 136 additionally requires a source-bound, balanced PAYMENT journal with exact CASH debit / EQUITY_CONTRIBUTION credit and makes its header and lines immutable after settlement. `EQUITY_CONTRIBUTION` is a dedicated control account; Finance/Legal must approve each legal entity's mapping to share capital/share premium and any par-value allocation before production posting. Exercise audit rows cannot be deleted. Migration 135 aborts if any legacy `SETTLED` exercise exists, because its prior payment/share evidence cannot be inferred. No entity is inferred from tenant settings.
- Bounty payment acceptance resolves `Bounty.legalEntityRef` from the persisted bounty row inside the execution lock. New bounty creation requires a nonblank entity in Zod/OpenAPI and both Memory/PostgreSQL adapters. Migration 128 enforces the binding in PostgreSQL and prevents a valid source entity from being changed; historical NULL/blank bounties remain NO-GO until one-time remediation.
- Strategic-pool settlement resolves `StrategicPoolCase.legalEntityRef` from the persisted source case inside the execution lock. New case creation requires a nonblank entity in Zod/OpenAPI, TenantPort and both Memory/PostgreSQL adapters. Migration 131 enforces new inserts and prevents a valid source binding from changing; historical NULL/blank cases remain NO-GO until one-time remediation. The entity reference is captured when the pool obligation is created, not supplied again at settlement time. Migration 131 does not establish a foreign key to a canonical legal-entity master: the source binding is an accountable request-time assertion, and payout remains constrained by the independently approved D-07 entity allowlist. A canonical entity registry/reference validation is still a separate hardening item.
- All guarded payout paths resolve the actual source currency and a non-empty legal-entity list inside the execution lock. The public TenantPort contract now requires `legalEntityRefs: string[]`; both Memory and PostgreSQL adapters reject missing, empty, blank or unapproved entity lists. The `EQUITY_EXERCISE` payout scope is accepted by the domain type, request contract and OpenAPI schema; the maximum scope count is six.

### Settlement-batch source binding — implemented (migrations 132/133)

The former settlement-line source-ownership gap is now closed in the runtime and database layers:

- PostgreSQL and Memory settlement creation require exactly one ACTIVE employment contract matching tenant, person and currency, covering the full evaluation-cycle UTC calendar-date range.
- The PostgreSQL transaction locks the cycle, people and all existing contract rows before resolving the candidate set. The person-row lock also serializes inserts referencing that person.
- Each settlement line persists `contract_id` and `legal_entity_ref`. Migration 132 adds the composite tenant/contract/person foreign key, source index, provenance validation triggers and DRAFT-only source-field mutation boundary.
- Memory uses the same `resolveSettlementContractBindings` function. The HTTP request does not accept caller-selected contract IDs or legal entities.
- Settlement export and acknowledgement resolve the persisted line-level entity set inside the D-07 execution lock. Missing or inconsistent source bindings remain NO-GO.

Migration 132's original date casts depended on the PostgreSQL session `TimeZone`, while the application resolver uses UTC calendar dates. Migration 133 introduces an explicit UTC-date function, rewrites both source-validation triggers, validates already-bound rows before preserving them, and retries backfill only for wholly unbound DRAFT batches. The upgrade test runs with a Pacific/Honolulu database default and proves that the UTC boundary row is still backfilled and accepted by the database guards.

Historical records are handled fail-closed: only a single unambiguous ACTIVE contract with a nonblank legal entity is eligible for automatic backfill. Ambiguous, incomplete or unmatched rows remain unbound and cannot pass D-07. Closed batches that still lack provenance are not silently rewritten; they require an authorized reconciliation/remediation path.

The employment-contract table still does not impose a global no-overlap constraint. Settlement creation protects its own source decision with row locks and rejects multiple matching contracts. A canonical legal-entity registry foreign key is also a separate hardening item; the persisted contract entity and the independently approved D-07 entity allowlist remain the current source and authorization controls.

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
- Migration 135 binds one POSTED exercise PAYMENT FinancialFact to a positive-cost OPTION exercise, adds append-only Legal-verified share-register evidence, adds `equity_exercises.settled_by`, and restricts new exercise rows to PENDING requests on OPTION grants. Its transition trigger enforces `PENDING → APPROVED → SETTLED`, a distinct approver, version increments, immutable economic fields after approval and no row deletion. The migration fails before commit if any legacy exercise is already `SETTLED`, or if a live `PENDING`/`APPROVED` RSU/SAR exercise exists; those rows require separately approved reconciliation or a dedicated lifecycle migration rather than inferred evidence. SETTLED proof is payment plus delivery for positive-cost OPTION and delivery only for zero-strike OPTION. The reversal trigger locks the linked exercise row so a reversal cannot race settlement. Migration 136 additionally requires the payment's matching balanced CASH/EQUITY_CONTRIBUTION journal and freezes linked journal records after settlement. The contribution control account must be mapped to the entity's approved equity accounting policy; this software gate does not decide nominal share capital versus share premium allocation. Recovery after settlement must use a separate clawback/recovery process.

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
- [ ] Before applying migrations 135–140, run [`equity-exercise-migration-preflight.sql`](./equity-exercise-migration-preflight.sql) on the target database using an approved read-only role with full-tenant visibility. Archive the summary and detail output. No legacy `SETTLED` exercise or `PENDING`/`APPROVED` RSU/SAR exercise may remain; reconcile blockers in a separately approved process before retrying. Review any pre-existing linked FinancialFact (migration 140 refuses unsigned legacy links), missing legal-entity rows and any conflicting `EQUITY_CONTRIBUTION` account definition. Confirm migration 136 seeds `EQUITY_CONTRIBUTION` and Finance has approved its mapping for every legal entity in the settlement GO scope; migrations 137/138/139 are applied, Vault byte-hash verification is active, tenant/exercise artifact-reference scoping is enforced, and the DBA HMAC keyring is provisioned.
- [ ] In production OIDC configuration, `SERVICE_PRINCIPAL_CLIENT_IDS` allowlists machine client IDs. `EQUITY_PAYMENT_SOURCE_CLIENT_IDS_JSON` maps each exact `sourceSystem` to one or more of those `azp` IDs; every mapped ID must also be in the global allowlist. The linked-payment route requires the authenticated `servicePrincipalClientId` to match the `sourceSystem` mapping and the `integration` role, with no `person_id`. A different allowlisted service principal, an unmapped source, or a human token with the integration role is rejected. Missing source bindings leave linked equity-payment writes fail-closed.
- [ ] The payment source is bound to an allowlisted bank connector/service principal; a caller-supplied `VALID` / `POSTED` status alone is not proof of cash receipt. The linked payment must reconcile to the external bank statement and the corresponding accounting/journal entry before live settlement. Migration 136 enforces the GL journal match at the database boundary; the bank-side reconciliation still requires a provider-specific reconciliation result.
- [ ] `EQUITY_ARTIFACTS_ROOT` points to the read-only Vault sidecar mount. Every artifact must be stored under `equity/<tenant-id>/<exercise-id>/<object-path>` and referenced as `vault://equity/<tenant-id>/<exercise-id>/<object-path>`. The API and PostgreSQL migration 139 both bind the object reference to the evidence row tenant and exercise; cross-tenant/cross-exercise references are rejected. The API rejects symlinks/path traversal, enforces a size cap, hashes opened file bytes and compares the result to the submitted expected digest. It persists the computed digest, filesystem version fingerprint, size and verification time; migration 137 keeps caller-attested legacy evidence ineligible for settlement.
- [ ] Migration 138 has provisioned `equity_artifact_attestation_keyring` using a 32-byte secret delivered through the one-time DBA/migrator channel. The API receives the same key from Secret Manager; `anari_app` has no SELECT/INSERT/UPDATE/DELETE privilege on the keyring. A PostgreSQL `SECURITY DEFINER` trigger verifies the HMAC over the full evidence snapshot, so direct SQL cannot self-assert `VAULT_MOUNT_SHA256_V1`. The PG integration test proves a forged direct INSERT is rejected. The current design uses one active key; do not rotate it without a versioned re-attestation migration.
- [ ] OPTION exercise settlement is tested with a verified integration-originated payment and an artifact read from the production Vault mount; missing, partial, wrong-currency, wrong-entity, duplicate, stale, reversed, wrong-digest, oversized, symlinked or legacy-unverified evidence must fail closed.

A green CI run, a demo tenant, a feature-module flag, or an ordinary tenant setting is never evidence of production GO.


## Payment source attestation (migration 140)

Linked OPTION payment facts are signed by the API only after the authenticated service-principal `azp` is matched against the configured `sourceSystem` allowlist. The signature covers the tenant, exercise, source system/record, client id, amount, currency, quality/recognition state, legal entity, contract, instrument, payment document, accounting period and source version. PostgreSQL migration 140 validates this purpose-separated HMAC with the existing protected attestation keyring before accepting an insert or update. The HMAC key is never available to `anari_app`; direct SQL writes without a valid signature fail closed.

This attestation proves that the trusted API accepted the OIDC source/client binding. It is not proof that the bank has actually received cash or that the source provider itself is honest. Real bank statement ingestion, independent cash reconciliation and matching GL evidence remain mandatory. Do not expose `DATABASE_URL` or `anari_app` credentials to providers.
