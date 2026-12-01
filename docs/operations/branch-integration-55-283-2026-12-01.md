# D-07 branch integration audit: 55 base-only vs 283 feature-only commits

Date: 2026-12-01

## Decision

Use `e503fd2c45d0288301b890eee5f287fb01fba0ab` (branch `fix/settlement-go-pilot-contract`) as the functional source of truth.

Do **not** merge or cherry-pick the 55 commits from `feat/auditable-settlement-go` wholesale. The branches diverged from `ee119cb9fc1376ffad8badd7d5fc1d148536b722`; the base-only branch has 55 unique commits and the feature branch has 283. All 24 paths changed by the 55-commit branch are also changed by the feature branch. File-level inspection shows the feature branch contains later and stricter implementations, not an additive patch set. The safe integration is therefore a semantic backport of any uncovered regression assertions, not a source merge that would overwrite later work.

This branch is cut directly from the verified feature baseline. The only code change so far is a test-only restoration of API-level equity D-07 scope assertions. No production branch has been changed.

## Commit-set disposition

The 55 base-only commits were enumerated against the common ancestor. Their intent maps into three groups:

1. D-07 transaction-bound execution and serialization (commits 1–16): superseded by the feature branch's central tenant transaction context, lock-held `resolveScope` execution contract, PostgreSQL client reuse across `PgPlatformStore` and `PgStore`, plus later source-row locking and commit-after-effects fixes.
2. D-07 authorization immutability and request-event verification (commits 17–24): superseded by the feature branch's immutable authorization schema and stronger runtime validation of the complete REQUESTED event payload. The feature tests also re-hash deliberately malformed approval-event chains to prove that semantic validation, not merely stale hashes, rejects them.
3. Equity exercise payout scope and grant legal-entity binding (commits 25–55): superseded by the feature branch's equity scope, persisted source entity, row locks, expected currency/entity snapshot check, plus broader entity binding for employment contracts, bounties, award lines and strategic-pool obligations.

