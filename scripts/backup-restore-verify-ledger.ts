import { Pool } from "pg";
import { hashLedgerEntry } from "@anari/ledger";

function normalizeAmount(value: string): string {
  const negative = value.startsWith("-");
  const unsigned = negative ? value.slice(1) : value;
  const [whole, fraction = ""] = unsigned.split(".");
  const normalized = `${whole}.${(fraction + "000000").slice(0, 6)}`;
  const isZero = /^0+$/.test(normalized.replace(".", ""));
  return negative && !isZero ? `-${normalized}` : normalized;
}

async function main(): Promise<void> {
  const tenantId = "00000000-0000-4000-8000-000000000001";
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required");

  const pool = new Pool({ connectionString });
  try {
    const { rows } = await pool.query(
      "SELECT * FROM amount_ledger WHERE tenant_id=$1 ORDER BY ledger_seq",
      [tenantId],
    );
    let prevHash = "GENESIS";
    for (const row of rows) {
      if (row.prev_hash !== prevHash) {
        throw new Error(`prev_hash mismatch at ${row.id}`);
      }
      const recomputed = hashLedgerEntry({
        id: row.id,
        tenantId: row.tenant_id,
        personId: row.person_id,
        cycleId: row.cycle_id,
        calculationRunId: row.calculation_run_id,
        calculationLineId: row.calculation_line_id ?? undefined,
        entryType: row.entry_type,
        amount: normalizeAmount(String(row.amount)),
        currency: row.currency,
        sourceEntryId: row.source_entry_id ?? undefined,
        idempotencyKey: row.idempotency_key,
        prevHash: row.prev_hash,
        createdAt: new Date(row.created_at).toISOString(),
      });
      if (recomputed !== row.entry_hash) {
        throw new Error(`entry_hash mismatch at ${row.id}`);
      }
      prevHash = row.entry_hash;
    }
    console.log(`amount_ledger chain OK: ${rows.length} entries`);
  } finally {
    await pool.end();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
