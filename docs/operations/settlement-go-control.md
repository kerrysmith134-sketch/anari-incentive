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

A missing decision, expired or revoked decision, stale pilot snapshot, incomplete approvals, hash-chain mismatch, or scope mismatch returns `403 SETTLEMENT_GO_REQUIRED`. Database and infrastructure errors propagate; they are never interpreted as authorization.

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
- one or more payout scopes (`INCENTIVE_AWARD`, `SETTLEMENT_BATCH`, `PAYROLL`, `STRATEGIC_POOL`, `BOUNTY`);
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

Draft preparation and internal calculation remain available without GO. An operator can prepare a settlement draft but cannot turn it into a payout/export/acknowledgement without the appropriate active scope.

## Storage and security

- `pilot_acceptance_runs` is append-only.
- `settlement_go_events` is append-only.
- Tenant-scoped tables have RLS enabled and forced.
- A partial unique index permits at most one in-flight request per tenant.
- Approval state changes are performed transactionally with row locking and an audit-event append.
- Generic tenant settings reject writes to protected `settlementGo` and `modules` keys. Even a direct legacy `settings.settlementGo = true` value is ignored by the runtime gate.
- Feature-module flags and settlement GO are independent controls.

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
