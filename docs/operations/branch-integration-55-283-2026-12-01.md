# D-07 branch integration audit: 55 base-only vs 283 feature-only commits

Date: 2026-12-01

## Decision

Use `e503fd2c45d0288301b890eee5f287fb01fba0ab` (branch `fix/settlement-go-pilot-contract`) as the functional source of truth.

Do **not** merge or cherry-pick the 55 commits from `feat/auditable-settlement-go` wholesale. The branches diverged from `ee119cb9fc1376ffad8badd7d5fc1d148536b722`; the base-only branch has 55 unique commits and the feature branch has 283. All 24 paths changed by the 55-commit branch are also changed by the feature branch. File-level inspection shows the feature branch contains later and stricter implementations, not an additive patch set. The safe integration is therefore a semantic backport of any uncovered regression assertions, not a source merge that would overwrite later work.

At the time of this initial audit snapshot, the candidate had been cut directly from the verified feature baseline and contained only the API-level equity D-07 regression-test restoration. The subsequent implementation and validation state is recorded in the addendum below. No production branch has been changed.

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

## Validation and release gate

The initial test-only candidate described in this snapshot was subsequently expanded by the implementation recorded in the addendum below. The baseline `e503fd2` remains the user-designated validated functional baseline; every later candidate HEAD still requires its own complete CI and security evidence.

Required before merging this candidate:

1. Full CI and typecheck on the candidate HEAD.
2. `npm run test:pg`, including the new/current D-07 PostgreSQL cross-store and upgrade-sensitive suites.
3. `npm run test:pg:upgrade` or the repository's canonical `scripts/test-pg-upgrade.sh` against both empty and populated predecessor schemas.
4. Full Playwright E2E and API-level D-07 payout/export cases.
5. Verify generated migration manifest checksums and that migrations 123–133 apply in order without drift.
6. Only after tests pass, perform a production-like backup, restore into an isolated database, verify row counts/checksums/RLS/triggers, rehearse release rollback, and then review production secrets, pool limits, OIDC, database roles and GO activation controls.

No production deployment or live settlement GO activation is authorized by this integration candidate.

## Subsequent implementation and validation addendum (2026-12-01)

This addendum supersedes the initial candidate-scope and validation-status statements above; it does not change the 55-commit semantic disposition.

### Candidate changes after the initial snapshot

The integration branch remains based on `e503fd2c45d0288301b890eee5f287fb01fba0ab`; no change was pushed to `main` or to the original feature branch.

Additional changes include:

- Restored `CreateEquityGrant` in `requestSchemaRegistry` and regenerated the 75-entry request contract manifest. The required `legalEntityRef` field remains mandatory; the feature-side stricter employment-contract and strategic-pool legal-entity contracts are retained.
- Backported the PR #17 latest-schema backup/restore drill, migration-runner hardening, container ownership tests, release-gate workflow, and Docker/Trivy hardening by file, not by merging the PR's unrelated commit history.
- The Dockerfile upgrades Alpine packages in both stages; CI and release builds use fresh base pulls and no cache; the release flow scans and signs the same immutable candidate digest before promoting release tags.
- The D-07 restore fixture was corrected after source review found that the historical PR #17 fixture actually issued Finance, Management and Legal approvals and therefore created a synthetic APPROVED GO, despite its REQUESTED-only documentation. The current integration fixture creates only a REQUESTED decision/event, verifies the complete request payload and event hash, requires no approval/rejection/revocation metadata, and asserts `getActiveSettlementGo() === null`. It creates no paid/exported source obligations.
- The backup restore runner now expects exactly one D-07 request event and performs real tenant/foreign-tenant RLS behavior assertions on `gl_journals`, `settlement_lines`, `settlement_go_decisions`, `settlement_go_events`, and `pilot_acceptance_runs`, plus `anari_app BYPASSRLS=false`.
- The restore verifier checks that the synthetic Equity Exercise remains `PENDING`, not approved or settled.
- Production OIDC configuration now fails fast unless issuer, audience and JWKS URL are all provided. The API's JWT verifier always validates the configured audience; the previous “audience recommended” deployment wording was unsafe/inconsistent with runtime verification.
- Production runbook records the current pool layout: three API pools (business max 10, platform max 10, settlement execution default max 4) and one Worker pool (default max 10), with migration/backup/monitoring/rolling-deploy reserves.
- PostgreSQL `anari_app` provisioning is now DBA-owned and fail-closed: the seed checks `LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`, no role memberships, and no persistent `app.platform_admin` / `app.tenant_id` role defaults. It does not attempt `ALTER ROLE`; the migrator therefore does not need superuser/BYPASSRLS administration rights. PG integration tests inject an over-privileged role, require seed rejection, then simulate a DBA repair and verify the safe role passes.

### Evidence boundaries

The PR #17 historical head `8a7b84713b28544e353ccb93ba8f0707020dbaa5` did pass its then-current CI, E2E, dependency audit, Docker build and Trivy scan, and its 133-migration backup/restore drill. However, that historical fixture incorrectly created a synthetic APPROVED GO; its RLS behavior check only exercised `gl_journals`. Those historical green results are useful evidence for the original backup/restore infrastructure, but **must not be treated as proof of the corrected REQUESTED-only fixture or the expanded five-table RLS checks**.