| # | Base-only SHA | Commit subject | Disposition |
|---:|---|---|---|
| 1 | `b364322b05` | place PostgreSQL transaction context after module imports | Replaced by centralized transaction context |
| 2 | `56321353e2` | hold D-07 execution lock through award bank-file download authorisation | Replaced by lock-held route resolver and commit-before-response |
| 3 | `00c8724c84` | test payout serialization against settlement GO revocation and new pilot snapshots | PG race assertion retained in feature PG suite |
| 4 | `6b26a7cec1` | reuse tenant transaction context for nested PostgreSQL payout operations | Replaced by shared PoolClient context |
| 5 | `6ce6372eb1` | hold D-07 authorization lock through equity and bounty settlement actions | Replaced by source-snapshot-bound settlement |
| 6 | `d2b79fc919` | hold D-07 authorization lock through strategic pool settlement | Replaced by atomic strategic-pool settlement |
| 7 | `220c289065` | hold D-07 authorization lock across settlement export creation and acknowledgement | Replaced by lock-held settlement export routes |
| 8 | `b93dd01391` | hold D-07 authorization lock across settlement batch export and acknowledgement | Replaced by lock-held batch export routes |
| 9 | `1487a6e94f` | serialize payroll bank, tax and payout exports against D-07 revocation | Replaced by locked payroll source reads and scoped export execution |
| 10 | `f544f0f3c4` | hold D-07 authorization lock through payroll pay and reversal | Replaced by lock-held payroll mutations |
| 11 | `c9a1df50dd` | hold D-07 execution lock across award export, acknowledgement and payment recording | Replaced by persisted line entity resolution under lock |
| 12 | `22105d15cc` | add lock-held D-07 execution wrapper for payout operations | Replaced by mandatory callback-based execution contract |
| 13 | `b29e18d07c` | serialize new pilot snapshots against in-flight GO-authorized payouts | PG race and execution-lock regression retained |
| 14 | `601db64f49` | mirror GO execution serialization in memory platform store | Replaced by tenant command-lock serialization |
| 15 | `9503f2df22` | serialize payout execution against GO revocation and new pilot reports | Replaced by PG transaction and Memory lock implementations |
| 16 | `353920a028` | add transaction-held D-07 authorization contract | Replaced by `resolveScope` contract and shared transaction context |
| 17 | `0a60489c30` | verify the database rejects D-07 authorization scope mutation | Retained by identical migration 125 and feature PG trigger assertions |
| 18 | `e9d244ff71` | test D-07 request event prevents silent scope mutation | Superseded by full request-event and semantic-chain attack tests |
| 19 | `f0a09d242c` | register D-07 authorization immutability migration 125 | Same migration 125 is already present, byte-for-byte |
| 20 | `a762b60d60` | make D-07 authorization scope immutable at the database layer | Same migration 125 is already present, byte-for-byte |
| 21 | `947a130aa0` | verify full D-07 request payload against persisted decision | Replaced by complete REQUESTED payload validation |
| 22 | `2b4990f699` | bind PostgreSQL GO authorization to the exact pilot snapshot | Replaced by feature branch's locked pilot-run and decision validation |
| 23 | `9dd3a7f140` | verify all immutable D-07 scopes against the request event | Replaced by semantic payload validation and mutation tests |
| 24 | `e832836425` | bind memory GO authorization to the exact pilot snapshot | Replaced by Memory tenant lock and event validation |
| 25 | `e87542b303` | record award export entity gap in D-07 production no-go conditions | Resolved by immutable award-line entity binding and scoped exports |
| 26 | `8c9609e578` | test that payroll-only D-07 authorization cannot settle equity exercises | API regression restored in this integration branch |
| 27 | `6d98dbbd97` | test that equity grant API fails closed without legal entity | Existing feature API and Memory adapter negative tests |
| 28 | `99d83d1ad2` | verify PostgreSQL equity legal entity persistence and exercise lookup | Superseded by feature PG persistence and locked settlement tests |
| 29 | `f2e473dfb4` | document equity exercise in request-time D-07 payout scopes | Retained in feature contracts and operational docs |
| 30 | `7fa8c4085a` | supply required legal entity in equity grant API tests | Existing feature contract/API negative test |
| 31 | `6aa16dc74d` | refresh generated request contract for required equity legal entity | Keep feature-generated request contracts |
| 32 | `e265c784e7` | add equity grant entity binding to production D-07 release checklist | Keep feature operational checklist |
| 33 | `6a6bb9e891` | document equity legal entity resolution and legacy fail-closed rule | Enforced by feature route and adapter fail-closed checks |
| 34 | `0901a1462c` | document Equity Exercise as its own D-07 payout scope | Retained in feature payout scope contract |
| 35 | `c88862d072` | document required equity legal entity in OpenAPI | Keep feature OpenAPI |
| 36 | `8b49d0c11e` | register equity grant request schema in generated contracts | Keep feature-generated contracts |
| 37 | `faac380dc5` | require SettlementPort in rewards routes for scoped equity D-07 guard | Replaced by feature rewards route's execution wrapper |
| 38 | `caa0524794` | test equity D-07 scope and fail-closed legacy entity behavior | Matching/wrong-entity route assertions restored; legacy absence remains fail-closed in route |
| 39 | `a1e8edb45c` | register migration 124 equity D-07 schema change | Same migration 124 is already present, byte-for-byte |
| 40 | `ff2ee6abd1` | add D-07 equity settlement scope and legal entity binding migration | Same migration 124 is already present, byte-for-byte |
| 41 | `0c176a0686` | enforce D-07 scope and authoritative entity before equity exercise settlement | Replaced by feature locked source lookup and immutable snapshot check |
| 42 | `39634f6aa4` | map equity grant legal entity reference from PostgreSQL rows | Replaced by feature PG mapping |
| 43 | `f235dc3534` | add PostgreSQL equity exercise lookup | Replaced by feature PG lookup and row locking |
| 44 | `e0cb155748` | bind legal entity ref in PostgreSQL equity grant insert | Replaced by feature PG persistence |
| 45 | `f3693bea6a` | insert equity grant legal entity into PostgreSQL | Replaced by feature PG persistence |
| 46 | `13c1ca095a` | accept legal entity ref in PostgreSQL equity grant creation | Replaced by feature PG adapter contract |
| 47 | `d0b14ee4c9` | add memory equity exercise lookup | Replaced by feature Memory lookup |
| 48 | `0e9e4f542a` | persist legal entity ref in memory equity grant | Replaced by feature Memory persistence |
| 49 | `84dc7a0e1b` | accept legal entity ref in memory equity grant creation | Replaced by feature Memory contract |
| 50 | `1f5a406025` | carry legal entity ref through EquityGrant store port | Replaced by feature port/domain contract |
| 51 | `f058c9bfb1` | add tenant-scoped equity exercise lookup to IncentivePort | Replaced by feature port contract |
| 52 | `a8c8e390d1` | extend D-07 request contract to EQUITY_EXERCISE | Retained in feature contracts |
| 53 | `1053eb8d69` | require legal entity on new equity grant API requests | Existing feature schema/API test; adapter also fails closed |
| 54 | `424024aac8` | add explicit EQUITY_EXERCISE D-07 payout scope | Retained in feature domain/contracts and rewards route |
| 55 | `b9934b1171` | add legal-entity binding to equity grants | Retained and extended across multiple payout source types |

## Overlapping paths and resolution rules

The 24 paths touched by both sides are:

