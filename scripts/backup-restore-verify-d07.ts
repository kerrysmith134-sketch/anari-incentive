import { Pool } from "pg";
import { sha256 } from "@anari/policy-dsl";
import { PgPlatformStore } from "../apps/api/src/platform-store.js";

const tenantId = "00000000-0000-4000-8000-000000000001";
const expectedLegalEntity = "ANARI_DRILL_CN";

function sha256Hex(value: unknown): string {
  return sha256(value).replace(/^sha256:/, "");
}

function sameStrings(actual: unknown, expected: string[]): boolean {
  return Array.isArray(actual) &&
    actual.length === expected.length &&
    actual.every((value, index) => value === expected[index]);
}

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required");

  const pool = new Pool({ connectionString });
  const store = new PgPlatformStore(pool);
  try {
    const [active, decisions] = await Promise.all([
      store.getActiveSettlementGo(tenantId),
      store.listSettlementGoDecisions(tenantId),
    ]);

    // A restore drill must preserve request evidence without activating the
    // financial execution gate. This is an explicit negative assertion.
    if (active !== null) {
      throw new Error("restored backup drill unexpectedly contains an active D-07 GO");
    }
    if (decisions.length !== 1) {
      throw new Error(`expected exactly one synthetic D-07 decision, found ${decisions.length}`);
    }
    const decision = decisions[0]!;
    if (
      decision.status !== "REQUESTED" ||
      decision.version !== 1 ||
      decision.financeApprovedBy ||
      decision.financeApprovedAt ||
      decision.managementApprovedBy ||
      decision.managementApprovedAt ||
      decision.legalApprovedBy ||
      decision.legalApprovedAt ||
      decision.rejectedBy ||
      decision.rejectedAt ||
      decision.rejectedStage ||
      decision.rejectionReason ||
      decision.revokedBy ||
      decision.revokedAt ||
      decision.revokeReason
    ) {
      throw new Error("restored D-07 request is not REQUESTED-only");
    }

    const pilot = await store.getPilotAcceptanceRun(tenantId, decision.pilotAcceptanceRunId);
    if (
      pilot.verdict !== "PASS" ||
      pilot.report.pass !== true ||
      pilot.cycleId !== decision.cycleId ||
      pilot.reportHash !== decision.reportHash ||
      pilot.sourceSnapshotHash !== decision.sourceSnapshotHash ||
      pilot.evidenceManifestHash !== decision.evidenceManifestHash
    ) {
      throw new Error("restored D-07 request is not bound to its persisted PASS pilot snapshot");
    }

    const events = await store.listSettlementGoEvents(tenantId, decision.id);
    if (events.length !== 1) {
      throw new Error(`expected one REQUESTED event, found ${events.length}`);
    }
    const event = events[0]!;
    if (
      event.eventType !== "REQUESTED" ||
      event.sequence !== 1 ||
      event.tenantId !== tenantId ||
      event.decisionId !== decision.id ||
      event.actorPersonId !== decision.requestedBy ||
      event.actorRole !== "TENANT_ADMIN" ||
      event.previousHash !== undefined
    ) {
      throw new Error("restored D-07 REQUESTED event metadata mismatch");
    }

    // Recompute the exact event hash used by the PostgreSQL adapter. The event
    // hash commits to the request payload, actor, tenant, sequence and timestamp.
    const eventCore = {
      tenantId: event.tenantId,
      decisionId: event.decisionId,
      sequence: event.sequence,
      eventType: event.eventType,
      actorPersonId: event.actorPersonId,
      actorRole: event.actorRole,
      payload: event.payload,
      previousHash: event.previousHash,
      createdAt: event.createdAt,
    };
    if (sha256Hex(eventCore) !== event.eventHash) {
      throw new Error("restored D-07 REQUESTED event hash mismatch");
    }

    const payload = event.payload;
    if (
      payload.pilotAcceptanceRunId !== decision.pilotAcceptanceRunId ||
      payload.cycleId !== decision.cycleId ||
      payload.reportHash !== decision.reportHash ||
      payload.sourceSnapshotHash !== decision.sourceSnapshotHash ||
      payload.evidenceManifestHash !== decision.evidenceManifestHash ||
      !sameStrings(payload.legalEntityRefs, decision.legalEntityRefs) ||
      !sameStrings(payload.currencies, decision.currencies) ||
      !sameStrings(payload.payoutScopes, decision.payoutScopes) ||
      payload.effectiveFrom !== decision.effectiveFrom ||
      payload.expiresAt !== decision.expiresAt ||
      payload.requestedAt !== decision.requestedAt ||
      payload.createdAt !== decision.createdAt
    ) {
      throw new Error("restored D-07 request payload does not match persisted decision scope");
    }
    if (
      !sameStrings(decision.legalEntityRefs, [expectedLegalEntity]) ||
      !sameStrings(decision.currencies, ["CNY"]) ||
      !decision.payoutScopes.includes("EQUITY_EXERCISE")
    ) {
      throw new Error("restored D-07 REQUESTED scope mismatch");
    }

    const { rows: entitySources } = await pool.query(
      `SELECT
         (SELECT count(*)::int FROM equity_grants
           WHERE tenant_id=$1 AND legal_entity_ref=$2) AS equity_grants,
         (SELECT count(*)::int
            FROM equity_exercises x
            JOIN equity_grants g
              ON g.tenant_id=x.tenant_id AND g.id=x.grant_id
           WHERE x.tenant_id=$1 AND g.legal_entity_ref=$2) AS equity_exercises,
         (SELECT count(*)::int
            FROM equity_exercises x
            JOIN equity_grants g
              ON g.tenant_id=x.tenant_id AND g.id=x.grant_id
           WHERE x.tenant_id=$1 AND g.legal_entity_ref=$2
             AND x.status='PENDING') AS pending_equity_exercises,
         (SELECT count(*)::int FROM bounties
           WHERE tenant_id=$1 AND legal_entity_ref=$2) AS bounties,
         (SELECT count(*)::int FROM strategic_pool_cases
           WHERE tenant_id=$1 AND legal_entity_ref=$2) AS strategic_pool_cases`,
      [tenantId, expectedLegalEntity],
    );
    const sources = entitySources[0]!;
    for (const key of [
      "equity_grants",
      "equity_exercises",
      "bounties",
      "strategic_pool_cases",
    ] as const) {
      if (Number(sources[key]) < 1) {
        throw new Error(`restored D-07 legal-entity source missing: ${key}`);
      }
    }
    if (Number(sources.pending_equity_exercises) !== 1) {
      throw new Error("restored synthetic equity exercise must remain PENDING and unapproved");
    }

    console.log(
      `D-07 REQUESTED-only restored and verified: decision=${decision.id}, events=1, activeGO=false, entitySources=${JSON.stringify(sources)}`,
    );
  } finally {
    await pool.end();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
