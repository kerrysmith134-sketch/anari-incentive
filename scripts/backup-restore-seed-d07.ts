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
    const [requester, finance, management, legal] = await Promise.all(
      ["REQUESTER", "FINANCE", "MANAGEMENT", "LEGAL"].map((role) =>
        store.createPerson({
          tenantId,
          employeeCode: `DRILL-D07-${role}-${suffix}`,
          displayName: `Backup Drill D-07 ${role}`,
        }),
      ),
    );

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

    for (const [stage, person] of [
      ["FINANCE", finance],
      ["MANAGEMENT", management],
      ["LEGAL", legal],
    ] as const) {
      await store.approveSettlementGo({
        tenantId,
        decisionId: decision.id,
        stage,
        approvedBy: person.id,
      });
    }

    // Exercise every D-07 payout-source legal-entity binding. These are
    // synthetic, un-disbursed records; the active GO is evidence only and no
    // payout/export endpoint is invoked by this drill.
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
    await store.approveEquityExercise({
      tenantId,
      exerciseId: exercise.id,
      approvedBy: finance.id,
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

    const active = await store.getActiveSettlementGo(tenantId);
    const events = await store.listSettlementGoEvents(tenantId, decision.id);
    const expected = [
      "REQUESTED",
      "FINANCE_APPROVED",
      "MANAGEMENT_APPROVED",
      "LEGAL_APPROVED",
    ];
    if (
      active?.id !== decision.id ||
      events.map((event) => event.eventType).join(",") !== expected.join(",")
    ) {
      throw new Error("D-07 backup seed failed active-decision/event-chain verification");
    }
    console.log(
      `seeded D-07 pilot=${pilot.id} decision=${decision.id} events=${events.length} equityGrant=${grant.id} equityExercise=${exercise.id} bounty=${bounty.id} strategicPoolCase=${strategicPoolCase.id}`,
    );
  } finally {
    await pool.end();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
