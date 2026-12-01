import { Pool } from "pg";
import { sha256 } from "@anari/policy-dsl";
import { hashLedgerEntry } from "@anari/ledger";
import { PgPlatformStore } from "../apps/api/src/platform-store.js";

const TENANT_ID = "00000000-0000-4000-8000-000000000001";
const CYCLE_ID = "00000000-0000-4000-8000-000000000020";
const REQUESTER_ID = "00000000-0000-4000-8000-000000000001";
const FINANCE_ID = "00000000-0000-4000-8000-000000000003";
const SOURCE_EMPLOYEE_CODE = "BACKUP-RESTORE-133-SOURCE";
const SOURCE_LEDGER_ID = "00000000-0000-4000-8000-000000000052";
const SETTLEMENT_BATCH_ID = "00000000-0000-4000-8000-000000000098";
const SETTLEMENT_LINE_ID = "00000000-0000-4000-8000-000000000097";
const SOURCE_BATCH_NO = "BACKUP-RESTORE-133-SETTLEMENT";

const report = {
  acceptanceContractVersion: "NPV2-009-D07-v1",
  pass: true,
  financial: {
    verdict: "PASS",
    deltaMicros: "0",
    byOrder: [
      {
        orderId: "BACKUP-RESTORE-133-ORDER",
        verdict: "PASS",
        deltaMicros: "0",
      },
    ],
  },
  evidenceCoverage: { verdict: "PASS" },
  supplement: { verdict: "PASS" },
  review: {
    verdict: "PASS",
    pendingDrafts: 0,
    unmeasurableReviews: 0,
  },
  dispute: { verdict: "PASS" },
};

