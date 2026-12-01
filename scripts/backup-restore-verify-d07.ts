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
    console.log(
      `D-07 restored and verified: decision=${active.id}, events=${events.length}`,
    );
  } finally {
    await pool.end();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
