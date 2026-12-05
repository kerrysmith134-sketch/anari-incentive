import { Pool } from "pg";
import { sha256 } from "@anari/policy-dsl";
import { computeSettlementGoEventAttestationHmac } from "../apps/api/src/settlement-go-attestation.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const mode = process.argv[2];
if (mode !== "seed" && mode !== "verify") {
  throw new Error("usage: tsx scripts/settlement-go-pre142-fixture.ts seed|verify");
}

const ids = {
  tenantId: "00000000-0000-4000-8000-000000009101",
  personId: "00000000-0000-4000-8000-000000009102",
  cycleId: "00000000-0000-4000-8000-000000009103",
  pilotRunId: "00000000-0000-4000-8000-000000009104",
  decisionId: "00000000-0000-4000-8000-000000009105",
};
const createdAt = "2026-12-01T00:00:00.000Z";
const effectiveFrom = "2026-12-01T00:00:00.000Z";
const expiresAt = "2030-01-01T00:00:00.000Z";
const report = {
  acceptanceContractVersion: "NPV2-009-D07-v1",
  pass: true,
  fixtureOnly: true,
  note: "Disposable migration-upgrade historical D-07 fixture",
};
const hash = (value: unknown) => sha256(value).replace(/^sha256:/, "");
const reportHash = hash(report);
const sourceSnapshotHash = hash({ fixture: "pre142-history", cycleId: ids.cycleId });
const evidenceManifestHash = hash({ fixture: "pre142-history", evidenceRefs: [] });
const requestPayload = {
  pilotAcceptanceRunId: ids.pilotRunId,
  cycleId: ids.cycleId,
  reportHash,
  sourceSnapshotHash,
  evidenceManifestHash,
  legalEntityRefs: ["ANARI_PRE142_FIXTURE"],
  currencies: ["CNY"],
  payoutScopes: ["INCENTIVE_AWARD"],
  effectiveFrom,
  expiresAt,
  requestedAt: createdAt,
  createdAt,
};

const pool = new Pool({ connectionString: databaseUrl });
try {
  if (mode === "seed") {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO tenants (id, name, slug, default_currency)
         VALUES ($1,'D-07 pre-142 fixture','d07-pre142-fixture','CNY')`,
        [ids.tenantId],
      );
      await client.query(
        `INSERT INTO people (id, tenant_id, employee_code, display_name)
         VALUES ($1,$2,'D07-PRE142','D-07 pre-142 migration fixture')`,
        [ids.personId, ids.tenantId],
      );
      await client.query(
        `INSERT INTO evaluation_cycles
          (id, tenant_id, name, cycle_type, starts_at, ends_at, timezone, status)
         VALUES ($1,$2,'D-07 pre-142 migration fixture','MONTHLY',
                 '2026-12-01T00:00:00Z','2026-12-31T23:59:59Z',
                 'Africa/Kigali','COLLECTING')`,
        [ids.cycleId, ids.tenantId],
      );
      await client.query(
        `INSERT INTO pilot_acceptance_runs
          (id, tenant_id, cycle_id, verdict, report_hash, source_snapshot_hash,
           evidence_manifest_hash, report, input_snapshot, recorded_by, created_at)
         VALUES ($1,$2,$3,'PASS',$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10)`,
        [
          ids.pilotRunId, ids.tenantId, ids.cycleId, reportHash,
          sourceSnapshotHash, evidenceManifestHash, JSON.stringify(report),
          JSON.stringify({ fixtureOnly: true }), ids.personId, createdAt,
        ],
      );
      await client.query(
        `INSERT INTO settlement_go_decisions
          (id, tenant_id, pilot_acceptance_run_id, cycle_id, report_hash,
           source_snapshot_hash, evidence_manifest_hash, legal_entity_refs,
           currencies, payout_scopes, effective_from, expires_at, status,
           requested_by, requested_at, created_at, updated_at, version)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,
                 'REQUESTED',$13,$14,$14,$14,1)`,
        [
          ids.decisionId, ids.tenantId, ids.pilotRunId, ids.cycleId,
          reportHash, sourceSnapshotHash, evidenceManifestHash,
          ["ANARI_PRE142_FIXTURE"], ["CNY"], ["INCENTIVE_AWARD"],
          effectiveFrom, expiresAt, ids.personId, createdAt,
        ],
      );
      const eventCore = {
        tenantId: ids.tenantId,
        decisionId: ids.decisionId,
        sequence: 1,
        eventType: "REQUESTED",
        actorPersonId: ids.personId,
        actorRole: "TENANT_ADMIN",
        payload: requestPayload,
        previousHash: undefined,
        createdAt,
      };
      const eventHash = hash(eventCore);
      await client.query(
        `INSERT INTO settlement_go_events
          (tenant_id, decision_id, sequence, event_type, actor_person_id,
           actor_role, payload, previous_hash, event_hash, created_at)
         VALUES ($1,$2,1,'REQUESTED',$3,'TENANT_ADMIN',$4::jsonb,NULL,$5,$6)`,
        [
          ids.tenantId, ids.decisionId, ids.personId,
          JSON.stringify(requestPayload), eventHash, createdAt,
        ],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    console.log("legacy D-07 REQUESTED event seeded before migration 142");
  } else {
    const { rows } = await pool.query(
      `SELECT tenant_id, decision_id, sequence, event_type, actor_person_id,
              actor_role, previous_hash, event_hash, event_attestation_method, event_attestation_hmac, created_at
         FROM settlement_go_events
        WHERE tenant_id=$1 AND decision_id=$2 AND sequence=1`,
      [ids.tenantId, ids.decisionId],
    );
    const event = rows[0];
    if (!event) throw new Error("migration 142 dropped the historical D-07 event");
    const actual = String(event.event_attestation_hmac ?? "").trim();
    if (String(event.event_attestation_method) !== "MIGRATION_BACKFILL_V1" ||
        !/^[a-f0-9]{64}$/.test(actual)) {
      throw new Error("migration 142 did not mark a valid MIGRATION_BACKFILL_V1 attestation");
    }
    const expected = computeSettlementGoEventAttestationHmac(
      process.env.EQUITY_ARTIFACT_ATTESTATION_KEY ?? "",
      {
        tenantId: event.tenant_id,
        decisionId: event.decision_id,
        sequence: Number(event.sequence),
        eventType: event.event_type,
        actorPersonId: event.actor_person_id,
        actorRole: event.actor_role,
        previousHash: event.previous_hash ? String(event.previous_hash).trim() : undefined,
        eventHash: String(event.event_hash).trim(),
        createdAt: event.created_at instanceof Date
          ? event.created_at.toISOString()
          : new Date(event.created_at).toISOString(),
      },
      "MIGRATION_BACKFILL_V1",
    );
    if (actual !== expected) throw new Error("migration 142 backfilled an HMAC that does not match the API canonical payload");
    console.log("migration 142 historical D-07 HMAC backfill verified against API canonical HMAC");
  }
} finally {
  await pool.end();
}