The latest integration branch HEAD must have its own completed CI and Security workflow runs. A canceled or pending workflow, or a green run attached to an earlier SHA, is not a pass for the latest HEAD. In particular, do not carry forward the PR #17 Trivy result after changing the Dockerfile/workflow or the PR #17 restore result after changing the seed/verifier/RLS checks.

### Current completed candidate verification (2026-12-01)

The exact integration HEAD `d7d2a951da1cec1f2c279df95204afdfbd877ca4` has now completed both workflows successfully:

- CI [46757052434](https://github.com/kerrysmith134-sketch/anari-incentive/actions/runs/46757052434): `npm ci`, workflow/shell validation, typecheck, unit tests (1,889 passed / 124 skipped), migration manifest, Compose config, PostgreSQL integration, PostgreSQL upgrade, full-schema backup/restore and Playwright E2E all PASS.
- Security [46757049691](https://github.com/kerrysmith134-sketch/anari-incentive/actions/runs/46757049691): CI gate coverage, lockfile integrity, `npm audit --audit-level=high`, Docker build and Trivy fixable HIGH/CRITICAL scan all PASS.

The exact restore log confirms:

- 133/133 migrations applied and restored; 101 schema/data fingerprints identical; 33 representative tables compared.
- 151 tables, 147 RLS policies, 147 FORCE-RLS tables and 42 triggers.
- GL debit/credit both 3060.000000; amount-ledger/audit/JEV/award-payment/source-provenance verification passed.
- D-07 has one REQUESTED event; event hash, complete request scope and Pilot binding match; the synthetic equity exercise stays PENDING; `getActiveSettlementGo() === null`.
- Post-restore RLS behavior passed for `gl_journals`, `settlement_lines`, `settlement_go_decisions`, `settlement_go_events` and `pilot_acceptance_runs`: tenant rows visible, foreign-tenant rows zero; `anari_app BYPASSRLS=false`.
- Logical dump-to-queryable sample observation was 2.286s on the synthetic dataset only. The drill had no WAL archive and is not evidence of production PITR, offsite recovery or production-scale RPO/RTO.

This completes the repository-level CI/security/restore acceptance for this integration HEAD. It does **not** authorize a merge, production deployment or real settlement GO: production OIDC/secret injection, DBA role provisioning, live database connection budget, encrypted offsite/WAL-PITR restore, production-scale recovery and data-aware release rollback/cutover still need environment-specific rehearsal and approval.

### Release decision

The branch remains an integration candidate only. Do not merge it to `main`, deploy it to production, or activate real settlement GO until the exact candidate HEAD passes:

1. CI: typecheck, unit tests, migration-manifest check, compose config, PostgreSQL integration, PostgreSQL upgrade, full-schema backup/restore and E2E.
2. Security: dependency/lockfile audit and Docker build plus Trivy scan for fixable HIGH/CRITICAL findings.
3. Production rehearsal: secrets/OIDC/database-role and connection-budget review, encrypted offsite and WAL/PITR restore, production-scale recovery, and data-aware rollback/cutover approval.

## Current integration verification addendum (2026-12-02)

The current integration HEAD `9a306270fd1124bed8d4589e9fe85673db4b66fc` has completed fresh CI and Security workflows:

- CI [46829514101](https://github.com/kerrysmith134-sketch/anari-incentive/actions/runs/46829514101): typecheck, unit tests, migration manifest, Compose config, PostgreSQL integration, PostgreSQL upgrade (89→133), full-schema backup/restore, Playwright E2E all PASS.
- Security [46829514093](https://github.com/kerrysmith134-sketch/anari-incentive/actions/runs/46829514093): dependency/lockfile audit, CI gate coverage, Docker build, npm-free runtime smoke, Trivy fixable HIGH/CRITICAL scan all PASS.
- The runtime smoke verifies `/app/node_modules/.bin/tsx` is executable, `npm` and `npx` are absent, and the API started from the image and returned HTTP success from `/health`.
- The latest RLS seed guard covers role-level and database-level persistent settings and checks effective `current_setting('app.platform_admin')` / `current_setting('app.tenant_id')`; the PG suite proves both runner and direct SQL seed reject database-level elevation defaults.
- Latest restore: 133/133 migrations dumped/restored, 101 schema/data fingerprints identical, 33 representative tables compared, 151 tables, 147 RLS policies, 147 FORCE-RLS tables, 42 triggers; GL debit/credit both 3060.000000.
- D-07 restore remains a single REQUESTED event, with complete request/event hash/Pilot binding, a PENDING equity exercise, and `activeGO=false`; five-table post-restore tenant/foreign-tenant RLS assertions pass.

The npm-free runtime smoke step is now in both Security and Release workflows. The Release workflow itself is tag-triggered and has **not** been run for this feature branch: it first requires the tagged commit to be an ancestor of `main`. No production tag, main merge, production deployment, or live settlement GO has been performed or authorized.

