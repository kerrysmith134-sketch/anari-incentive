import { Pool } from "pg";
import { hashLedgerEntry } from "@anari/ledger";

const tenantId = "00000000-0000-4000-8000-000000000001";
const personId = "00000000-0000-4000-8000-000000000001";
const cycleId = "00000000-0000-4000-8000-000000000020";
const runId = "00000000-0000-4000-8000-000000000030";
const createdAt = new Date("2026-11-27T06:00:00.000Z").toISOString();

const rows = [
  {
    id: "00000000-0000-4000-8000-000000000050",
    entryType: "INCENTIVE" as const,
    amount: "1200.000000",
    sourceEntryId: null,
    idempotencyKey: "drill-ledger-1",
    status: "PROVISIONAL" as const,
    lockedAt: null,
  },
  {
    id: "00000000-0000-4000-8000-000000000051",
    entryType: "REVERSAL" as const,
    amount: "-1200.000000",
    sourceEntryId: "00000000-0000-4000-8000-000000000050",
    idempotencyKey: "drill-ledger-2",
    status: "PROVISIONAL" as const,
    lockedAt: null,
  },
  {
    id: "00000000-0000-4000-8000-000000000052",
    entryType: "INCENTIVE" as const,
    amount: "100.000000",
    sourceEntryId: null,
    idempotencyKey: "drill-settlement-source",
    status: "LOCKED" as const,
    // DB CHECK: LOCKED entries must carry the actual lock timestamp.
    lockedAt: createdAt,
  },
];

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required");

  const pool = new Pool({ connectionString });
  try {
    let prevHash = "GENESIS";
    for (const row of rows) {
      const entryHash = hashLedgerEntry({
        id: row.id,
        tenantId,
        personId,
        cycleId,
        calculationRunId: runId,
        calculationLineId: undefined,
        entryType: row.entryType,
        amount: row.amount,
        currency: "CNY",
        sourceEntryId: row.sourceEntryId ?? undefined,
        idempotencyKey: row.idempotencyKey,
        prevHash,
        createdAt,
      });
      await pool.query(
        `INSERT INTO amount_ledger
           (id, tenant_id, person_id, cycle_id, calculation_run_id, entry_type,
            amount, currency, status, source_entry_id, idempotency_key,
            entry_hash, prev_hash, created_at, locked_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'CNY',$13,$8,$9,$10,$11,$12,$14)`,
        [
          row.id,
          tenantId,
          personId,
          cycleId,
          runId,
          row.entryType,
          row.amount,
          row.sourceEntryId,
          row.idempotencyKey,
          entryHash,
          prevHash,
          createdAt,
          row.status,
          row.lockedAt,
        ],
      );
      prevHash = entryHash;
    }
    console.log(`seeded ${rows.length} amount_ledger rows`);
  } finally {
    await pool.end();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
