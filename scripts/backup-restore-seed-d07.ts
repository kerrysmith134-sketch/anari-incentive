import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { sha256 } from "@anari/policy-dsl";
import { PgPlatformStore } from "../apps/api/src/platform-store.js";

const tenantId = "00000000-0000-4000-8000-000000000001";
const cycleId = "00000000-0000-4000-8000-000000000020";
const suffix = randomUUID().replace(/-/g, "").slice(0, 12);

const report = {
  acceptanceContractVersion: "NPV2-009-D07-v1",
  pass: true,
  financial: {
    verdict: "PASS",
    deltaMicros: "0",
    byOrder: [
      { orderId: "DRILL-D07-001", verdict: "PASS", deltaMicros: "0" },
    ],
  },
  evidenceCoverage: { verdict: "PASS" },
  supplement: { verdict: "PASS" },
  review: { verdict: "PASS", pendingDrafts: 0, unmeasurableReviews: 0 },
  dispute: { verdict: "PASS" },
};

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required");

  const pool = new Pool({ connectionString });
  const store = new PgPlatformStore(pool);
  try {
    const requester = await store.createPerson({
      tenantId,
      employeeCode: `DRILL-D07-REQUESTER-${suffix}`,
      displayName: "Backup Drill D-07 REQUESTER",
    });

    const pilot = await store.recordPilotAcceptanceRun({
      tenantId,
      cycleId,
      verdict: "PASS",
      reportHash: sha256({ report, suffix, kind: "report" }).replace(/^sha256:/, ""),
      sourceSnapshotHash: sha256({
        suffix,
        facts: ["backup-drill-source"],
      }).replace(/^sha256:/, ""),
      evidenceManifestHash: sha256({
        suffix,
        evidence: ["backup-drill-evidence"],
      }).replace(/^sha256:/, ""),
      report,
      inputSnapshot: {
        cycleId,
        sourceRecords: [
          { id: `D07-SOURCE-${suffix}`, orderId: "DRILL-D07-001" },
        ],
      },
      recordedBy: requester.id,
    });

    // Record a REQUESTED decision only. The backup drill verifies the persisted
    // request payload and its hash chain, but must never activate a settlement GO.
    const decision = await store.createSettlementGoRequest({
      tenantId,
      pilotAcceptanceRunId: pilot.id,
      legalEntityRefs: ["ANARI_DRILL_CN"],
      currencies: ["CNY"],
      payoutScopes: [
        "INCENTIVE_AWARD",
        "SETTLEMENT_BATCH",
        "PAYROLL",
        "STRATEGIC_POOL",
        "BOUNTY",
        "EQUITY_EXERCISE",
      ],
      effectiveFrom: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60_000).toISOString(),
      requestedBy: requester.id,
    });

    // Exercise every D-07 payout-source legal-entity binding. These are
    // synthetic, un-disbursed records; no approval, payout or export is performed.
    const grant = await store.createEquityGrant({
      tenantId,
      personId: requester.id,
      legalEntityRef: "ANARI_DRILL_CN",
      grantCode: `DRILL-D07-EQUITY-${suffix}`,
      grantType: "OPTION",
      totalUnits: "100",
      strikePrice: "1.00",
      currency: "CNY",
      grantDate: "2025-01-01T00:00:00.000Z",
      vestingStart: "2025-01-01T00:00:00.000Z",
      cliffMonths: 0,
      vestingMonths: 24,
    });
    const exercise = await store.createEquityExercise({
      tenantId,
      grantId: grant.id,
      units: "10",
      requestedBy: requester.id,
    });

    const bounty = await store.createBounty({
      tenantId,
      title: `Backup restore D-07 bounty ${suffix}`,
      description: "Synthetic un-disbursed source obligation for restore verification",
      rewardAmount: "50",
      currency: "CNY",
      legalEntityRef: "ANARI_DRILL_CN",
      createdBy: requester.id,
    });
    const strategicPoolCase = await store.createStrategicPoolCase({
      tenantId,
      cycleId,
      poolAmount: "100",
      capAmount: "100",
      currency: "CNY",
      legalEntityRef: "ANARI_DRILL_CN",
      rationale: "Synthetic un-disbursed strategic pool restore fixture",
      requestedBy: requester.id,
    });

    const [active, decisions, events] = await Promise.all([
      store.getActiveSettlementGo(tenantId),
      store.listSettlementGoDecisions(tenantId),
      store.listSettlementGoEvents(tenantId, decision.id),
    ]);
    if (active !== null) {
      throw new Error("D-07 backup seed unexpectedly activated a settlement GO");
    }
    if (
      decisions.length !== 1 ||
      decisions[0]?.id !== decision.id ||
      decisions[0]?.status !== "REQUESTED" ||
      decisions[0]?.version !== 1 ||
      decisions[0]?.financeApprovedBy ||
      decisions[0]?.managementApprovedBy ||
      decisions[0]?.legalApprovedBy ||
      decisions[0]?.rejectedBy ||
      decisions[0]?.rejectedAt ||
      decisions[0]?.rejectedStage ||
      decisions[0]?.rejectionReason ||
      decisions[0]?.revokedBy ||
      decisions[0]?.revokedAt ||
      decisions[0]?.revokeReason
    ) {
      throw new Error("D-07 backup seed must persist exactly one REQUESTED-only decision");
    }
    if (
      events.length !== 1 ||
      events[0]?.eventType !== "REQUESTED" ||
      events[0]?.sequence !== 1 ||
      events[0]?.actorPersonId !== requester.id ||
      events[0]?.actorRole !== "TENANT_ADMIN"
    ) {
      throw new Error("D-07 backup seed must persist exactly one REQUESTED event");
    }

    console.log(
      `seeded D-07 REQUESTED-only pilot=${pilot.id} decision=${decision.id} events=${events.length} equityGrant=${grant.id} equityExercise=${exercise.id} bounty=${bounty.id} strategicPoolCase=${strategicPoolCase.id}; no active GO`,
    );
  } finally {
    await pool.end();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
