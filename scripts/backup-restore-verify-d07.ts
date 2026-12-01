import { Pool } from "pg";
import { PgPlatformStore } from "../apps/api/src/platform-store.js";

const tenantId = "00000000-0000-4000-8000-000000000001";

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required");

  const pool = new Pool({ connectionString });
  const store = new PgPlatformStore(pool);
  try {
    // getActiveSettlementGo performs the same persisted event-chain and
    // request-payload verification used by protected payout operations.
    const active = await store.getActiveSettlementGo(tenantId);
    if (!active) {
      throw new Error("restored D-07 decision is not active/verifiable");
    }
    const events = await store.listSettlementGoEvents(tenantId, active.id);
    const expected = [
      "REQUESTED",
      "FINANCE_APPROVED",
      "MANAGEMENT_APPROVED",
      "LEGAL_APPROVED",
    ];
    if (events.map((event) => event.eventType).join(",") !== expected.join(",")) {
      throw new Error("restored D-07 approval event sequence mismatch");
    }
    if (
      active.legalEntityRefs.join(",") !== "ANARI_DRILL_CN" ||
      active.currencies.join(",") !== "CNY" ||
      !active.payoutScopes.includes("EQUITY_EXERCISE")
    ) {
      throw new Error("restored D-07 authorization scope mismatch");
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
         (SELECT count(*)::int FROM bounties
           WHERE tenant_id=$1 AND legal_entity_ref=$2) AS bounties,
         (SELECT count(*)::int FROM strategic_pool_cases
           WHERE tenant_id=$1 AND legal_entity_ref=$2) AS strategic_pool_cases`,
      [tenantId, "ANARI_DRILL_CN"],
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
    console.log(
      `D-07 restored and verified: decision=${active.id}, events=${events.length}, entitySources=${JSON.stringify(sources)}`,
    );
  } finally {
    await pool.end();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