- Tests: `apps/api/src/__tests__/api.test.ts`, `pg-store.test.ts`, `settlement-go.test.ts`.
- Memory/PostgreSQL adapters and transaction glue: `apps/api/src/adapters/memory/incentive.memory.ts`, `memory/tenant.memory.ts`, `adapters/postgres/base.postgres.ts`, `postgres/incentive.postgres.ts`, `postgres/tenant.postgres.ts`, `apps/api/src/http-helpers.ts`.
- Business routes: `ledger.routes.ts`, `rewards.routes.ts`, `payroll-runs.routes.ts`, `settlement-budget.routes.ts`, `settlement-exports.routes.ts`, `strategic-pool.routes.ts`.
- Contracts: `apps/api/src/store-ports.ts`, `packages/contracts/src/index.ts`, `packages/domain/src/types.ts`.
- DB and API documentation: migrations 124/125, `db/migrations/manifest.json`, generated request contracts, OpenAPI and settlement GO control documentation.

Resolution rules:

- Keep the feature branch's transaction-context implementation. Its PostgreSQL GO executor locks the authorization and pilot snapshot, resolves source currency/legal entity while those locks are held, and runs nested `PgStore` writes through the same PoolClient. Failed client/transaction state is propagated and prevents COMMIT.
- Keep the feature branch's source-obligation model and immutable entity bindings. Do not restore caller-supplied `legalEntityRefs` or currency as the source of truth.
- Keep feature route sequencing: perform the protected write or export under the GO transaction, and emit success response/metrics/notifications only after commit.
- Keep the feature branch's `manifest.json` and migrations 126–133. Do not overwrite it with the older base manifest.
- Migrations 124 and 125 have identical blob contents on both branches and must appear once in the migration chain. No duplicate migration should be created by this integration.
- Keep feature-generated contracts and OpenAPI; regenerate them from source only if the contract source changes.

## Regression coverage carried forward

The following unique base-branch test intent is already present in stronger form on the feature line:

- PG race between active payout, GO revocation and a newer pilot snapshot: the feature `pg-store.test.ts` exercises the real PostgreSQL transaction lock while attempting both revocation and a new pilot write.
- Authorization-chain tampering: the feature `settlement-go.test.ts` mutates actor role, stage, status and version, recomputes the entire event hash chain, and asserts the semantically invalid chain still becomes NO-GO.
- Required equity-grant entity: the feature `api.test.ts` rejects missing entity at both the adapter and HTTP boundaries; the feature route also fails closed for a persisted legacy grant without an entity.

Two API-level equity scope regressions were absent as explicit tests on the feature line and are added in this integration branch:

- An `EQUITY_EXERCISE` GO can settle only an exercise whose locked grant entity is included in the signed scope; the wrong-entity exercise stays APPROVED.
- A `PAYROLL`-only GO cannot settle an equity exercise; the exercise stays APPROVED.

The feature branch already tests the PostgreSQL adapter's expected currency/entity snapshot mismatch (`EQUITY_EXERCISE_SCOPE_CHANGED`) and verifies that the exercise remains APPROVED.

## Integration and validation result

The semantic integration was merged into `fix/settlement-go-pilot-contract` by PR #16 on 2026-12-01. Squash merge commit: `1ec485a989fb48580b2c243e7410629a10e7adf6`. The merge target was the feature baseline branch, not `main` and not a production deployment branch.

Candidate HEAD tested: `726975adfd681e45953c60ebdcb906a498445e91`.

GitHub Actions results on that exact tree:

- CI #798: **success** — `npm ci`, `npm run typecheck`, `npm test`, migration manifest check, Docker Compose config, `npm run test:pg`, `npm run test:pg-upgrade`, and Playwright `npm run test:e2e`.
- Security & supply chain #794: **success** — lockfile integrity, `npm audit --audit-level=high`, Docker image build, and Trivy scan for fixable HIGH/CRITICAL findings.

The migration manifest check passed for the preserved 123–133 chain. The employment-contract `start_date/end_date` and evaluation-cycle `starts_at/ends_at` columns are all `timestamptz`; migration 133's UTC calendar helper therefore receives matching timestamp types and does not require a follow-up migration.

## Remaining production release gate

The functional branch integration is complete, but this merge does **not** authorize production deployment or live settlement GO activation. Before production:

1. Verify actual production environment/secrets, OIDC issuer/JWKS, database roles/RLS, worker/API identity, and aggregate connection budgets across replicas.
2. Perform a production-like database backup and isolated restore; validate row counts, checksums, RLS policies, constraints and triggers.
3. Rehearse deployment rollback and the data/migration rollback strategy against a restored copy, including forward-only treatment of immutable financial evidence.
4. Run an isolated production-like payout/export rehearsal with GO scope, revocation and pilot-snapshot race checks. Keep live GO disabled until the evidence and sign-off are complete.