function sha256Hex(value: unknown): string {
  return sha256(value).replace(/^sha256:/, "");
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function seed(pool: Pool, platform: PgPlatformStore): Promise<void> {
  const person = await platform.createPerson({
    tenantId: TENANT_ID,
    employeeCode: SOURCE_EMPLOYEE_CODE,
    displayName: "Backup Restore Provenance Source",
  });

  const contract = await platform.createEmploymentContract({
    tenantId: TENANT_ID,
    personId: person.id,
    contractCode: SOURCE_BATCH_NO,
    employmentType: "FULL_TIME",
    startDate: "2000-01-01",
    workLocation: "Shanghai",
    legalEntity: "CN01",
    currency: "CNY",
    fixedMonthlySalary: "10000",
    minimumMonthlyWage: "2360",
    taxRate: "0",
    socialInsuranceRate: "0",
    deductionCapRate: "0.5",
    variableShareCapRate: "0.5",
    deductionOrder: ["RECOVERY", "REVERSAL", "ADJUSTMENT", "OTHER"],
    deductionTypeCaps: {},
    smoothingThresholdRate: "0.5",
    consentSignatureRef: "BACKUP-RESTORE-133-CONSENT",
  });

  // Append a LOCKED ledger source after the legacy fixture rows. Migration 132
  // requires the settlement line to point to a LOCKED, same-person/cycle/
  // currency/amount ledger record and one unambiguous ACTIVE contract.
  const { rows: priorRows } = await pool.query(
    `SELECT entry_hash FROM amount_ledger
      WHERE tenant_id=$1 ORDER BY ledger_seq DESC LIMIT 1`,
    [TENANT_ID],
  );
  const previousHash = String(priorRows[0]?.entry_hash ?? "GENESIS");
  const createdAt = "2026-11-27T06:01:00.000Z";
  const amount = "300.000000";
  const entryHash = hashLedgerEntry({
    id: SOURCE_LEDGER_ID,
    tenantId: TENANT_ID,
    personId: person.id,
    cycleId: CYCLE_ID,
    calculationRunId: "00000000-0000-4000-8000-000000000030",
    calculationLineId: undefined,
    entryType: "INCENTIVE",
    amount,
    currency: "CNY",
    sourceEntryId: undefined,
    idempotencyKey: "backup-restore-133-settlement-source",
    prevHash: previousHash,
    createdAt,
  });
  await pool.query(
    `INSERT INTO amount_ledger
       (id, tenant_id, person_id, cycle_id, calculation_run_id,
        entry_type, amount, currency, status, source_entry_id,
        idempotency_key, entry_hash, prev_hash, created_at, locked_at)
     VALUES ($1,$2,$3,$4,$5,'INCENTIVE',$6,'CNY','LOCKED',NULL,$7,$8,$9,$10,$11)`,
    [
      SOURCE_LEDGER_ID,
      TENANT_ID,
      person.id,
      CYCLE_ID,
      "00000000-0000-4000-8000-000000000030",
      amount,
      "backup-restore-133-settlement-source",
      entryHash,
      previousHash,
      createdAt,
      createdAt,
    ],
  );

  // Build a real persisted settlement source chain: DRAFT batch -> provenance-
  // checked line -> LOCKED batch. The row trigger validates the exact ledger,
  // person, cycle, currency, unique contract, and legal-entity binding.
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [TENANT_ID]);
    await client.query(
      `INSERT INTO settlement_batches
         (id, tenant_id, cycle_id, batch_no, status, currency,
          total_amount, line_count)
       VALUES ($1,$2,$3,$4,'DRAFT','CNY',$5,1)`,
      [SETTLEMENT_BATCH_ID, TENANT_ID, CYCLE_ID, SOURCE_BATCH_NO, amount],
    );
    await client.query(
      `INSERT INTO settlement_lines
         (id, tenant_id, batch_id, ledger_id, person_id, amount, currency,
          status, active, contract_id, legal_entity_ref)
       VALUES ($1,$2,$3,$4,$5,$6,'CNY','PENDING',true,$7,'CN01')`,
      [
        SETTLEMENT_LINE_ID,
        TENANT_ID,
        SETTLEMENT_BATCH_ID,
        SOURCE_LEDGER_ID,
        person.id,
        amount,
        contract.id,
      ],
    );
    await client.query(
      `UPDATE settlement_batches
          SET status='LOCKED', approved_by=$3, approved_at=now(),
              locked_at=now(), total_amount=$4, line_count=1, updated_at=now()
        WHERE tenant_id=$1 AND id=$2`,
      [TENANT_ID, SETTLEMENT_BATCH_ID, FINANCE_ID, amount],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  // Persist a non-active D-07 request plus the append-only REQUESTED event.
  // The drill intentionally never approves or activates a settlement GO.
  const inputSnapshot = {
    cycleId: CYCLE_ID,
    sourceRecords: [
      { id: "BACKUP-RESTORE-133-ORDER", orderId: "BACKUP-RESTORE-133-ORDER" },
    ],
  };
  const pilot = await platform.recordPilotAcceptanceRun({
    tenantId: TENANT_ID,
    cycleId: CYCLE_ID,
    verdict: "PASS",
    reportHash: sha256Hex(report),
    sourceSnapshotHash: sha256Hex(inputSnapshot),
    evidenceManifestHash: sha256Hex({
      source: "BACKUP-RESTORE-133",
      evidence: ["finance", "review", "dispute"],
    }),
    report,
    inputSnapshot,
    recordedBy: REQUESTER_ID,
  });
  const now = Date.now();
  const decision = await platform.createSettlementGoRequest({
    tenantId: TENANT_ID,
    pilotAcceptanceRunId: pilot.id,
    legalEntityRefs: ["CN01"],
    currencies: ["CNY"],
    payoutScopes: ["SETTLEMENT_BATCH"],
    effectiveFrom: new Date(now - 60_000).toISOString(),
    expiresAt: new Date(now + 60 * 60_000).toISOString(),
    requestedBy: REQUESTER_ID,
  });
  assert(decision.status === "REQUESTED", "D-07 drill decision must remain REQUESTED");
  assert(
    (await platform.getActiveSettlementGo(TENANT_ID)) === null,
    "backup drill must never activate a settlement GO",
  );

  // Persist representative source obligations for the other D-07 payout
  // domains as well. All are un-disbursed DRAFT/OPEN records with CN01 binding.
  const grant = await platform.createEquityGrant({
    tenantId: TENANT_ID,
    personId: person.id,
    legalEntityRef: "CN01",
    grantCode: "BACKUP-RESTORE-133-EQUITY",
    grantType: "OPTION",
    totalUnits: "100",
    strikePrice: "1.00",
    currency: "CNY",
    grantDate: "2025-01-01T00:00:00.000Z",
    vestingStart: "2025-01-01T00:00:00.000Z",
    cliffMonths: 0,
    vestingMonths: 24,
  });
  const exercise = await platform.createEquityExercise({
    tenantId: TENANT_ID,
    grantId: grant.id,
    units: "10",
    requestedBy: person.id,
  });
  await platform.approveEquityExercise({
    tenantId: TENANT_ID,
    exerciseId: exercise.id,
    approvedBy: FINANCE_ID,
  });

  await platform.createBounty({
    tenantId: TENANT_ID,
    title: "Backup restore D-07 bounty",
    description: "Synthetic un-disbursed source obligation for restore verification",
    rewardAmount: "50",
    currency: "CNY",
    legalEntityRef: "CN01",
    createdBy: person.id,
  });
  await platform.createStrategicPoolCase({
    tenantId: TENANT_ID,
    cycleId: CYCLE_ID,
    poolAmount: "100",
    capAmount: "100",
    currency: "CNY",
    legalEntityRef: "CN01",
    rationale: "Synthetic un-disbursed strategic pool restore fixture",
    requestedBy: person.id,
  });

  console.log(
    JSON.stringify({
      seeded: true,
      personId: person.id,
      contractId: contract.id,
      ledgerId: SOURCE_LEDGER_ID,
      settlementBatchId: SETTLEMENT_BATCH_ID,
      settlementLineId: SETTLEMENT_LINE_ID,
      pilotAcceptanceRunId: pilot.id,
      settlementGoDecisionId: decision.id,
      equityGrantId: grant.id,
      equityExerciseId: exercise.id,
      payoutState: "NO_GO_REQUESTED_ONLY",
    }),
  );
}

async function verify(pool: Pool, platform: PgPlatformStore): Promise<void> {
  const { rows: decisions } = await pool.query(
    `SELECT id, status, payout_scopes
       FROM settlement_go_decisions
      WHERE tenant_id=$1 AND status='REQUESTED'
        AND payout_scopes @> ARRAY['SETTLEMENT_BATCH']::text[]`,
    [TENANT_ID],
  );
  assert(decisions.length === 1, "expected exactly one unapproved SETTLEMENT_BATCH GO request");
  assert(
    (await platform.getActiveSettlementGo(TENANT_ID)) === null,
    "restored database unexpectedly exposes an active settlement GO",
  );

  const events = await platform.listSettlementGoEvents(TENANT_ID, decisions[0].id);
  assert(events.length === 1, "expected one persisted REQUESTED audit event");
  let previousHash: string | undefined;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!;
    assert(event.sequence === index + 1, `D-07 event sequence mismatch at ${event.id}`);
    assert(event.previousHash === previousHash, `D-07 previous hash mismatch at ${event.id}`);
    const core = {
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
    assert(
      sha256Hex(core) === event.eventHash,
      `D-07 event hash mismatch at ${event.id}`,
    );
    previousHash = event.eventHash;
  }
  assert(events[0]?.eventType === "REQUESTED", "first D-07 event must be REQUESTED");

  const { rows: sourceRows } = await pool.query(
    `SELECT sb.status AS batch_status, sl.contract_id, sl.legal_entity_ref,
            ec.legal_entity, al.status AS ledger_status,
            sl.amount, al.amount AS ledger_amount
       FROM settlement_batches sb
       JOIN settlement_lines sl
         ON sl.tenant_id=sb.tenant_id AND sl.batch_id=sb.id
       JOIN employment_contracts ec
         ON ec.tenant_id=sl.tenant_id AND ec.id=sl.contract_id
        AND ec.person_id=sl.person_id
       JOIN amount_ledger al
         ON al.tenant_id=sl.tenant_id AND al.id=sl.ledger_id
      WHERE sb.tenant_id=$1 AND sb.batch_no=$2`,
    [TENANT_ID, SOURCE_BATCH_NO],
  );
  assert(sourceRows.length === 1, "expected exactly one contract-bound settlement line");
  const source = sourceRows[0]!;
  assert(source.batch_status === "LOCKED", "settlement drill batch must be LOCKED");
  assert(source.ledger_status === "LOCKED", "settlement source ledger must be LOCKED");
  assert(source.contract_id, "settlement line contract_id is missing");
  assert(source.legal_entity_ref === "CN01", "settlement line legal_entity_ref mismatch");
  assert(source.legal_entity === "CN01", "employment contract legal_entity mismatch");
  assert(Number(source.amount) === Number(source.ledger_amount), "settlement amount differs from locked ledger");

  const expectedTables = [
    "employment_contracts",
    "settlement_batches",
    "settlement_lines",
    "pilot_acceptance_runs",
    "settlement_go_decisions",
    "settlement_go_events",
    "equity_grants",
    "equity_exercises",
    "bounties",
    "strategic_pool_cases",
  ];
  for (const table of expectedTables) {
    const { rows } = await pool.query(
      `SELECT count(*)::int AS count FROM ${table} WHERE tenant_id=$1`,
      [TENANT_ID],
    );
    assert(Number(rows[0]?.count ?? 0) > 0, `restore fixture missing from ${table}`);
  }

  console.log(
    `D-07/provenance restore verified: events=${events.length}, decision=${decisions[0].status}, settlement=LOCKED+contract/CN01+ledger/LOCKED, activeGO=none`,
  );
}

async function main(): Promise<void> {
  const mode = process.argv[2] ?? "seed";
  const connectionString = process.env.DATABASE_URL;
  assert(connectionString, "DATABASE_URL is required");
  const pool = new Pool({ connectionString });
  const platform = new PgPlatformStore(pool);
  try {
    if (mode === "seed") {
      await seed(pool, platform);
    } else if (mode === "verify") {
      await verify(pool, platform);
    } else {
      throw new Error(`unsupported mode: ${mode}; expected seed or verify`);
    }
  } finally {
    await pool.end();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
