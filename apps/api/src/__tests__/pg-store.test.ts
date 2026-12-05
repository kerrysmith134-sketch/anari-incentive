import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool, type PoolClient } from "pg";
import { sha256 } from "@anari/policy-dsl";
import {
  AgentRuntime,
  AgentScheduler,
  createDefaultSkills,
  createDefaultTools,
} from "@anari/agent-runtime";
import {
  PgAgentTaskRepository,
  PgOutboxSource,
} from "@anari/agent-persistence";
import { createAgentContext } from "../agent-context.js";
import type { AgentSkill, AgentTool } from "@anari/agent-runtime";
import { createPlatformPool, createSettlementExecutionPool } from "../platform-pool.js";
import { PgPlatformStore } from "../platform-store.js";
import { PgPlatformStoreBase } from "../adapters/postgres/base.postgres.js";
import { PgStoreBase } from "../pg-store/base.js";
import { calculatePayroll } from "../payroll.js";
import { PgStore, DEMO_TENANT_ID } from "../pg-store.js";
import { REFERENCE_POLICY_ID } from "../policy-registry.js";
import { ConflictError } from "../store.js";
import { computeEquityArtifactAttestationHmac, computeEquityPaymentSourceAttestationHmac } from "../equity-artifact-verifier.js";
import { CHARGING_POLICY_ID, EQUIPMENT_POLICY_ID } from "./pack-ids.js";

const OWNER = "00000000-0000-4000-8000-000000000001";
const MEMBER = "00000000-0000-4000-8000-000000000002";
const ADJUDICATOR = "00000000-0000-4000-8000-000000000003";
const CYCLE = "00000000-0000-4000-8000-000000000020";
const TEST_EQUITY_ARTIFACT_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
process.env.EQUITY_ARTIFACT_ATTESTATION_KEY = TEST_EQUITY_ARTIFACT_KEY;

const TEST_APPLICABILITY = {
  legalEntity: "N-Perform Test Entity",
  jurisdictions: ["CN"],
  workLocations: ["Shanghai"],
  employeeCategories: ["FULL_TIME"],
  workTimeTypes: ["FULL_TIME"],
};

const databaseUrl = process.env.DATABASE_URL;
const describePg = databaseUrl ? describe : describe.skip;

class PgPlatformTransactionProbe extends PgPlatformStoreBase {
  runTenant<T>(
    tenantId: string,
    operation: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    return this.transactionFor(tenantId, operation);
  }
}

class PgStoreTransactionProbe extends PgStoreBase {
  run<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.tx(operation);
  }

  createPerson(personId: string, employeeCode: string): Promise<void> {
    return this.tx(async (client) => {
      await client.query(
        `INSERT INTO people (id, tenant_id, employee_code, display_name)
         VALUES ($1,$2,$3,'Transaction context probe')`,
        [personId, this.tenantId, employeeCode],
      );
    });
  }
}

describePg("PgStore vertical slice", () => {
  const pool = new Pool({ connectionString: databaseUrl });
  const platformPool = createPlatformPool(databaseUrl);
  const settlementExecutionPool = createSettlementExecutionPool(databaseUrl);
  const store = new PgStore(pool);
  /** anari_app 角色（NOBYPASSRLS）：用于 RLS/触发器/权限的负向验证。 */
  const appPool = new Pool({
    connectionString: databaseUrl?.replace("anari:anari", "anari_app:anari_app"),
  });

  /** 在事务级 app.tenant_id 上下文中以 app 角色执行。 */
  async function withTenantContext<T>(
    tenantId: string,
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await appPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        tenantId,
      ]);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  afterAll(async () => {
    await pool.end();
    await platformPool.end();
    await settlementExecutionPool.end();
    await appPool.end();
  });

  it("shares the settlement execution client with PgStore tenant transactions", async () => {
    const authorizationStore = new PgPlatformTransactionProbe(
      settlementExecutionPool,
      settlementExecutionPool,
    );
    const incentiveStore = new PgStoreTransactionProbe(
      pool,
      DEMO_TENANT_ID,
    );
    const temporaryTable = `tenant_tx_probe_${randomUUID().replace(/-/g, "")}`;

    await authorizationStore.runTenant(DEMO_TENANT_ID, async (authorizationClient) => {
      const { rows: pidRows } = await authorizationClient.query(
        "SELECT pg_backend_pid() AS pid",
      );
      const authorizationPid = Number(pidRows[0]?.pid);
      await authorizationClient.query(
        `CREATE TEMP TABLE ${temporaryTable} (value text NOT NULL) ON COMMIT DROP`,
      );

      await incentiveStore.run(async (businessClient) => {
        expect(businessClient).toBe(authorizationClient);
        const { rows } = await businessClient.query(
          "SELECT pg_backend_pid() AS pid",
        );
        expect(Number(rows[0]?.pid)).toBe(authorizationPid);
        await businessClient.query(
          `INSERT INTO ${temporaryTable} (value) VALUES ('same-transaction')`,
        );
      });

      const { rows } = await authorizationClient.query(
        `SELECT value FROM ${temporaryTable}`,
      );
      expect(rows).toEqual([{ value: "same-transaction" }]);
    });
  });

  it("does not commit an incentive write after the GO lock connection is terminated", async () => {
    const authorizationStore = new PgPlatformTransactionProbe(
      settlementExecutionPool,
      settlementExecutionPool,
    );
    const incentiveStore = new PgStoreTransactionProbe(
      pool,
      DEMO_TENANT_ID,
    );
    const personId = randomUUID();
    const employeeCode = `TX-${randomUUID().slice(0, 12)}`;

    await expect(
      authorizationStore.runTenant(DEMO_TENANT_ID, async (authorizationClient) => {
        const { rows } = await authorizationClient.query(
          "SELECT pg_backend_pid() AS pid",
        );
        const authorizationPid = Number(rows[0]?.pid);
        const terminated = await pool.query(
          "SELECT pg_terminate_backend($1) AS terminated",
          [authorizationPid],
        );
        expect(terminated.rows[0]?.terminated).toBe(true);

        // If PgStore opens its own connection here, this insert would commit
        // after PostgreSQL has released the terminated authorization backend's row locks.
        await incentiveStore.createPerson(personId, employeeCode);
      }),
    ).rejects.toThrow();

    const persisted = await pool.query(
      "SELECT id FROM people WHERE tenant_id=$1 AND id=$2",
      [DEMO_TENANT_ID, personId],
    );
    expect(persisted.rowCount).toBe(0);
  });

  async function ensureSettlementContractSources(): Promise<void> {
    const platform = new PgPlatformStore(platformPool);
    const cycle = await withTenantContext(DEMO_TENANT_ID, async (client) => {
      const result = await client.query<{ starts_at: string | Date; ends_at: string | Date }>(
        `SELECT starts_at, ends_at
           FROM evaluation_cycles
          WHERE tenant_id=$1 AND id=$2`,
        [DEMO_TENANT_ID, CYCLE],
      );
      return result.rows[0];
    });
    if (!cycle) throw new Error("PG settlement test cycle is missing from the tenant-visible context");
    const utcDay = (value: string | Date) => new Date(value).toISOString().slice(0, 10);
    const cycleStartDay = utcDay(cycle.starts_at);
    const cycleEndDay = utcDay(cycle.ends_at);
    const existing = await platform.listEmploymentContracts(DEMO_TENANT_ID);
    for (const personId of [OWNER, MEMBER]) {
      const matches = existing.filter((contract) => {
        const startDay = utcDay(contract.startDate);
        const endDay = contract.endDate ? utcDay(contract.endDate) : "9999-12-31";
        return contract.tenantId === DEMO_TENANT_ID &&
          contract.personId === personId &&
          contract.status === "ACTIVE" &&
          contract.currency.toUpperCase() === "CNY" &&
          startDay <= cycleStartDay &&
          endDay >= cycleEndDay;
      });
      if (matches.length > 1) {
        throw new Error(`PG test fixture has ambiguous employment contracts for ${personId}`);
      }
      if (matches.length === 1) continue;
      await platform.createEmploymentContract({
        tenantId: DEMO_TENANT_ID,
        personId,
        contractCode: `PG-SETTLEMENT-${personId.slice(-4)}-${randomUUID().slice(0, 8)}`,
        employmentType: "FULL_TIME",
        startDate: "2000-01-01",
        workLocation: "Shanghai",
        legalEntity: "N-Perform Test Entity",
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
        consentSignatureRef: `PG-SETTLEMENT-CONSENT-${randomUUID()}`,
      });
    }
  }

  async function acceptedWorkPackage() {
    const wp = await store.createWorkPackage({
      title: "Postgres cross-team order",
      objective: "Deliver a validated customer order",
      ownerPersonId: OWNER,
      members: [
        {
          personId: OWNER,
          responsibilityCode: "OWNER",
          expectedOutput: "Order delivery",
        },
        {
          personId: MEMBER,
          responsibilityCode: "CONTRIBUTOR",
          expectedOutput: "Technical validation",
        },
      ],
      acceptanceCriteria: ["Customer accepts the delivery"],
    });
    await store.commitWorkPackage(wp.id, 1);
    await store.startWorkPackage(wp.id);
    await store.submitWorkPackage(wp.id);
    await store.acceptWorkPackage(wp.id, MEMBER);
    return wp.id;
  }

  async function confirmedClaim(workPackageId: string, personId: string) {
    const claim = await store.createClaim({
      workPackageId,
      claimantPersonId: personId,
      claimType: "DELIVERABLE_CONTRIBUTION",
      claimedContribution: {
        dimensions: ["QUALITY"],
        summary: "Delivered the agreed scope",
      },
      evidenceRefs: ["pg-evidence-1"],
      rationale: "Delivered the agreed scope",
    });
    await store.submitClaim(claim.id);
    const decision = await store.createAttributionDecision({
      claimId: claim.id,
      adjudicatorPersonId: ADJUDICATOR,
      status: "CONFIRMED",
      acceptedFacts: ["Delivered"],
      rejectedFacts: [],
      contributionDimensions: { QUALITY: 1 },
      rationale: "Evidence supports the claim",
    });
    return { claim, decision };
  }

  async function completeGate(policyVersionId = REFERENCE_POLICY_ID) {
    return store.recordLegalGate({
      policyVersionId,
      democraticProcedureRef: "pg-dp-1",
      employeeNoticeRef: "pg-notice-1",
      dataProtectionAssessmentRef: "pg-dpia-1",
      minimumWageChecked: true,
      policyApproved: true,
      recordedBy: ADJUDICATOR,
    });
  }

  it("appends a locked ledger reversal and keeps the chain valid", async () => {
    const workPackageId = await acceptedWorkPackage();
    await confirmedClaim(workPackageId, OWNER);
    await confirmedClaim(workPackageId, MEMBER);
    await completeGate();
    const run = await store.createCalculationRun({
      cycleId: CYCLE,
      policyVersionId: REFERENCE_POLICY_ID,
      mode: "FORMAL",
      order: { id: "pg-reversal-order", grossProfit: "100000", currency: "CNY" },
      participants: [
        {
          personId: OWNER,
          workPackageId,
          attributionWeight: "0.6",
          role: "OWNER",
        },
        {
          personId: MEMBER,
          workPackageId,
          attributionWeight: "0.4",
          role: "CONTRIBUTOR",
        },
      ],
    });
    await store.recordConfirmation({
      personId: OWNER,
      targetType: "CALCULATION",
      targetId: run.id,
      decision: "CONFIRMED",
    });
    await store.recordConfirmation({
      personId: MEMBER,
      targetType: "CALCULATION",
      targetId: run.id,
      decision: "CONFIRMED",
    });
    await store.approveRun(run.id);
    await store.lockRun(run.id, "LOCK_CALCULATION");

    const ownerEntry = (await store.listLedger()).find(
      (entry) =>
        entry.calculationRunId === run.id &&
        entry.personId === OWNER &&
        entry.entryType === "INCENTIVE",
    );
    expect(ownerEntry).toBeDefined();
    const reversal = await store.reverseLedgerEntry(ownerEntry!.id, {
      idempotencyKey: `pg-reversal-${run.id}`,
      reason: "Order corrected",
      approvedBy: ADJUDICATOR,
    });
    expect(reversal.entryType).toBe("REVERSAL");
    expect(reversal.status).toBe("LOCKED");
    expect(Number(reversal.amount)).toBe(-3000);
    const replay = await store.reverseLedgerEntry(ownerEntry!.id, {
      idempotencyKey: `pg-reversal-${run.id}`,
      reason: "Order corrected",
      approvedBy: ADJUDICATOR,
    });
    expect(replay.id).toBe(reversal.id);
    expect(await store.verifyLedger()).toBe(true);
    expect(
      (await store.listAuditEvents(100)).some(
        (event) => event.action === "LEDGER_REVERSAL",
      ),
    ).toBe(true);

    await ensureSettlementContractSources();
    const settlement = await store.createSettlementBatch({ cycleId: CYCLE });
    expect(settlement.totalAmount).toBe("2000");
    expect(settlement.lineCount).toBe(3);

    // A waived clawback leaves a -X / +X pair behind. The ledger is immutable,
    // so the pair is excluded rather than deleted; otherwise the next sweep
    // picks the negative leg back up and re-charges the person.
    const governance = new PgPlatformStore(platformPool);
    const exclusion = {
      tenantId: DEMO_TENANT_ID,
      ledgerIds: [reversal.id],
      reason: "clawback waived",
      actorPersonId: ADJUDICATOR,
    };
    expect(await governance.excludeLedgerFromSettlement(exclusion)).toBe(1);
    expect(await governance.excludeLedgerFromSettlement(exclusion)).toBe(0);
    await expect(
      store.createSettlementBatch({ cycleId: CYCLE, kind: "RECOVERY" }),
    ).rejects.toMatchObject({
      message: expect.stringContaining("NO_SETTLEMENT_ELIGIBLE_LEDGER"),
    });
  });

  it("accepts work packages atomically in a PostgreSQL batch", async () => {
    async function submitted(title: string) {
      const wp = await store.createWorkPackage({
        title,
        objective: "Batch acceptance",
        ownerPersonId: OWNER,
        members: [
          {
            personId: OWNER,
            responsibilityCode: "OWNER",
            expectedOutput: "Delivery",
          },
          {
            personId: MEMBER,
            responsibilityCode: "CONTRIBUTOR",
            expectedOutput: "Support",
          },
        ],
        acceptanceCriteria: ["Accepted"],
      });
      await store.commitWorkPackage(wp.id, 1);
      await store.startWorkPackage(wp.id);
      await store.submitWorkPackage(wp.id);
      return wp.id;
    }
    const first = await submitted("PG batch accept 1");
    const second = await submitted("PG batch accept 2");
    const accepted = await store.acceptWorkPackagesBatch([
      { id: first, reviewerPersonId: MEMBER },
      { id: second, reviewerPersonId: MEMBER },
    ]);
    expect(accepted).toHaveLength(2);
    expect(accepted.every((wp) => wp.status === "ACCEPTED")).toBe(true);

    const third = await submitted("PG batch accept 3");
    const draft = await store.createWorkPackage({
      title: "PG draft",
      objective: "Not submitted",
      ownerPersonId: OWNER,
      members: [
        {
          personId: OWNER,
          responsibilityCode: "OWNER",
          expectedOutput: "Draft",
        },
      ],
      acceptanceCriteria: ["Draft"],
    });
    await expect(
      store.acceptWorkPackagesBatch([
        { id: third, reviewerPersonId: MEMBER },
        { id: draft.id, reviewerPersonId: MEMBER },
      ]),
    ).rejects.toMatchObject({ code: "INVALID_STATE_TRANSITION" });
    expect((await store.getWorkPackage(third)).status).toBe("SUBMITTED");
  });

  it("stores and lists work-package commitment snapshots", async () => {
    const workPackageId = await acceptedWorkPackage();
    const versions = await store.listWorkPackageVersions(workPackageId);
    expect(versions).toHaveLength(1);
    expect(versions[0]!.workPackageId).toBe(workPackageId);
    expect(versions[0]!.contentHash).toContain("sha256:");
  });

  it("runs a formal calculation through Postgres with ledger locking", async () => {
    const workPackageId = await acceptedWorkPackage();
    await confirmedClaim(workPackageId, OWNER);
    await confirmedClaim(workPackageId, MEMBER);
    await completeGate();

    const run = await store.createCalculationRun({
      cycleId: CYCLE,
      policyVersionId: REFERENCE_POLICY_ID,
      mode: "FORMAL",
      order: { id: "pg-order-1", grossProfit: "100000", currency: "CNY" },
      participants: [
        {
          personId: OWNER,
          workPackageId,
          attributionWeight: "0.6",
          role: "OWNER",
        },
        {
          personId: MEMBER,
          workPackageId,
          attributionWeight: "0.4",
          role: "CONTRIBUTOR",
        },
      ],
    });
    expect(run.status).toBe("CALCULATED");
    expect(run.lines).toHaveLength(2);

    await store.recordConfirmation({
      personId: OWNER,
      targetType: "CALCULATION",
      targetId: run.id,
      decision: "CONFIRMED",
    });
    await store.recordConfirmation({
      personId: MEMBER,
      targetType: "CALCULATION",
      targetId: run.id,
      decision: "CONFIRMED",
    });

    await store.approveRun(run.id);
    const locked = await store.lockRun(run.id, "LOCK_CALCULATION");
    expect(locked.status).toBe("LOCKED");

    const ledger = (await store.listLedger()).filter(
      (entry) => entry.calculationRunId === run.id,
    );
    expect(ledger).toHaveLength(2);
    expect(ledger.every((entry) => entry.status === "LOCKED")).toBe(true);
    expect(await store.verifyLedger()).toBe(true);

    await ensureSettlementContractSources();
    const batch = await store.createSettlementBatch({ cycleId: CYCLE });
    expect(batch.status).toBe("DRAFT");
    expect(batch.lineCount).toBe(2);
    expect(batch.totalAmount).toBe("5000");
    const batchLines = batch.lines ?? [];
    expect(batchLines).toHaveLength(2);
    expect(batchLines.every((line) =>
      Boolean(line.contractId) && line.legalEntityRef === "N-Perform Test Entity",
    )).toBe(true);

    expect(
      (
        await store.commandSettlementBatch(batch.id, {
          command: "RECONCILE",
        })
      ).batch.status,
    ).toBe("RECONCILING");
    expect(
      (
        await store.commandSettlementBatch(batch.id, {
          command: "SUBMIT",
        })
      ).batch.status,
    ).toBe("PENDING_APPROVAL");
    expect(
      (
        await store.commandSettlementBatch(batch.id, {
          command: "APPROVE",
          actorPersonId: ADJUDICATOR,
        })
      ).batch.status,
    ).toBe("APPROVED");
    expect(
      (
        await store.commandSettlementBatch(batch.id, {
          command: "LOCK",
        })
      ).batch.status,
    ).toBe("LOCKED");
    const immutableSourceLine = batchLines[0]!;
    await expect(
      withTenantContext(DEMO_TENANT_ID, async (client) => {
        await client.query(
          `UPDATE settlement_lines
              SET legal_entity_ref='TAMPERED_ENTITY'
            WHERE tenant_id=$1 AND id=$2`,
          [DEMO_TENANT_ID, immutableSourceLine.id],
        );
      }),
    ).rejects.toThrow("SETTLEMENT_LINE_SOURCE_IMMUTABLE");
    await expect(
      withTenantContext(DEMO_TENANT_ID, async (client) => {
        await client.query(
          `DELETE FROM settlement_lines
            WHERE tenant_id=$1 AND id=$2`,
          [DEMO_TENANT_ID, immutableSourceLine.id],
        );
      }),
    ).rejects.toThrow("SETTLEMENT_LINE_SOURCE_IMMUTABLE");
    const exported = await store.commandSettlementBatch(batch.id, {
      command: "EXPORT",
    });
    expect(exported.batch.status).toBe("EXPORTED");
    expect(exported.csv?.trim().split("\n")).toHaveLength(3);
    expect(exported.csv).toContain("E001");
    expect(exported.csv).toContain("Sales Lead");

    const platform = new PgPlatformStore(platformPool);
    const exportEvidence = await platform.createSettlementExport({
      tenantId: DEMO_TENANT_ID,
      batchId: batch.id,
      exportRef: `pg-export-${Date.now()}`,
      exportHash: "sha256:pg-settlement-export",
      exportedBy: ADJUDICATOR,
    });
    expect(exportEvidence.exportHash).toBe("sha256:pg-settlement-export");
    const exportAck = await platform.acknowledgeSettlementExport({
      tenantId: DEMO_TENANT_ID,
      exportId: exportEvidence.id,
      externalReference: "pg-export-receipt",
    });
    expect(exportAck.payloadHash).toBe("sha256:pg-settlement-export");
    await expect(
      platform.acknowledgeSettlementExport({
        tenantId: DEMO_TENANT_ID,
        exportId: exportEvidence.id,
        externalReference: "pg-export-receipt-2",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const acknowledged = await store.commandSettlementBatch(batch.id, {
      command: "ACKNOWLEDGE",
      externalReference: "pg-finance-1",
    });
    expect(acknowledged.batch.status).toBe("ACKNOWLEDGED");
    expect(acknowledged.batch.externalReference).toBe("pg-finance-1");

    const adjusted = await store.commandSettlementBatch(batch.id, {
      command: "REQUIRE_ADJUSTMENT",
      actorPersonId: ADJUDICATOR,
      reason: "Post-export correction",
    });
    expect(adjusted.batch.status).toBe("ADJUSTMENT_REQUIRED");

    const audit = await store.listAuditEvents(100);
    expect(audit.length).toBeGreaterThan(0);
    expect(audit.some((event) => event.action === "SETTLEMENT_CREATED")).toBe(
      true,
    );
    expect(
      audit.some((event) => event.action === "SETTLEMENT_ACKNOWLEDGE"),
    ).toBe(true);
    expect(audit.every((event) => event.eventHash.length > 0)).toBe(true);
    expect(await store.verifyAuditChain()).toBe(true);
  });

  it("appends governance audit events into the hash chain", async () => {
    const store = new PgStore(pool);
    await store.recordAuditEvent({
      actorType: "USER",
      actorId: OWNER,
      action: "FIELD_ACCESS_POLICIES_UPDATED",
      objectType: "TENANT_SETTINGS",
      objectId: DEMO_TENANT_ID,
      beforeHash: "sha256:before",
      afterHash: "sha256:after",
      reason: "overrides=1",
    });
    const events = await store.listAuditEvents(10);
    const event = events.find(
      (candidate) => candidate.action === "FIELD_ACCESS_POLICIES_UPDATED",
    );
    expect(event).toBeTruthy();
    expect(event?.beforeHash).toBe("sha256:before");
    expect(event?.afterHash).toBe("sha256:after");
    expect(event?.reason).toBe("overrides=1");
    expect(await store.verifyAuditChain()).toBe(true);
  });
  it("blocks a formal run on an unresolved blocking data-quality issue", async () => {
    const workPackageId = await acceptedWorkPackage();
    await confirmedClaim(workPackageId, OWNER);
    await confirmedClaim(workPackageId, MEMBER);
    await completeGate();
    const issue = await store.createDataQualityIssue({
      objectType: "WORK_PACKAGE",
      objectId: workPackageId,
      issueCode: "MISSING_DELIVERY_RECORD",
      severity: "BLOCKING",
    });

    await expect(
      store.createCalculationRun({
        cycleId: CYCLE,
        policyVersionId: REFERENCE_POLICY_ID,
        mode: "FORMAL",
        order: { id: "pg-dq-order", grossProfit: "10000", currency: "CNY" },
        participants: [
          {
            personId: OWNER,
            workPackageId,
            attributionWeight: "1",
            role: "OWNER",
          },
        ],
      }),
    ).rejects.toMatchObject({
      blockers: expect.arrayContaining([
        `BLOCKING_DATA_QUALITY_ISSUE:${issue.id}`,
      ]),
    });

    await store.commandDataQualityIssue(issue.id, {
      command: "WAIVE",
      actorPersonId: ADJUDICATOR,
      reason: "Accepted by finance",
    });
    const allowed = await store.createCalculationRun({
      cycleId: CYCLE,
      policyVersionId: REFERENCE_POLICY_ID,
      mode: "FORMAL",
      order: { id: "pg-dq-order", grossProfit: "10000", currency: "CNY" },
      participants: [
        {
          personId: OWNER,
          workPackageId,
          attributionWeight: "1",
          role: "OWNER",
        },
      ],
    });
    expect(allowed.status).toBe("CALCULATED");
  });

  it("creates a PostgreSQL calculation batch atomically", async () => {
    const workPackageId = await acceptedWorkPackage();
    await confirmedClaim(workPackageId, OWNER);
    await confirmedClaim(workPackageId, MEMBER);
    await completeGate();
    const participants = [
      {
        personId: OWNER,
        workPackageId,
        attributionWeight: "0.6",
        role: "OWNER",
      },
      {
        personId: MEMBER,
        workPackageId,
        attributionWeight: "0.4",
        role: "CONTRIBUTOR",
      },
    ];
    const runInput = (orderId: string) => ({
      cycleId: CYCLE,
      policyVersionId: REFERENCE_POLICY_ID,
      mode: "FORMAL" as const,
      order: { id: orderId, grossProfit: "100000", currency: "CNY" },
      participants,
    });
    const runsBefore = (await store.listRuns()).length;
    const ledgerBefore = (await store.listLedger()).length;

    await expect(
      store.createCalculationRunsBatch([
        runInput("pg-batch-1"),
        {
          ...runInput("pg-batch-2"),
          participants: [
            {
              personId: ADJUDICATOR,
              workPackageId,
              attributionWeight: "1",
              role: "OWNER",
            },
          ],
        },
      ]),
    ).rejects.toMatchObject({ code: "CALCULATION_BLOCKED" });
    expect((await store.listRuns()).length).toBe(runsBefore);
    expect((await store.listLedger()).length).toBe(ledgerBefore);

    const runs = await store.createCalculationRunsBatch([
      runInput("pg-batch-1"),
      runInput("pg-batch-2"),
    ]);
    expect(runs).toHaveLength(2);
    expect((await store.listRuns()).length).toBe(runsBefore + 2);
    expect((await store.listLedger()).length).toBe(ledgerBefore + 4);
  });

  it("requires confirmation to lock a PostgreSQL recovery batch", async () => {
    const workPackageId = await acceptedWorkPackage();
    await confirmedClaim(workPackageId, OWNER);
    await confirmedClaim(workPackageId, MEMBER);
    await completeGate();
    const run = await store.createCalculationRun({
      cycleId: CYCLE,
      policyVersionId: REFERENCE_POLICY_ID,
      mode: "FORMAL",
      order: { id: "pg-recovery-order", grossProfit: "100000", currency: "CNY" },
      participants: [
        {
          personId: OWNER,
          workPackageId,
          attributionWeight: "0.6",
          role: "OWNER",
        },
        {
          personId: MEMBER,
          workPackageId,
          attributionWeight: "0.4",
          role: "CONTRIBUTOR",
        },
      ],
    });
    await store.recordConfirmation({
      personId: OWNER,
      targetType: "CALCULATION",
      targetId: run.id,
      decision: "CONFIRMED",
    });
    await store.recordConfirmation({
      personId: MEMBER,
      targetType: "CALCULATION",
      targetId: run.id,
      decision: "CONFIRMED",
    });
    await store.approveRun(run.id);
    await store.lockRun(run.id, "LOCK_CALCULATION");
    await ensureSettlementContractSources();
    const standard = await store.createSettlementBatch({ cycleId: CYCLE });
    expect(standard.kind).toBe("STANDARD");
    const ownerEntry = (await store.listLedger()).find(
      (entry) =>
        entry.calculationRunId === run.id &&
        entry.personId === OWNER &&
        entry.entryType === "INCENTIVE",
    );
    await store.reverseLedgerEntry(ownerEntry!.id, {
      idempotencyKey: `pg-recovery-reversal-${run.id}`,
      reason: "Clawback",
      approvedBy: ADJUDICATOR,
    });

    await expect(
      store.createSettlementBatch({ cycleId: CYCLE }),
    ).rejects.toMatchObject({ message: expect.stringContaining("NEGATIVE") });
    const recovery = await store.createSettlementBatch({
      cycleId: CYCLE,
      kind: "RECOVERY",
    });
    expect(recovery.kind).toBe("RECOVERY");
    expect(Number(recovery.totalAmount)).toBeLessThan(0);
    await store.commandSettlementBatch(recovery.id, { command: "RECONCILE" });
    await store.commandSettlementBatch(recovery.id, { command: "SUBMIT" });
    await store.commandSettlementBatch(recovery.id, {
      command: "APPROVE",
      actorPersonId: ADJUDICATOR,
    });
    await expect(
      store.commandSettlementBatch(recovery.id, { command: "LOCK" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await store.recordConfirmation({
      personId: OWNER,
      targetType: "SETTLEMENT",
      targetId: recovery.id,
      decision: "CONFIRMED",
    });
    const locked = await store.commandSettlementBatch(recovery.id, {
      command: "LOCK",
    });
    expect(locked.batch.status).toBe("LOCKED");
  });

  it("records PostgreSQL attribution decisions atomically in a batch", async () => {
    async function submittedClaim(workPackageId: string, personId: string) {
      const claim = await store.createClaim({
        workPackageId,
        claimantPersonId: personId,
        claimType: "DELIVERABLE_CONTRIBUTION",
        claimedContribution: { dimensions: ["QUALITY"], summary: "Done" },
        evidenceRefs: [],
        rationale: "Done",
      });
      await store.submitClaim(claim.id);
      return claim.id;
    }
    const decision = (claimId: string, adjudicatorPersonId: string) => ({
      claimId,
      adjudicatorPersonId,
      status: "CONFIRMED" as const,
      acceptedFacts: ["Done"],
      rejectedFacts: [],
      contributionDimensions: { QUALITY: 1 },
      rationale: "Evidence supports the claim",
    });

    const workPackageId = await acceptedWorkPackage();
    const ownerClaim = await submittedClaim(workPackageId, OWNER);
    const memberClaim = await submittedClaim(workPackageId, MEMBER);
    const decisions = await store.createAttributionDecisionsBatch([
      decision(ownerClaim, ADJUDICATOR),
      decision(memberClaim, ADJUDICATOR),
    ]);
    expect(decisions).toHaveLength(2);
    expect((await store.getClaim(ownerClaim)).status).toBe("ACCEPTED");

    const secondPackage = await acceptedWorkPackage();
    const first = await submittedClaim(secondPackage, OWNER);
    const selfReviewed = await submittedClaim(secondPackage, MEMBER);
    await expect(
      store.createAttributionDecisionsBatch([
        decision(first, ADJUDICATOR),
        decision(selfReviewed, MEMBER),
      ]),
    ).rejects.toMatchObject({ code: "INVARIANT_VIOLATION" });
    expect((await store.getClaim(first)).status).toBe("SUBMITTED");
  });

  it("applies approved evaluation decisions to a formal calculation", async () => {
    const published = await store.publishPolicy({
      policy: {
        code: "PG_EVALUATED_CONTRIBUTION_V1",
        version: 1,
        currency: "CNY",
        poolRate: "0.05",
        poolCap: "100000",
        rounding: "HALF_UP",
        calculator: "SIMPLE_POOL",
        evaluation: {
          dimensionWeights: { QUALITY: "1" },
          floor: "0.5",
          ceiling: "1.5",
        },
      },
      effectiveFrom: "2026-12-01T00:00:00Z",
      approvedBy: ADJUDICATOR,
      applicability: TEST_APPLICABILITY,
    });
    await completeGate(published.policyVersionId);
    const rubric = await store.createRubric({
      code: "PG_EVALUATED_RUBRIC",
      name: "Evaluated rubric",
      dimensions: ["QUALITY"],
      scoringAnchors: {},
      effectiveFrom: "2026-10-01",
    });
    async function decision(personId: string, score: number) {
      const draft = await store.createEvaluationDraft({
        cycleId: CYCLE,
        personId,
        generatedByType: "USER",
        evidenceSnapshotHash: `pg-eval-${personId}`,
        draftPayload: {},
      });
      await store.submitEvaluationDraft(draft.id);
      const result = await store.decideEvaluationDraft(draft.id, {
        reviewerPersonId: ADJUDICATOR,
        rubricVersionId: rubric.id,
        decision: "APPROVE",
        scores: { QUALITY: score },
        independentScores: { QUALITY: 4 },
        independentRationale: "先独立判断：证据覆盖充分",
        evidenceOpened: 1,
        rationale: "Reviewed",
        reviewStartedAt: "2026-10-10T09:10:00.000Z",
        // D-03：0 分为 ASSESSED 结论（本用例验证乘数下限）。
        dimensionStates: { QUALITY: "ASSESSED" },
      });
      const persisted = await store.getEvaluationDecision(result.decision!.id);
      expect(persisted.reviewStartedAt).toBe("2026-10-10T09:10:00.000Z");
      return result.decision!.id;
    }
    const ownerDecision = await decision(OWNER, 5);
    const memberDecision = await decision(MEMBER, 0);

    const workPackageId = await acceptedWorkPackage();
    await confirmedClaim(workPackageId, OWNER);
    await confirmedClaim(workPackageId, MEMBER);
    const participants = [
      {
        personId: OWNER,
        workPackageId,
        attributionWeight: "0.6",
        role: "OWNER",
      },
      {
        personId: MEMBER,
        workPackageId,
        attributionWeight: "0.4",
        role: "CONTRIBUTOR",
      },
    ];
    await expect(
      store.createCalculationRun({
        cycleId: CYCLE,
        policyVersionId: published.policyVersionId,
        mode: "FORMAL",
        order: { id: "pg-eval-order", grossProfit: "100000", currency: "CNY" },
        participants,
      }),
    ).rejects.toMatchObject({
      blockers: expect.arrayContaining([
        `EVALUATION_DECISION_MISSING:${OWNER}`,
        `EVALUATION_DECISION_MISSING:${MEMBER}`,
      ]),
    });

    const run = await store.createCalculationRun({
      cycleId: CYCLE,
      policyVersionId: published.policyVersionId,
      mode: "FORMAL",
      order: { id: "pg-eval-order", grossProfit: "100000", currency: "CNY" },
      participants: [
        { ...participants[0]!, evaluationDecisionId: ownerDecision },
        { ...participants[1]!, evaluationDecisionId: memberDecision },
      ],
    });
    expect(run.status).toBe("CALCULATED");
    expect(
      run.inputSnapshot.participants.map(
        (participant) => participant.evaluationMultiplier,
      ),
    ).toEqual(["1.5", "0.5"]);
  });

  it("records human-reviewed evaluation decisions with versioning", async () => {
    const cycle = await store.createEvaluationCycle({
      name: "Postgres 2027 Q1",
      cycleType: "MONTHLY",
      startsAt: "2027-01-01T00:00:00Z",
      endsAt: "2027-01-31T23:59:59Z",
      timezone: "Asia/Shanghai",
    });
    expect(cycle.status).toBe("DRAFT");
    expect(
      (await store.listEvaluationCycles()).some(
        (candidate) => candidate.id === cycle.id,
      ),
    ).toBe(true);

    const rubric = await store.createRubric({
      code: "PG_PERFORMANCE_V1",
      name: "Postgres performance",
      dimensions: ["QUALITY", "SPEED"],
      scoringAnchors: { 1: "below", 3: "meets", 5: "exceeds" },
      effectiveFrom: "2026-10-01",
    });

    const draft = await store.createEvaluationDraft({
      cycleId: CYCLE,
      personId: MEMBER,
      generatedByType: "USER",
      evidenceSnapshotHash: "pg-eval-evidence-1",
      draftPayload: { summary: "First review" },
      strengths: ["Delivery"],
    });
    await store.submitEvaluationDraft(draft.id);
    const first = await store.decideEvaluationDraft(draft.id, {
      reviewerPersonId: ADJUDICATOR,
      rubricVersionId: rubric.id,
      decision: "APPROVE",
      scores: { QUALITY: 4, SPEED: 3 },
      
independentScores: { QUALITY: 4 },
independentRationale: "先独立判断：证据覆盖充分",
evidenceOpened: 1,rationale: "Evidence supports the rating",
    });
    expect(first.draft.status).toBe("APPROVED");
    const firstVersion = first.decision!.decisionVersion;
    expect(firstVersion).toBeGreaterThanOrEqual(1);

    const secondDraft = await store.createEvaluationDraft({
      cycleId: CYCLE,
      personId: MEMBER,
      generatedByType: "SYSTEM",
      evidenceSnapshotHash: "pg-eval-evidence-2",
      draftPayload: { summary: "Corrected review" },
    });
    await store.submitEvaluationDraft(secondDraft.id);
    const second = await store.decideEvaluationDraft(secondDraft.id, {
      reviewerPersonId: ADJUDICATOR,
      rubricVersionId: rubric.id,
      decision: "APPROVE",
      scores: { QUALITY: 5, SPEED: 4 },
      
independentScores: { QUALITY: 4 },
independentRationale: "先独立判断：证据覆盖充分",
evidenceOpened: 1,rationale: "Corrected evidence",
    });
    expect(second.decision?.decisionVersion).toBe(firstVersion + 1);
    expect(second.decision?.supersedesId).toBe(first.decision?.id);

    const decisions = await store.listEvaluationDecisions({
      personId: MEMBER,
    });
    expect(
      decisions.find((decision) => decision.id === first.decision?.id)?.status,
    ).toBe("SUPERSEDED");
    expect(
      decisions.find((decision) => decision.id === second.decision?.id)?.status,
    ).toBe("APPROVED");

    const selfDraft = await store.createEvaluationDraft({
      cycleId: CYCLE,
      personId: ADJUDICATOR,
      generatedByType: "USER",
      evidenceSnapshotHash: "pg-self",
      draftPayload: {},
    });
    await store.submitEvaluationDraft(selfDraft.id);
    await expect(
      store.decideEvaluationDraft(selfDraft.id, {
        reviewerPersonId: ADJUDICATOR,
        rubricVersionId: rubric.id,
        decision: "APPROVE",
        scores: { QUALITY: 5, SPEED: 5 },
        
independentScores: { QUALITY: 4 },
independentRationale: "先独立判断：证据覆盖充分",
evidenceOpened: 1,rationale: "Self",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("tracks data-quality issue lifecycle", async () => {
    const issue = await store.createDataQualityIssue({
      objectType: "WORK_PACKAGE",
      objectId: "00000000-0000-4000-8000-000000000010",
      issueCode: "EVIDENCE_MISSING",
      severity: "WARNING",
      details: { missing: ["DELIVERY_RECORD"] },
      dueAt: "2026-12-31T00:00:00Z",
    });
    expect(issue.status).toBe("OPEN");
    expect(issue.dueAt).toBe(
      new Date("2026-12-31T00:00:00Z").toISOString(),
    );

    expect(
      (
        await store.commandDataQualityIssue(issue.id, {
          command: "ASSIGN",
          assignedTo: ADJUDICATOR,
        })
      ).status,
    ).toBe("ASSIGNED");
    const escalated = await store.commandDataQualityIssue(issue.id, {
      command: "ESCALATE",
      reason: "SLA exceeded",
    });
    expect(escalated.status).toBe("ASSIGNED");
    expect(escalated.escalatedAt).toBeTruthy();
    expect(escalated.escalationReason).toBe("SLA exceeded");
    expect(
      (
        await store.commandDataQualityIssue(issue.id, {
          command: "START",
        })
      ).status,
    ).toBe("IN_PROGRESS");
    await expect(
      store.commandDataQualityIssue(issue.id, { command: "WAIVE" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const waived = await store.commandDataQualityIssue(issue.id, {
      command: "WAIVE",
      actorPersonId: ADJUDICATOR,
      reason: "Accepted risk",
    });
    expect(waived.status).toBe("WAIVED_WITH_APPROVAL");
    expect(waived.waiverReason).toBe("Accepted risk");
    expect(
      (
        await store.commandDataQualityIssue(issue.id, {
          command: "REOPEN",
        })
      ).status,
    ).toBe("REOPENED");
    expect(
      (await store.listDataQualityIssues({ status: "REOPENED" })).some(
        (candidate) => candidate.id === issue.id,
      ),
    ).toBe(true);
    const audit = await store.listAuditEvents(100);
    expect(
      audit.some((event) => event.action === "DATA_QUALITY_WAIVE"),
    ).toBe(true);
    expect(await store.verifyAuditChain()).toBe(true);
  });

  it("stores and reads in-app notifications per recipient", async () => {
    const notification = await store.createNotification({
      recipientPersonId: OWNER,
      audience: "PERSON",
      title: "Evidence needed",
      body: "Please upload the delivery record.",
      sourceType: "WORK_PACKAGE",
      sourceId: "00000000-0000-4000-8000-000000000010",
    });
    expect(notification.status).toBe("UNREAD");
    expect(
      (await store.listNotifications({ recipientPersonId: OWNER })).some(
        (candidate) => candidate.id === notification.id,
      ),
    ).toBe(true);
    expect(
      await store.listNotifications({ recipientPersonId: MEMBER }),
    ).toHaveLength(0);
    const read = await store.markNotificationRead(notification.id);
    expect(read.status).toBe("READ");
    expect(read.readAt).toBeDefined();
  });

  it("isolates shared notification read receipts by viewer in PostgreSQL", async () => {
    const broadcast = await store.createNotification({
      audience: "MANAGER",
      title: `Manager broadcast ${randomUUID()}`,
      body: "Cycle readiness needs manager review.",
    });
    const ownerPersonal = await store.createNotification({
      recipientPersonId: OWNER,
      audience: "PERSON",
      title: `Owner personal ${randomUUID()}`,
      body: "Only owner can see this.",
    });
    const memberPersonal = await store.createNotification({
      recipientPersonId: MEMBER,
      audience: "PERSON",
      title: `Member personal ${randomUUID()}`,
      body: "Only member can see this.",
    });

    const ownerBefore = await store.listNotifications({
      viewerPersonId: OWNER,
      viewerAudiences: ["MANAGER"],
    });
    const memberBefore = await store.listNotifications({
      viewerPersonId: MEMBER,
      viewerAudiences: ["MANAGER"],
    });
    expect(ownerBefore.map((row) => row.id)).toContain(broadcast.id);
    expect(ownerBefore.map((row) => row.id)).toContain(ownerPersonal.id);
    expect(ownerBefore.map((row) => row.id)).not.toContain(memberPersonal.id);
    expect(memberBefore.map((row) => row.id)).toContain(broadcast.id);
    expect(memberBefore.map((row) => row.id)).toContain(memberPersonal.id);
    expect(memberBefore.map((row) => row.id)).not.toContain(ownerPersonal.id);

    const ownerRead = await store.markNotificationRead(
      broadcast.id,
      OWNER,
      ["MANAGER"],
    );
    expect(ownerRead.status).toBe("READ");
    const ownerAfter = await store.listNotifications({
      viewerPersonId: OWNER,
      viewerAudiences: ["MANAGER"],
    });
    const memberAfter = await store.listNotifications({
      viewerPersonId: MEMBER,
      viewerAudiences: ["MANAGER"],
    });
    expect(ownerAfter.find((row) => row.id === broadcast.id)?.status).toBe("READ");
    expect(memberAfter.find((row) => row.id === broadcast.id)?.status).toBe("UNREAD");

    await expect(
      store.markNotificationRead(memberPersonal.id, OWNER, ["MANAGER"]),
    ).rejects.toThrow();
  });

  it("re-notifies a readiness state after an intervening state transition", async () => {
    const cycleId = randomUUID();
    const digestA = "a".repeat(32);
    const digestB = "b".repeat(32);
    const createState = (digest: string, title: string) =>
      store.createNotification({
        audience: "MANAGER",
        title,
        body: title,
        sourceType: "EVALUATION_CYCLE",
        sourceId: cycleId,
        idempotencyKey: `cycle-readiness:${cycleId}:${digest}`,
      });

    const firstA = await createState(digestA, "Blocked");
    const unchangedA = await createState(digestA, "Blocked");
    expect(unchangedA.id).toBe(firstA.id);
    await store.markNotificationRead(firstA.id, OWNER, ["MANAGER"]);

    const stateB = await createState(digestB, "Ready");
    expect(stateB.id).not.toBe(firstA.id);
    const secondA = await createState(digestA, "Blocked again");
    expect(secondA.id).not.toBe(firstA.id);
    expect(secondA.id).not.toBe(stateB.id);
    expect(secondA.idempotencyKey).toContain(":transition:3:");
    expect(secondA.status).toBe("UNREAD");

    const unchangedSecondA = await createState(digestA, "Blocked again");
    expect(unchangedSecondA.id).toBe(secondA.id);
  });

  it("stores an evidence graph with provenance and links", async () => {
    const workPackageId = await acceptedWorkPackage();
    const first = await store.createEvidence({
      evidenceType: "DELIVERY_RECORD",
      subjectType: "WORK_PACKAGE",
      subjectId: workPackageId,
      sourceSystem: "CRM",
      normalizedPayload: { accepted: true },
      qualityStatus: "VALID",
      submittedBy: OWNER,
    });
    expect(first.submittedBy).toBe(OWNER);
    const second = await store.createEvidence({
      evidenceType: "CUSTOMER_FEEDBACK",
      subjectType: "WORK_PACKAGE",
      subjectId: workPackageId,
      sourceSystem: "SUPPORT",
      normalizedPayload: { score: 5 },
      qualityStatus: "VALID",
    });
    const linked = await store.linkEvidence(first.id, {
      toEvidenceId: second.id,
      relationType: "SUPPORTS",
      rationale: "Feedback confirms delivery",
    });
    expect(linked.relationType).toBe("SUPPORTS");

    const evidence = await store.listEvidence("WORK_PACKAGE", workPackageId);
    expect(evidence).toHaveLength(2);
    const links = await store.listEvidenceLinks(first.id);
    expect(links).toHaveLength(1);
  });

  it("ingests external events idempotently through PostgreSQL", async () => {
    const workPackageId = await acceptedWorkPackage();
    const batch = {
      sourceSystem: "crm",
      events: [
        {
          sourceRecordId: "pg-crm-order-1",
          sourceEventVersion: "1",
          eventType: "order.updated",
          subjectType: "WORK_PACKAGE",
          subjectId: workPackageId,
          evidenceType: "ORDER",
          payload: { amount: 1000 },
          qualityStatus: "VALID" as const,
        },
      ],
    };
    const first = await store.ingestEvents(batch);
    expect(first.accepted).toBe(1);
    expect(first.duplicates).toBe(0);

    const replay = await store.ingestEvents(batch);
    expect(replay.accepted).toBe(0);
    expect(replay.duplicates).toBe(1);

    const evidence = await store.listEvidence("WORK_PACKAGE", workPackageId);
    expect(evidence).toHaveLength(1);
  });

  it("calculates a charging project through PostgreSQL", async () => {
    const workPackageId = await acceptedWorkPackage();
    await confirmedClaim(workPackageId, OWNER);
    await confirmedClaim(workPackageId, MEMBER);
    await completeGate(CHARGING_POLICY_ID);

    const run = await store.createCalculationRun({
      cycleId: CYCLE,
      policyVersionId: CHARGING_POLICY_ID,
      mode: "SHADOW",
      order: {
        id: "pg-charging-001",
        grossProfit: "1000000",
        currency: "CNY",
        contractAmount: "2000000",
        cashCollected: "1500000",
        projectType: "DC_FAST_CHARGING_STATION",
        siteId: "site-pg-001",
        safetyIncidents: 0,
        acceptanceStatus: "ACCEPTED",
      },
      participants: [
        {
          personId: OWNER,
          workPackageId,
          attributionWeight: "0.6",
          role: "SALES_LEAD",
        },
        {
          personId: MEMBER,
          workPackageId,
          attributionWeight: "0.4",
          role: "DELIVERY_MANAGER",
        },
      ],
    });
    expect(run.status).toBe("CALCULATED");
    expect(run.lines.map((line) => line.roundedAmount)).toEqual([
      "20520",
      "13680",
    ]);
    expect(run.lines[0]!.trace.retentionHeld).toBe("1800");
  });

  it("calculates an equipment sale through PostgreSQL", async () => {
    const workPackageId = await acceptedWorkPackage();
    await confirmedClaim(workPackageId, OWNER);
    await confirmedClaim(workPackageId, MEMBER);
    await completeGate(EQUIPMENT_POLICY_ID);

    const run = await store.createCalculationRun({
      cycleId: CYCLE,
      policyVersionId: EQUIPMENT_POLICY_ID,
      mode: "SHADOW",
      order: {
        id: "pg-equipment-001",
        grossProfit: "600000",
        currency: "CNY",
        invoiceAmount: "3000000",
        cashCollected: "2400000",
        creditApproved: true,
        qualityHold: false,
        channelShare: "0",
      },
      participants: [
        {
          personId: OWNER,
          workPackageId,
          attributionWeight: "0.6",
          role: "SALES_LEAD",
        },
        {
          personId: MEMBER,
          workPackageId,
          attributionWeight: "0.4",
          role: "PRODUCT_MANAGER",
        },
      ],
    });
    expect(run.status).toBe("CALCULATED");
    expect(run.lines.map((line) => line.roundedAmount)).toEqual([
      "10999.8",
      "7333.2",
    ]);
    expect(run.lines[0]!.trace.afterSalesReserve).toBe("567");
  });

  it("blocks a formal run without a complete legal gate", async () => {
    const workPackageId = await acceptedWorkPackage();
    await confirmedClaim(workPackageId, OWNER);
    await confirmedClaim(workPackageId, MEMBER);
    await store.recordLegalGate({
      policyVersionId: REFERENCE_POLICY_ID,
      minimumWageChecked: true,
      policyApproved: true,
      recordedBy: ADJUDICATOR,
    });

    await expect(
      store.createCalculationRun({
        cycleId: CYCLE,
        policyVersionId: REFERENCE_POLICY_ID,
        mode: "FORMAL",
        order: { id: "pg-order-2", grossProfit: "10000", currency: "CNY" },
        participants: [
          {
            personId: OWNER,
            workPackageId,
            attributionWeight: "1",
            role: "OWNER",
          },
        ],
      }),
    ).rejects.toMatchObject({
      code: "CALCULATION_BLOCKED",
      blockers: expect.arrayContaining([
        "DEMOCRATIC_PROCEDURE_MISSING",
        "EMPLOYEE_NOTICE_MISSING",
        "DATA_PROTECTION_ASSESSMENT_MISSING",
      ]),
    });
  });

  it("publishes a policy version and reads it back", async () => {
    const policy = {
      code: "GENERIC_CONTRIBUTION_V1",
      version: 42,
      currency: "CNY",
      poolRate: "0.07",
      poolCap: "100000",
      rounding: "HALF_UP" as const,
      calculator: "SIMPLE_POOL" as const,
    };
    const published = await store.publishPolicy({
      policy,
      effectiveFrom: "2026-11-01T00:00:00Z",
      approvedBy: ADJUDICATOR,
      applicability: TEST_APPLICABILITY,
    });
    expect(published.contentHash).toContain("sha256:");
    expect(published.approvedBy).toBe(ADJUDICATOR);

    const loaded = await store.getPolicy(published.policyVersionId);
    expect(loaded.code).toBe("GENERIC_CONTRIBUTION_V1");
    expect(loaded.version).toBe(42);

    const superseded = await store.getPolicyVersion(REFERENCE_POLICY_ID);
    expect(superseded.effectiveTo).toBe(
      new Date("2026-11-01T00:00:00Z").toISOString(),
    );

    const versions = await store.listPolicyVersions();
    expect(
      versions.some(
        (version) =>
          version.policyVersionId === published.policyVersionId &&
          version.code === "GENERIC_CONTRIBUTION_V1",
      ),
    ).toBe(true);

    await expect(
      store.publishPolicy({
        policy,
        effectiveFrom: "2026-12-01T00:00:00Z",
        approvedBy: ADJUDICATOR,
        applicability: TEST_APPLICABILITY,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("reads policy version details and closes windows on succession", async () => {
    const base = {
      code: "PG_POLICY_SUCCESSION",
      currency: "CNY",
      poolRate: "0.05",
      poolCap: "100000",
      rounding: "HALF_UP" as const,
      calculator: "SIMPLE_POOL" as const,
    };
    const first = await store.publishPolicy({
      policy: { ...base, version: 1 },
      effectiveFrom: "2027-01-01T00:00:00Z",
      approvedBy: ADJUDICATOR,
      applicability: TEST_APPLICABILITY,
      scope: { region: "CN" },
    });
    const second = await store.publishPolicy({
      policy: { ...base, version: 2, poolRate: "0.07" },
      effectiveFrom: "2027-02-01T00:00:00Z",
      approvedBy: ADJUDICATOR,
      applicability: TEST_APPLICABILITY,
    });

    const detail = await store.getPolicyVersion(first.policyVersionId);
    expect(detail.code).toBe("PG_POLICY_SUCCESSION");
    expect(detail.version).toBe(1);
    expect(detail.policy.poolRate).toBe("0.05");
    expect(detail.scope).toEqual({ region: "CN" });
    expect(detail.effectiveTo).toBe(
      new Date("2027-02-01T00:00:00Z").toISOString(),
    );

    const current = await store.getPolicyVersion(second.policyVersionId);
    expect(current.version).toBe(2);
    expect(current.effectiveTo).toBeUndefined();
  });

  it("persists and rehydrates agent tasks with audit", async () => {
    const repository = new PgAgentTaskRepository(pool, DEMO_TENANT_ID);
    const runtime = new AgentRuntime(
      createAgentContext(store),
      createDefaultTools(),
      createDefaultSkills(),
      { actor: "test", repository },
    );
    const task = await runtime.enqueue({
      tenantId: DEMO_TENANT_ID,
      agentType: "EVIDENCE_GAP",
      triggerType: "MANUAL",
      idempotencyKey: "pg-agent-durable-1",
      actorRole: "ACTOR",
    });
    const ran = await runtime.run(task.id);
    expect(ran.status).not.toBe("QUEUED");

    const reloaded = new AgentRuntime(
      createAgentContext(store),
      createDefaultTools(),
      createDefaultSkills(),
      {
        actor: "test",
        repository: new PgAgentTaskRepository(pool, DEMO_TENANT_ID),
      },
    );
    const loaded = await reloaded.get(task.id);
    expect(loaded.id).toBe(task.id);
    expect(loaded.status).toBe(ran.status);
    expect(loaded.actorRole).toBe("ACTOR");
    expect(loaded.findings.length).toBe(ran.findings.length);
    expect((await reloaded.auditLog()).length).toBeGreaterThan(0);

    const replay = await reloaded.enqueue({
      tenantId: DEMO_TENANT_ID,
      agentType: "EVIDENCE_GAP",
      triggerType: "MANUAL",
      idempotencyKey: "pg-agent-durable-1",
    });
    expect(replay.id).toBe(task.id);
  });

  // ------------------------------------------------------------------
  // NPV2-018：任务执行权协议——原子 claim / lease / CAS / 过期恢复。
  // ------------------------------------------------------------------
  it("claims a task atomically: racing workers get exactly one winner (NPV2-018)", async () => {
    const repository = new PgAgentTaskRepository(pool, DEMO_TENANT_ID);
    const runtime = new AgentRuntime(
      createAgentContext(store),
      createDefaultTools(),
      createDefaultSkills(),
      { actor: "test", repository },
    );
    const task = await runtime.enqueue({
      tenantId: DEMO_TENANT_ID,
      agentType: "EVIDENCE_GAP",
      triggerType: "MANUAL",
      idempotencyKey: `pg-agent-claim-${Date.now()}`,
      actorRole: "READER",
    });

    // 两个 worker 并发领取同一任务：恰有一个成功。
    const [workerA, workerB] = await Promise.all([
      repository.claimNextReadyTask({ workerId: "worker-a", leaseMs: 60_000 }),
      repository.claimNextReadyTask({ workerId: "worker-b", leaseMs: 60_000 }),
    ]);
    const claims = [workerA, workerB].filter((t) => t?.id === task.id);
    expect(claims.length).toBe(1);
    const winner = claims[0]!;
    expect(["worker-a", "worker-b"]).toContain(winner.leaseOwner);
    expect(winner.version).toBeGreaterThan(1);

    // 持有者可续期；非持有者续期失败。
    const owner = winner.leaseOwner!;
    const other = owner === "worker-a" ? "worker-b" : "worker-a";
    expect(
      await repository.renewTaskLease({
        taskId: task.id,
        workerId: owner,
        leaseMs: 60_000,
      }),
    ).toBe(true);
    expect(
      await repository.renewTaskLease({
        taskId: task.id,
        workerId: other,
        leaseMs: 60_000,
      }),
    ).toBe(false);

    // 交还租约后可被再次领取。
    expect(
      await repository.releaseTaskLease({ taskId: task.id, workerId: owner }),
    ).toBe(true);
    const reclaimed = await repository.claimNextReadyTask({
      workerId: other,
      leaseMs: 60_000,
    });
    expect(reclaimed?.id).toBe(task.id);
    expect(reclaimed?.leaseOwner).toBe(other);
  });

  it("allows only one concurrent T3 approval to execute a write", async () => {
    let toolExecutions = 0;
    const writeTool: AgentTool = {
      name: "concurrent_approval_write",
      riskTier: "T3",
      access: "WRITE",
      description: "test write protected by human approval CAS",
      contract: { scope: "concurrency-test", sideEffect: true },
      async execute() {
        toolExecutions += 1;
        return { committed: true };
      },
    };
    const skill: AgentSkill = {
      name: "CONCURRENT_APPROVAL",
      async observe() {
        return [{
          code: "APPROVAL_REQUIRED",
          severity: "WARNING",
          subjectType: "TEST",
          subjectId: "approval-cas",
          message: "manual approval required",
        }];
      },
      plan() {
        return [{
          id: randomUUID(),
          tool: writeTool.name,
          riskTier: "T3",
          targetType: "TEST",
          targetId: "approval-cas",
          description: "execute the protected write",
          payload: {},
          requiresApproval: true,
        }];
      },
    };
    const repository = new PgAgentTaskRepository(pool, DEMO_TENANT_ID);
    const seedRuntime = new AgentRuntime(
      createAgentContext(store),
      [writeTool],
      { CONCURRENT_APPROVAL: skill },
      { actor: "api", requireApprovalAtOrAbove: "T3", repository, stepRepository: repository },
    );
    const task = await seedRuntime.enqueue({
      tenantId: DEMO_TENANT_ID,
      agentType: "CONCURRENT_APPROVAL",
      triggerType: "MANUAL",
      idempotencyKey: `pg-concurrent-approval-${Date.now()}`,
      actorRole: "ACTOR",
    });
    const waiting = await seedRuntime.run(task.id);
    expect(waiting.status).toBe("WAITING_APPROVAL");
    const action = waiting.actions[0]!;
    expect(waiting.results.find((result) => result.actionId === action.id)?.status)
      .toBe("PENDING_APPROVAL");

    // Load the same version in two independent API runtimes before racing.
    const runtimeA = new AgentRuntime(
      createAgentContext(store),
      [writeTool],
      { CONCURRENT_APPROVAL: skill },
      { actor: "api-a", requireApprovalAtOrAbove: "T3", repository: new PgAgentTaskRepository(pool, DEMO_TENANT_ID), stepRepository: new PgAgentTaskRepository(pool, DEMO_TENANT_ID) },
    );
    const runtimeB = new AgentRuntime(
      createAgentContext(store),
      [writeTool],
      { CONCURRENT_APPROVAL: skill },
      { actor: "api-b", requireApprovalAtOrAbove: "T3", repository: new PgAgentTaskRepository(pool, DEMO_TENANT_ID), stepRepository: new PgAgentTaskRepository(pool, DEMO_TENANT_ID) },
    );
    await Promise.all([runtimeA.list(), runtimeB.list()]);

    const results = await Promise.allSettled([
      runtimeA.approve(task.id, action.id, OWNER),
      runtimeB.approve(task.id, action.id, ADJUDICATOR),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(toolExecutions).toBe(1);

    const finalTask = (await repository.load()).tasks.find((candidate) => candidate.id === task.id)!;
    expect(finalTask.status).toBe("SUCCEEDED");
    expect(finalTask.results.find((result) => result.actionId === action.id)?.status)
      .toBe("EXECUTED");
  });

  it("requeues safe expired tasks but blocks uncertain tool outcomes (NPV2-018)", async () => {
    const repository = new PgAgentTaskRepository(pool, DEMO_TENANT_ID);
    const runtime = new AgentRuntime(
      createAgentContext(store),
      createDefaultTools(),
      createDefaultSkills(),
      { actor: "test", repository, stepRepository: repository },
    );
    const stamp = Date.now();
    const safeTask = await runtime.enqueue({
      tenantId: DEMO_TENANT_ID,
      agentType: "EVIDENCE_GAP",
      triggerType: "MANUAL",
      idempotencyKey: `pg-agent-lease-safe-${stamp}`,
      actorRole: "READER",
    });
    const uncertainTask = await runtime.enqueue({
      tenantId: DEMO_TENANT_ID,
      agentType: "EVIDENCE_GAP",
      triggerType: "MANUAL",
      idempotencyKey: `pg-agent-lease-uncertain-${stamp}`,
      actorRole: "ACTOR",
    });
    const approvalTask = await runtime.enqueue({
      tenantId: DEMO_TENANT_ID,
      agentType: "EVIDENCE_GAP",
      triggerType: "MANUAL",
      idempotencyKey: `pg-agent-lease-approval-${stamp}`,
      actorRole: "ACTOR",
    });
    const now = new Date().toISOString();
    await repository.appendStep({
      id: randomUUID(), tenantId: DEMO_TENANT_ID, taskId: safeTask.id,
      stepIndex: 0, kind: "EXECUTE", status: "RUNNING", attempts: 1,
      startedAt: now, createdAt: now, updatedAt: now,
    });
    await repository.appendStep({
      id: randomUUID(), tenantId: DEMO_TENANT_ID, taskId: uncertainTask.id,
      stepIndex: 0, kind: "EXECUTE", status: "RUNNING", attempts: 1,
      startedAt: now, createdAt: now, updatedAt: now,
    });

    await withTenantContext(DEMO_TENANT_ID, (client) =>
      client.query(
        `UPDATE agent_tasks
            SET status = 'RUNNING', lease_owner = 'dead-worker',
                lease_until = now() - interval '1 second'
          WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
        [DEMO_TENANT_ID, [safeTask.id, uncertainTask.id]],
      ),
    );
    await withTenantContext(DEMO_TENANT_ID, (client) =>
      client.query(
        `UPDATE agent_tasks
            SET status = 'WAITING_APPROVAL', updated_at = now() - interval '30 minutes'
          WHERE tenant_id = $1 AND id = $2`,
        [DEMO_TENANT_ID, approvalTask.id],
      ),
    );
    await repository.recordToolInvocation({
      id: randomUUID(),
      tenantId: DEMO_TENANT_ID,
      taskId: approvalTask.id,
      actionId: randomUUID(),
      tool: "create_todo",
      riskTier: "T1",
      status: "EXECUTED",
      inputHash: `sha256:${"b".repeat(64)}`,
      retries: 0,
      executedBy: "api",
      createdAt: new Date().toISOString(),
    });
    await repository.recordToolInvocation({
      id: randomUUID(),
      tenantId: DEMO_TENANT_ID,
      taskId: uncertainTask.id,
      actionId: randomUUID(),
      tool: "notify_owner",
      riskTier: "T1",
      status: "PENDING",
      inputHash: `sha256:${"a".repeat(64)}`,
      retries: 0,
      executedBy: "dead-worker",
      createdAt: new Date().toISOString(),
    });

    const recovered = await repository.recoverExpiredLeases();
    expect(recovered).toBeGreaterThanOrEqual(2);
    const reloaded = await repository.load();
    const safe = reloaded.tasks.find((t) => t.id === safeTask.id)!;
    const blocked = reloaded.tasks.find((t) => t.id === uncertainTask.id)!;
    expect(safe.status).toBe("QUEUED");
    expect(safe.leaseOwner).toBeUndefined();
    expect(safe.leaseUntil).toBeUndefined();
    expect(blocked.status).toBe("BLOCKED");
    expect(blocked.output?.recoveryState).toBe("ACTION_OUTCOME_UNKNOWN");
    expect(blocked.output?.requiresHumanReconciliation).toBe(true);
    expect(blocked.output?.unresolvedToolInvocationCount).toBe(1);
    const safeSteps = await repository.listSteps(safeTask.id);
    const blockedSteps = await repository.listSteps(uncertainTask.id);
    expect(safeSteps[0]?.status).toBe("PENDING");
    expect(blockedSteps[0]?.status).toBe("FAILED");
    expect(blockedSteps[0]?.error).toBe("AGENT_ACTION_OUTCOME_UNKNOWN");
    const approval = reloaded.tasks.find((t) => t.id === approvalTask.id)!;
    expect(approval.status).toBe("WAITING_APPROVAL");
  });

  it("rejects stale writes via version CAS (NPV2-018)", async () => {
    const repository = new PgAgentTaskRepository(pool, DEMO_TENANT_ID);
    const runtime = new AgentRuntime(
      createAgentContext(store),
      createDefaultTools(),
      createDefaultSkills(),
      { actor: "test", repository },
    );
    const task = await runtime.enqueue({
      tenantId: DEMO_TENANT_ID,
      agentType: "EVIDENCE_GAP",
      triggerType: "MANUAL",
      idempotencyKey: `pg-agent-cas-${Date.now()}`,
      actorRole: "READER",
    });
    // 直接推进 DB 版本（模拟另一持有者已写入），本地快照成为过期版本。
    // agent_tasks 有 FORCE RLS：直接 SQL 必须带租户上下文（withTenantContext）。
    await withTenantContext(DEMO_TENANT_ID, (client) =>
      client.query(
        "UPDATE agent_tasks SET version = version + 1 WHERE tenant_id = $1 AND id = $2",
        [DEMO_TENANT_ID, task.id],
      ),
    );
    const dbVersion = await withTenantContext(DEMO_TENANT_ID, (client) =>
      client.query(
        "SELECT version FROM agent_tasks WHERE tenant_id = $1 AND id = $2",
        [DEMO_TENANT_ID, task.id],
      ),
    );
    const stale = structuredClone(task);
    stale.version = Number(dbVersion.rows[0].version) - 1;
    await expect(repository.saveTask(stale)).rejects.toThrow(
      /version conflict|CAS/,
    );
    // 持有最新版本的写成功（saveTask 回写递增后的版本）。
    const fresh = await repository.load();
    const current = fresh.tasks.find((t) => t.id === task.id)!;
    current.status = "QUEUED";
    await repository.saveTask(current);
    const after = await repository.load();
    expect(after.tasks.find((t) => t.id === task.id)!.version).toBe(
      current.version,
    );
  });

  // ------------------------------------------------------------------
  // NPV2-019：步骤与工具调用持久化 + 重启恢复。
  // ------------------------------------------------------------------
  it("persists steps and tool invocations; recovers interrupted steps (NPV2-019)", async () => {
    const repository = new PgAgentTaskRepository(pool, DEMO_TENANT_ID);
    const runtime = new AgentRuntime(
      createAgentContext(store),
      createDefaultTools(),
      createDefaultSkills(),
      {
        actor: "step-worker",
        repository,
        // NPV2-019：接通步骤/工具调用持久化，否则步骤只落进程内存。
        stepRepository: repository,
      },
    );
    const task = await runtime.enqueue({
      tenantId: DEMO_TENANT_ID,
      agentType: "EVIDENCE_GAP",
      triggerType: "MANUAL",
      idempotencyKey: `pg-agent-steps-${Date.now()}`,
      actorRole: "READER",
    });
    const ran = await runtime.run(task.id);

    const steps = await repository.listSteps(task.id);
    expect(steps.map((s) => s.kind)).toEqual(
      expect.arrayContaining(["OBSERVE", "PLAN"]),
    );
    for (const step of steps) {
      expect(step.status).toBe("SUCCEEDED");
      expect(step.outputHash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(step.durationMs).toBeGreaterThanOrEqual(0);
    }

    const invocations = await repository.listToolInvocations(task.id);
    // 每条"已尝试"的动作（EXECUTED/REJECTED/FAILED）都有调用记录；
    // PENDING_APPROVAL 未进入 execute，不产生调用记录。
    const attempted = ran.results.filter(
      (r) => r.status !== "PENDING_APPROVAL",
    );
    expect(invocations.length).toBe(attempted.length);
    for (const record of invocations) {
      expect(record.inputHash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(["EXECUTED", "REJECTED", "FAILED"]).toContain(record.status);
    }
    // task/audit 状态一致：任务在 audit 流里可溯源（enqueued 等）；
    // EVIDENCE_GAP 为只读技能，无 WRITE 动作时没有 executed 记录属预期。
    const audit = await repository.load();
    const taskAudit = audit.audit.filter((entry) => entry.taskId === task.id);
    expect(taskAudit.length).toBeGreaterThan(0);

    // 重启恢复：把一个步骤置回 RUNNING，resetInterruptedSteps 复位 PENDING
    const target = steps[0]!;
    // FORCE RLS：直接 SQL 需租户上下文。
    await withTenantContext(DEMO_TENANT_ID, (client) =>
      client.query(
        `UPDATE agent_task_steps SET status = 'RUNNING'
          WHERE tenant_id = $1 AND id = $2`,
        [DEMO_TENANT_ID, target.id],
      ),
    );
    const reset = await repository.resetInterruptedSteps(task.id);
    expect(reset).toBeGreaterThanOrEqual(1);
    const after = await repository.listSteps(task.id);
    expect(after.find((s) => s.id === target.id)!.status).toBe("PENDING");
  });

  // ------------------------------------------------------------------
  // NPV2-022：多租户 Worker Dispatcher——一个池公平消费多租户，不串租户。
  // ------------------------------------------------------------------
  it("dispatches fairly across tenants without cross-tenant leakage (NPV2-022)", async () => {
    const { MultiTenantAgentDispatcher } = await import(
      "@anari/agent-persistence"
    );
    const tenantB = "00000000-0000-4000-8000-000000000002";
    // 建租户 B（幂等）
    await pool.query(
      `INSERT INTO tenants (id, name, slug, default_currency)
       VALUES ($1, 'Tenant B', 'tenant-b-npv2022', 'CNY')
       ON CONFLICT (id) DO NOTHING`,
      [tenantB],
    );

    function runtimeFor(tenant: string) {
      const tenantStore = new PgStore(pool, tenant);
      return new AgentRuntime(
        createAgentContext(tenantStore),
        createDefaultTools(),
        createDefaultSkills(),
        {
          actor: "dispatch-worker",
          repository: new PgAgentTaskRepository(pool, tenant),
        },
      );
    }

    // 清场：同文件 018 测试 claim 后 release 的任务仍是 QUEUED，
    // 会干扰本测试的"恰领到刚入队任务"断言——先把遗留任务取消。
    await withTenantContext(DEMO_TENANT_ID, (client) =>
      client.query(
        `UPDATE agent_tasks
            SET status = 'CANCELLED', updated_at = now()
          WHERE tenant_id = $1 AND status IN ('QUEUED','RETRY_PENDING')`,
        [DEMO_TENANT_ID],
      ),
    );

    // 两个租户各入队一个就绪任务（idempotencyKey 唯一）。
    const runtimeA = runtimeFor(DEMO_TENANT_ID);
    const runtimeB = runtimeFor(tenantB);
    const taskA = await runtimeA.enqueue({
      tenantId: DEMO_TENANT_ID,
      agentType: "EVIDENCE_GAP",
      triggerType: "MANUAL",
      idempotencyKey: `dispatch-a-${Date.now()}`,
      actorRole: "READER",
    });
    const taskB = await runtimeB.enqueue({
      tenantId: tenantB,
      agentType: "EVIDENCE_GAP",
      triggerType: "MANUAL",
      idempotencyKey: `dispatch-b-${Date.now()}`,
      actorRole: "READER",
    });

    const dispatcher = new MultiTenantAgentDispatcher({
      pool,
      tenantIdsProvider: async () => [DEMO_TENANT_ID, tenantB],
      workerId: "dispatch-worker",
      leaseMs: 60_000,
      perTenantBatch: 1,
      runtimeFactory: runtimeFor,
    });

    // 一轮：两个租户各领 1 个（公平，不饿死 B）。
    const round1 = await dispatcher.dispatchOnce();
    expect(round1.total).toBe(2);
    expect(Object.keys(round1.perTenant).sort()).toEqual(
      [DEMO_TENANT_ID, tenantB].sort(),
    );

    // 不串租户：从 DB 重读（各租户独立仓库），两任务都已执行且租户正确。
    const repoA = new PgAgentTaskRepository(pool, DEMO_TENANT_ID);
    const repoB = new PgAgentTaskRepository(pool, tenantB);
    const dbA = (await repoA.load()).tasks.find((t) => t.id === taskA.id)!;
    const dbB = (await repoB.load()).tasks.find((t) => t.id === taskB.id)!;
    expect(dbA.status).not.toBe("QUEUED");
    expect(dbB.status).not.toBe("QUEUED");
    expect(dbA.tenantId).toBe(DEMO_TENANT_ID);
    expect(dbB.tenantId).toBe(tenantB);
    // 跨租户探针：B 的 runtime 读不到 A 的任务（FORCE RLS 拒绝）。
    await expect(runtimeB.get(taskA.id)).rejects.toThrow();
  });

  it("round-robin rotation keeps per-tenant fairness under starvation pressure (NPV2-022)", async () => {
    const { MultiTenantAgentDispatcher } = await import(
      "@anari/agent-persistence"
    );
    const tenantB = "00000000-0000-4000-8000-000000000002";
    function runtimeFor(tenant: string) {
      const tenantStore = new PgStore(pool, tenant);
      return new AgentRuntime(
        createAgentContext(tenantStore),
        createDefaultTools(),
        createDefaultSkills(),
        {
          actor: "dispatch-worker",
          repository: new PgAgentTaskRepository(pool, tenant),
        },
      );
    }
    const runtimeA = runtimeFor(DEMO_TENANT_ID);
    const runtimeB = runtimeFor(tenantB);
    const stamp = Date.now();
    // A 刷 3 个任务，B 只有 1 个——限流公平下 B 不会饿死。
    for (let k = 0; k < 3; k += 1) {
      await runtimeA.enqueue({
        tenantId: DEMO_TENANT_ID,
        agentType: "EVIDENCE_GAP",
        triggerType: "MANUAL",
        idempotencyKey: `dispatch-fair-a-${stamp}-${k}`,
        actorRole: "READER",
      });
    }
    await runtimeB.enqueue({
      tenantId: tenantB,
      agentType: "EVIDENCE_GAP",
      triggerType: "MANUAL",
      idempotencyKey: `dispatch-fair-b-${stamp}`,
      actorRole: "READER",
    });

    const dispatcher = new MultiTenantAgentDispatcher({
      pool,
      tenantIdsProvider: async () => [DEMO_TENANT_ID, tenantB],
      workerId: "fair-worker",
      leaseMs: 60_000,
      perTenantBatch: 1,
      runtimeFactory: runtimeFor,
    });
    const round1 = await dispatcher.dispatchOnce();
    expect(round1.perTenant[DEMO_TENANT_ID] ?? 0).toBe(1);
    expect(round1.perTenant[tenantB] ?? 0).toBe(1);
    const round2 = await dispatcher.dispatchOnce();
    expect(round2.perTenant[DEMO_TENANT_ID] ?? 0).toBe(1);
    // B 已无任务，A 继续消费剩余。
    expect(round2.total).toBeGreaterThanOrEqual(1);
  });

  // ------------------------------------------------------------------
  // NPV2-023：事务化 Outbox——原子 claim/崩溃恢复/重复投递幂等。
  // ------------------------------------------------------------------
  it("claims outbox events atomically and never loses them (NPV2-023)", async () => {
    // 造 3 条未发布事件（不同租户混入——全局队列，无 RLS）。
    const stamp = Date.now();
    for (let k = 0; k < 3; k += 1) {
      await withTenantContext(DEMO_TENANT_ID, (client) =>
        client.query(
          `INSERT INTO outbox_events
            (tenant_id, aggregate_type, aggregate_id, event_type, schema_version,
             payload, correlation_id, actor_type)
           VALUES ($1,'TEST','00000000-0000-4000-8000-0000000000aa','CONTRACT_EVENT','1','{}'::jsonb,
                   '00000000-0000-4000-8000-0000000000bb','SYSTEM')`,
          [DEMO_TENANT_ID],
        ),
      );
    }
    void stamp;
    // 另一个租户的事件：单租户 claim 必须看不到它（跨租户消费防护）。
    const otherTenant = "00000000-0000-4000-8000-0000000000b2";
    await pool.query(
      `INSERT INTO tenants (id, name, slug) VALUES ($1,'Other tenant','other-tenant')
       ON CONFLICT (id) DO NOTHING`,
      [otherTenant],
    );
    const foreignInsert = await withTenantContext(otherTenant, (client) =>
      client.query(
        `INSERT INTO outbox_events
          (tenant_id, aggregate_type, aggregate_id, event_type, schema_version,
           payload, correlation_id, actor_type)
         VALUES ($1,'TEST','00000000-0000-4000-8000-0000000000aa','CONTRACT_EVENT','1','{}'::jsonb,
                 '00000000-0000-4000-8000-0000000000cc','SYSTEM')
         RETURNING id`,
        [otherTenant],
      ),
    );
    const foreignEventId = String(foreignInsert.rows[0]!.id);
    const outbox = new PgOutboxSource(pool, DEMO_TENANT_ID);

    // 两个 poller 并发 claim 3 条：各自独占子集，合计恰 3 条，无重复。
    // poller-a 用短租约模拟崩溃（领取后失联）；poller-b 长租约正常消费。
    const [batchA, batchB] = await Promise.all([
      outbox.claimBatchAtomic({
        workerId: "poller-a",
        leaseMs: 50,
        limit: 10,
        tenantId: DEMO_TENANT_ID,
      }),
      outbox.claimBatchAtomic({
        workerId: "poller-b",
        leaseMs: 60_000,
        limit: 10,
        tenantId: DEMO_TENANT_ID,
      }),
    ]);
    const allIds = [...batchA, ...batchB].map((event) => event.id);
    expect(new Set(allIds).size).toBe(allIds.length);
    expect(allIds.length).toBe(3);
    // 租户作用域：绝不返回其它租户的事件。
    expect(
      [...batchA, ...batchB].every((event) => event.tenantId === DEMO_TENANT_ID),
    ).toBe(true);
    expect(allIds).not.toContain(foreignEventId);

    // 崩溃恢复（确定性）：取已领取事件的第一条，模拟其持有者领取后
    // 崩溃——把租约改短再等过期 → recover 复位 → 重新领取（不丢失）。
    const allClaimed = [...batchA, ...batchB];
    const crashEvent = allClaimed[0]!;
    const crashId = crashEvent.id;
    const originalCrashWorkerId = batchA.some((event) => event.id === crashId)
      ? "poller-a"
      : "poller-b";
    // FORCE RLS：直接 SQL 须带事件自身租户上下文。
    // 确定性：直接写入“已过期”的租约（不依赖真实 sleep）。
    await withTenantContext(crashEvent.tenantId, (client) =>
      client.query(
        "UPDATE outbox_events SET claimed_until = $1 WHERE id = $2",
        [new Date(Date.now() - 60_000).toISOString(), crashId],
      ),
    );
    const recovered = await outbox.recoverExpiredClaims({
      workerId: "poller-recovery",
      leaseMs: 60_000,
      tenantId: DEMO_TENANT_ID,
    });
    expect(recovered).toBeGreaterThanOrEqual(1);
    // Deliberately reclaim with the same worker ID: only attempt_count
    // fencing can distinguish this new claim from the stale in-flight attempt.
    const reclaimed = await outbox.claimBatchAtomic({
      workerId: originalCrashWorkerId,
      leaseMs: 60_000,
      limit: 10,
      tenantId: DEMO_TENANT_ID,
    });
    expect(reclaimed.map((event) => event.id)).toContain(crashId);
    // attempt_count 单调递增：崩溃回收后重新领取 = 至少 2 次尝试。
    const attempts = await withTenantContext(DEMO_TENANT_ID, (client) =>
      client.query(
        "SELECT attempt_count FROM outbox_events WHERE id = $1",
        [crashId],
      ),
    );
    expect(Number(attempts.rows[0]!.attempt_count)).toBeGreaterThanOrEqual(2);

    // Acknowledge the current fencing generation only. The expired crash
    // claim must be acknowledged using the replacement attempt returned above.
    const scopeA = {
      workerId: "poller-a",
      leaseMs: 60_000,
      tenantId: DEMO_TENANT_ID,
    };
    const scopeB = {
      workerId: "poller-b",
      leaseMs: 60_000,
      tenantId: DEMO_TENANT_ID,
    };
    const scopeC = {
      workerId: originalCrashWorkerId,
      leaseMs: 60_000,
      tenantId: DEMO_TENANT_ID,
    };
    const staleScope = originalCrashWorkerId === "poller-a" ? scopeA : scopeB;
    await expect(
      outbox.markPublished(crashEvent, staleScope),
    ).rejects.toThrow("OUTBOX_PUBLISH_LEASE_FENCE_MISMATCH");
    for (const event of batchA.filter((item) => item.id !== crashId)) {
      await outbox.markPublished(event, scopeA);
    }
    for (const event of batchB.filter((item) => item.id !== crashId)) {
      await outbox.markPublished(event, scopeB);
    }
    for (const event of reclaimed) {
      await outbox.markPublished(event, scopeC);
    }
    // Foreign events remain outside this poller's authorization; do not ack them.
    const after = await outbox.claimBatchAtomic({
      workerId: "poller-d",
      leaseMs: 60_000,
      limit: 10,
      tenantId: DEMO_TENANT_ID,
    });
    expect(after.map((event) => event.id)).not.toContain(crashId);
  });

  it("duplicate outbox delivery produces exactly one agent task (NPV2-023)", async () => {
    const repository = new PgAgentTaskRepository(pool, DEMO_TENANT_ID);
    const runtime = new AgentRuntime(
      createAgentContext(store),
      createDefaultTools(),
      createDefaultSkills(),
      { actor: "outbox-worker", repository },
    );
    const scheduler = new AgentScheduler(runtime, DEMO_TENANT_ID, "outbox-test");
    scheduler.addEventRule({
      id: "contract-event",
      eventType: "CONTRACT_EVENT_NPV2023",
      agentType: "EVIDENCE_GAP",
    });
    const eventId = randomUUID();
    // 同一 eventId 重复投递两次（崩溃后重复消费的形态）。
    const first = await scheduler.emit("CONTRACT_EVENT_NPV2023", {}, eventId);
    const second = await scheduler.emit("CONTRACT_EVENT_NPV2023", {}, eventId);
    const all = [...first, ...second].map((task) => task.id);
    expect(new Set(all).size).toBe(1);
  });

  it("scopes reads to the store's tenant", async () => {
    const other = new PgStore(
      pool,
      "00000000-0000-4000-8000-000000000099",
    );
    expect(await other.listWorkPackages()).toEqual([]);
    expect(await other.listClaims()).toEqual([]);
    expect(await other.listRuns()).toEqual([]);
  });

  it("onboards tenants, users, memberships, persons and identity", async () => {
    const platform = new PgPlatformStore(platformPool);
    const slug = `pg-tenant-${Date.now()}`;
    const tenant = await platform.createTenant({
      name: "PG design partner",
      slug,
      defaultTimezone: "Asia/Shanghai",
    });
    const user = await platform.createUser({
      authSubject: `pg-subject-${Date.now()}`,
      displayName: "PG Tenant Admin",
      email: "pg-admin@example.com",
    });
    const membership = await platform.addMembership({
      tenantId: tenant.id,
      userId: user.id,
      roleCodes: ["admin", "finance"],
    });
    expect(membership.roleCodes).toEqual(["admin", "finance"]);
    expect(
      (await platform.listTenants()).some((candidate) => candidate.id === tenant.id),
    ).toBe(true);
    const configured = await platform.updateTenantSettings({
      tenantId: tenant.id,
      settings: { requiredApprovals: ["SETTLEMENT_LOCK"] },
    });
    expect(configured.settings).toEqual({
      requiredApprovals: ["SETTLEMENT_LOCK"],
    });
    expect((await platform.getTenant(tenant.id)).settings).toEqual({
      requiredApprovals: ["SETTLEMENT_LOCK"],
    });
    const memberships = await platform.listMemberships(tenant.id);
    expect(memberships).toHaveLength(1);
    expect(memberships[0]!.userDisplayName).toBe("PG Tenant Admin");
    await expect(
      platform.createTenant({ name: "Duplicate", slug }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const employeeCode = `E-PG-${Date.now()}`;
    const person = await platform.createPerson({
      tenantId: tenant.id,
      employeeCode,
      displayName: "PG Employee",
      userId: user.id,
    });
    expect(person.userId).toBe(user.id);
    const persons = await platform.listPersons(tenant.id);
    expect(persons.some((candidate) => candidate.id === person.id)).toBe(true);
    await expect(
      platform.createPerson({
        tenantId: tenant.id,
        employeeCode,
        displayName: "PG Duplicate",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const secondUser = await platform.createUser({
      authSubject: `pg-subject-2-${Date.now()}`,
      displayName: "PG Employee Login",
    });
    const linked = await platform.linkPersonUser({
      tenantId: tenant.id,
      personId: person.id,
      userId: secondUser.id,
    });
    expect(linked.userId).toBe(secondUser.id);
    await expect(
      platform.createPerson({
        tenantId: tenant.id,
        employeeCode: `${employeeCode}-2`,
        displayName: "PG Second Employee",
        userId: secondUser.id,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const unlinkedPerson = await platform.createPerson({
      tenantId: tenant.id,
      employeeCode: `${employeeCode}-3`,
      displayName: "PG Unlinked Employee",
    });
    await expect(
      platform.linkPersonUser({
        tenantId: tenant.id,
        personId: unlinkedPerson.id,
        userId: secondUser.id,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const identity = await platform.resolveIdentity({
      tenantId: tenant.id,
      userId: secondUser.id,
    });
    expect(identity.personId).toBe(person.id);
    expect(identity.roles).toEqual([]);
    const adminIdentity = await platform.resolveIdentity({
      tenantId: tenant.id,
      userId: user.id,
    });
    expect(adminIdentity.personId).toBeUndefined();
    expect(adminIdentity.roles).toEqual(["admin", "finance"]);

    const orgNode = await platform.createOrgNode({
      tenantId: tenant.id,
      name: "PG Sales",
      nodeType: "DEPARTMENT",
    });
    expect(orgNode.path).toBe("/PG Sales");
    const child = await platform.createOrgNode({
      tenantId: tenant.id,
      name: "PG Enterprise",
      nodeType: "TEAM",
      parentId: orgNode.id,
    });
    expect(child.path).toBe("/PG Sales/PG Enterprise");
    expect(await platform.listOrgNodes(tenant.id)).toHaveLength(2);

    const assignment = await platform.assignPersonOrg({
      tenantId: tenant.id,
      personId: person.id,
      orgNodeId: child.id,
      validFrom: "2026-01-01",
      allocation: "0.5",
    });
    expect(assignment.validFrom).toBe("2026-01-01");
    expect(assignment.allocation).toBe("0.5");
    const assignments = await platform.listOrgAssignments(
      tenant.id,
      person.id,
    );
    expect(assignments).toHaveLength(1);
    expect(assignments[0]!.orgNodeId).toBe(child.id);

    const managed = await platform.setPersonManager({
      tenantId: tenant.id,
      personId: unlinkedPerson.id,
      managerPersonId: person.id,
    });
    expect(managed.managerPersonId).toBe(person.id);
    await expect(
      platform.setPersonManager({
        tenantId: tenant.id,
        personId: person.id,
        managerPersonId: unlinkedPerson.id,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      platform.setPersonManager({
        tenantId: tenant.id,
        personId: person.id,
        managerPersonId: person.id,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const cleared = await platform.setPersonManager({
      tenantId: tenant.id,
      personId: unlinkedPerson.id,
      managerPersonId: null,
    });
    expect(cleared.managerPersonId).toBeUndefined();

    const notice = await platform.createNotice({
      tenantId: tenant.id,
      noticeType: "POLICY",
      title: "PG incentive policy notice",
      bodyRef: "pg-notice-ref",
      effectiveFrom: "2026-01-01T00:00:00Z",
      acknowledgementRequired: true,
    });
    expect((await platform.listNotices(tenant.id)).some((n) => n.id === notice.id)).toBe(true);
    expect((await platform.getNotice(tenant.id, notice.id)).title).toBe(
      "PG incentive policy notice",
    );
    const before = await platform.listAcknowledgements(tenant.id, notice.id);
    expect(before.summary).toMatchObject({
      personCount: 2,
      acknowledgedCount: 0,
      declinedCount: 0,
      pendingCount: 2,
      complete: false,
    });
    await platform.recordAcknowledgement({
      tenantId: tenant.id,
      noticeId: notice.id,
      personId: person.id,
      decision: "ACKNOWLEDGE",
      signatureRef: "pg-signature",
    });
    await platform.recordAcknowledgement({
      tenantId: tenant.id,
      noticeId: notice.id,
      personId: unlinkedPerson.id,
      decision: "DECLINE",
      declineReason: "Metric not agreed",
    });
    const partial = await platform.listAcknowledgements(tenant.id, notice.id);
    expect(partial.summary).toMatchObject({
      acknowledgedCount: 1,
      declinedCount: 1,
      pendingCount: 0,
      complete: false,
    });
    await platform.recordAcknowledgement({
      tenantId: tenant.id,
      noticeId: notice.id,
      personId: unlinkedPerson.id,
      decision: "ACKNOWLEDGE",
    });
    const complete = await platform.listAcknowledgements(tenant.id, notice.id);
    expect(complete.summary).toMatchObject({
      acknowledgedCount: 2,
      declinedCount: 0,
      pendingCount: 0,
      complete: true,
    });
  });

  it("records employee representations and policy consultations", async () => {
    const platform = new PgPlatformStore(platformPool);
    const representation = await platform.createRepresentation({
      tenantId: DEMO_TENANT_ID,
      bodyName: `PG works council ${Date.now()}`,
      bodyType: "WORKS_COUNCIL",
      jurisdiction: "CN",
    });
    expect(
      (await platform.listRepresentations(DEMO_TENANT_ID)).some(
        (candidate) => candidate.id === representation.id,
      ),
    ).toBe(true);

    const consultation = await platform.createConsultation({
      tenantId: DEMO_TENANT_ID,
      policyVersionId: REFERENCE_POLICY_ID,
      representationId: representation.id,
      consultationType: "NEGOTIATION",
      startedAt: "2026-01-01T00:00:00Z",
      outcome: "PENDING",
    });
    expect(consultation.outcome).toBe("PENDING");
    expect(
      (
        await platform.listConsultations(
          DEMO_TENANT_ID,
          REFERENCE_POLICY_ID,
        )
      ).some((candidate) => candidate.id === consultation.id),
    ).toBe(true);

    const concluded = await platform.concludeConsultation({
      tenantId: DEMO_TENANT_ID,
      consultationId: consultation.id,
      endedAt: "2026-01-05T00:00:00Z",
      outcome: "AGREED",
      minutesRef: "pg-minutes",
      feedbackSummary: "Agreed after two sessions",
    });
    expect(concluded.outcome).toBe("AGREED");
    expect(concluded.minutesRef).toBe("pg-minutes");
    await expect(
      platform.concludeConsultation({
        tenantId: DEMO_TENANT_ID,
        consultationId: consultation.id,
        endedAt: "2026-01-06T00:00:00Z",
        outcome: "CLOSED",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("records and approves DPIA documents", async () => {
    const platform = new PgPlatformStore(platformPool);
    const dpia = await platform.createDpia({
      tenantId: DEMO_TENANT_ID,
      assessmentType: "DPIA",
      scope: "PG incentive and evidence processing",
      riskSummary: { automationBias: "human review required" },
    });
    expect(dpia.status).toBe("DRAFT");
    expect(
      (await platform.listDpias(DEMO_TENANT_ID)).some(
        (candidate) => candidate.id === dpia.id,
      ),
    ).toBe(true);
    const approved = await platform.approveDpia({
      tenantId: DEMO_TENANT_ID,
      dpiaId: dpia.id,
      approvedBy: ADJUDICATOR,
    });
    expect(approved.status).toBe("APPROVED");
    expect(approved.approvedBy).toBe(ADJUDICATOR);
    expect(approved.approvedAt).toBeTruthy();
    await expect(
      platform.approveDpia({
        tenantId: DEMO_TENANT_ID,
        dpiaId: dpia.id,
        approvedBy: ADJUDICATOR,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("records and resolves DSAR requests", async () => {
    const platform = new PgPlatformStore(platformPool);
    const dsar = await platform.createDsar({
      tenantId: DEMO_TENANT_ID,
      personId: OWNER,
      requestType: "ACCESS",
      dueAt: "2026-02-01T00:00:00Z",
    });
    expect(dsar.status).toBe("OPEN");
    expect(
      (await platform.listDsars(DEMO_TENANT_ID, OWNER)).some(
        (candidate) => candidate.id === dsar.id,
      ),
    ).toBe(true);
    const resolved = await platform.resolveDsar({
      tenantId: DEMO_TENANT_ID,
      dsarId: dsar.id,
      resolution: "RESOLVED",
      resolutionRef: `PG-DSAR-${Date.now()}`,
    });
    expect(resolved.status).toBe("RESOLVED");
    expect(resolved.resolutionRef).toContain("PG-DSAR");
    await expect(
      platform.resolveDsar({
        tenantId: DEMO_TENANT_ID,
        dsarId: dsar.id,
        resolution: "REJECTED",
        resolutionRef: "PG-DSAR-again",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("records, approves and completes recalculation requests", async () => {
    const workPackageId = await acceptedWorkPackage();
    const { decision } = await confirmedClaim(workPackageId, OWNER);
    await completeGate();
    const run = await store.createCalculationRun({
      cycleId: CYCLE,
      policyVersionId: REFERENCE_POLICY_ID,
      mode: "FORMAL",
      order: {
        id: "pg-recalculation-order",
        grossProfit: "100000",
        currency: "CNY",
      },
      participants: [
        {
          personId: OWNER,
          workPackageId,
          attributionWeight: "1",
          role: "OWNER",
        },
      ],
    });

    const request = await store.createRecalculationRequest({
      targetType: "ATTRIBUTION",
      targetId: decision.id,
      reasonCode: "ATTRIBUTION_ERROR",
      explanation: "Recheck after the evidence correction",
      requestedBy: OWNER,
    });
    expect(request.status).toBe("OPEN");
    expect(
      (
        await store.listRecalculationRequests({ status: "OPEN" })
      ).some((candidate) => candidate.id === request.id),
    ).toBe(true);
    expect((await store.getRecalculationRequest(request.id)).targetId).toBe(
      decision.id,
    );

    const approved = await store.approveRecalculationRequest(
      request.id,
      ADJUDICATOR,
    );
    expect(approved.status).toBe("APPROVED");
    await expect(
      store.approveRecalculationRequest(request.id, ADJUDICATOR),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const completed = await store.completeRecalculationRequest(
      request.id,
      run.id,
    );
    expect(completed.status).toBe("COMPLETED");
    expect(completed.newCalculationRunId).toBe(run.id);

    const rejectedRequest = await store.createRecalculationRequest({
      targetType: "ATTRIBUTION",
      targetId: decision.id,
      reasonCode: "DUPLICATE",
      explanation: "Duplicate request should be rejected",
      requestedBy: OWNER,
    });
    const rejected = await store.rejectRecalculationRequest(
      rejectedRequest.id,
      ADJUDICATOR,
    );
    expect(rejected.status).toBe("REJECTED");
  });

  it("records retention policies and legal holds", async () => {
    const platform = new PgPlatformStore(platformPool);
    const dataCategory = `PG_EVIDENCE_${Date.now()}`;
    const policy = await platform.createRetentionPolicy({
      tenantId: DEMO_TENANT_ID,
      dataCategory,
      retentionMonths: 24,
      legalBasis: "Employment contract",
      legalHold: false,
    });
    expect(policy.legalHold).toBe(false);
    expect(
      (await platform.listRetentionPolicies(DEMO_TENANT_ID)).some(
        (candidate) => candidate.id === policy.id,
      ),
    ).toBe(true);
    await expect(
      platform.createRetentionPolicy({
        tenantId: DEMO_TENANT_ID,
        dataCategory,
        retentionMonths: 12,
        legalBasis: "Duplicate",
        legalHold: false,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const held = await platform.setRetentionLegalHold({
      tenantId: DEMO_TENANT_ID,
      retentionPolicyId: policy.id,
      legalHold: true,
    });
    expect(held.legalHold).toBe(true);
  });

  it("records approval requests with dual decisions", async () => {
    const platform = new PgPlatformStore(platformPool);
    const idempotencyKey = `pg-approval-${Date.now()}`;
    const request = await platform.createApprovalRequest({
      tenantId: DEMO_TENANT_ID,
      actionType: "LEDGER_LOCK",
      targetType: "LEDGER_ENTRY",
      targetId: "00000000-0000-4000-8000-0000000000ab",
      targetVersion: 1,
      requestedByType: "USER",
      requestedById: OWNER,
      riskTier: "T2",
      requiredApprovals: 2,
      payloadHash: "sha256:pg-approval-payload",
      idempotencyKey,
    });
    expect(request.status).toBe("PENDING");

    const replay = await platform.createApprovalRequest({
      tenantId: DEMO_TENANT_ID,
      actionType: "LEDGER_LOCK",
      targetType: "LEDGER_ENTRY",
      targetId: "00000000-0000-4000-8000-0000000000ab",
      targetVersion: 1,
      requestedByType: "USER",
      requestedById: OWNER,
      riskTier: "T2",
      requiredApprovals: 2,
      payloadHash: "sha256:pg-approval-payload",
      idempotencyKey,
    });
    expect(replay.id).toBe(request.id);

    await expect(
      platform.decideApprovalRequest({
        tenantId: DEMO_TENANT_ID,
        requestId: request.id,
        decision: "APPROVE",
        approverPersonId: OWNER,
        payloadHash: "sha256:pg-approval-payload",
        authContext: {},
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await expect(
      platform.decideApprovalRequest({
        tenantId: DEMO_TENANT_ID,
        requestId: request.id,
        decision: "APPROVE",
        approverPersonId: ADJUDICATOR,
        payloadHash: "sha256:wrong",
        authContext: {},
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const first = await platform.decideApprovalRequest({
      tenantId: DEMO_TENANT_ID,
      requestId: request.id,
      decision: "APPROVE",
      approverPersonId: ADJUDICATOR,
      payloadHash: "sha256:pg-approval-payload",
      authContext: { role: "finance" },
    });
    expect(first.status).toBe("PENDING");
    expect(first.approvedCount).toBe(1);

    const second = await platform.decideApprovalRequest({
      tenantId: DEMO_TENANT_ID,
      requestId: request.id,
      decision: "APPROVE",
      approverPersonId: MEMBER,
      payloadHash: "sha256:pg-approval-payload",
      authContext: { role: "finance" },
    });
    expect(second.status).toBe("APPROVED");
    expect(second.approvedCount).toBe(2);
    expect(
      await platform.listApprovalDecisions(DEMO_TENANT_ID, request.id),
    ).toHaveLength(2);

    const consumed = await platform.consumeApprovalRequest({
      tenantId: DEMO_TENANT_ID,
      requestId: request.id,
      consumedBy: ADJUDICATOR,
    });
    expect(consumed.consumedAt).toBeTruthy();
    await expect(
      platform.consumeApprovalRequest({
        tenantId: DEMO_TENANT_ID,
        requestId: request.id,
        consumedBy: ADJUDICATOR,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("enforces budget pool approval, allocation limits and cash gates", async () => {
    const platform = new PgPlatformStore(platformPool);
    const tenant = await platform.createTenant({
      name: "PG budget tenant",
      slug: `pg-budget-${Date.now()}`,
    });
    const tenantStore = new PgStore(pool, tenant.id);
    const cycle = await tenantStore.createEvaluationCycle({
      name: "PG budget cycle",
      cycleType: "MONTHLY",
      startsAt: "2026-01-01T00:00:00.000Z",
      endsAt: "2026-01-31T23:59:59.000Z",
      timezone: "UTC",
    });
    const approver = await platform.createPerson({
      tenantId: tenant.id,
      employeeCode: "B-001",
      displayName: "Budget Approver",
    });
    const budgetPool = await platform.createBudgetPool({
      tenantId: tenant.id,
      cycleId: cycle.id,
      code: "CORE",
      name: "Core pool",
      poolType: "STANDARD",
      currency: "CNY",
      approvedAmount: "10000",
    });
    expect(budgetPool.status).toBe("DRAFT");
    await expect(
      platform.createBudgetAllocation({
        tenantId: tenant.id,
        poolId: budgetPool.id,
        targetType: "WORK_PACKAGE",
        targetId: "00000000-0000-4000-8000-000000000010",
        amount: "1000",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await platform.approveBudgetPool({
      tenantId: tenant.id,
      poolId: budgetPool.id,
      approvedBy: approver.id,
    });
    const allocation = await platform.createBudgetAllocation({
      tenantId: tenant.id,
      poolId: budgetPool.id,
      targetType: "WORK_PACKAGE",
      targetId: "00000000-0000-4000-8000-000000000010",
      amount: "6000",
    });
    expect(allocation.amount).toBe("6000");
    await expect(
      platform.createBudgetAllocation({
        tenantId: tenant.id,
        poolId: budgetPool.id,
        targetType: "WORK_PACKAGE",
        targetId: "00000000-0000-4000-8000-000000000011",
        amount: "5000",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const pooled = await platform.getBudgetPool(tenant.id, budgetPool.id);
    expect(pooled.committedAmount).toBe("6000");
    expect(pooled.allocations).toHaveLength(1);
    await platform.releaseBudgetAllocation({
      tenantId: tenant.id,
      allocationId: allocation.id,
    });
    expect(
      (await platform.getBudgetPool(tenant.id, budgetPool.id))
        .committedAmount,
    ).toBe("0");

    const gate = await platform.createCashGateInput({
      tenantId: tenant.id,
      cycleId: cycle.id,
      asOfDate: "2026-01-15",
      safetyReserveMonths: "3.5",
      thirteenWeekForecastRef: "pg-forecast",
      passesGate: true,
      approvedBy: approver.id,
    });
    expect(gate.passesGate).toBe(true);
    await expect(
      platform.createCashGateInput({
        tenantId: tenant.id,
        cycleId: cycle.id,
        asOfDate: "2026-01-15",
        safetyReserveMonths: "4",
        thirteenWeekForecastRef: "pg-forecast-2",
        passesGate: false,
        approvedBy: approver.id,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      await platform.listCashGateInputs(tenant.id, cycle.id),
    ).toHaveLength(1);

    const fact = await platform.createFinancialFact({
      tenantId: tenant.id,
      sourceSystem: "ERP",
      sourceRecordId: "INV-1",
      factType: "INVOICE_AMOUNT",
      amount: "12000",
      currency: "CNY",
      qualityStatus: "UNVERIFIED",
      payload: { invoice: "INV-1" },
    });
    const factReplay = await platform.createFinancialFact({
      tenantId: tenant.id,
      sourceSystem: "ERP",
      sourceRecordId: "INV-1",
      factType: "INVOICE_AMOUNT",
      amount: "13000",
      currency: "CNY",
      qualityStatus: "VALID",
      payload: { invoice: "INV-1", corrected: true },
    });
    expect(factReplay.id).toBe(fact.id);
    expect(factReplay.amount).toBe("13000");
    expect(
      await platform.listFinancialFacts(tenant.id, {
        factType: "INVOICE_AMOUNT",
      }),
    ).toHaveLength(1);
  });

  it("records rule change orders, policy test cases and notice links", async () => {
    const platform = new PgPlatformStore(platformPool);
    const order = await platform.createRuleChangeOrder({
      tenantId: DEMO_TENANT_ID,
      policyCode: "GENERIC_CONTRIBUTION_V1",
      toPolicyVersionId: REFERENCE_POLICY_ID,
      changeType: "POOL_RATE",
      reason: "PG rule change approval",
      impactSimulation: { affectedPeople: 2 },
      effectiveFrom: "2026-11-01T00:00:00Z",
      requestedBy: OWNER,
    });
    expect(order.status).toBe("DRAFT");
    await expect(
      platform.approveRuleChangeOrder({
        tenantId: DEMO_TENANT_ID,
        orderId: order.id,
        approvedBy: OWNER,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const approved = await platform.approveRuleChangeOrder({
      tenantId: DEMO_TENANT_ID,
      orderId: order.id,
      approvedBy: ADJUDICATOR,
    });
    expect(approved.status).toBe("APPROVED");
    const publicized = await platform.publicizeRuleChangeOrder({
      tenantId: DEMO_TENANT_ID,
      orderId: order.id,
    });
    expect(publicized.status).toBe("PUBLICIZED");

    const caseCode = `PG-CASE-${Date.now()}`;
    const testCase = await platform.createPolicyTestCase({
      tenantId: DEMO_TENANT_ID,
      policyVersionId: REFERENCE_POLICY_ID,
      caseCode,
      input: { grossProfit: "100000" },
      expectedOutput: { roundedAmount: "5000" },
      category: "NORMAL",
    });
    expect(testCase.status).toBe("ACTIVE");
    const loadedCase = await platform.getPolicyTestCase(
      DEMO_TENANT_ID,
      testCase.id,
    );
    expect(loadedCase.caseCode).toBe(caseCode);
    expect(loadedCase.expectedOutput).toEqual({ roundedAmount: "5000" });
    const recordedRun = await platform.recordPolicyTestCaseRun({
      tenantId: DEMO_TENANT_ID,
      testCaseId: testCase.id,
      passed: true,
      resultHash: "sha256:test-case-run",
    });
    expect(recordedRun.lastRunPassed).toBe(true);
    expect(recordedRun.lastRunAt).toBeTruthy();
    expect(recordedRun.lastRunResultHash).toBe("sha256:test-case-run");
    const testRun = await platform.recordPolicyTestRun({
      tenantId: DEMO_TENANT_ID,
      policyVersionId: REFERENCE_POLICY_ID,
      total: 1,
      passedCount: 1,
      failedCount: 0,
      retiredCount: 0,
      passed: true,
      resultsHash: "sha256:test-suite",
      results: [],
    });
    expect(testRun.passed).toBe(true);
    const testRuns = await platform.listPolicyTestRuns(
      DEMO_TENANT_ID,
      REFERENCE_POLICY_ID,
    );
    expect(
      testRuns.some((candidate) => candidate.id === testRun.id),
    ).toBe(true);
    await expect(
      platform.createPolicyTestCase({
        tenantId: DEMO_TENANT_ID,
        policyVersionId: REFERENCE_POLICY_ID,
        caseCode,
        input: {},
        expectedOutput: {},
        category: "BOUNDARY",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const retired = await platform.retirePolicyTestCase({
      tenantId: DEMO_TENANT_ID,
      testCaseId: testCase.id,
    });
    expect(retired.status).toBe("RETIRED");

    const notice = await platform.createNotice({
      tenantId: DEMO_TENANT_ID,
      noticeType: "POLICY",
      title: `PG policy notice ${Date.now()}`,
      bodyRef: "pg-policy-notice",
      effectiveFrom: "2026-11-01T00:00:00Z",
      acknowledgementRequired: false,
    });
    const link = await platform.createPolicyNotice({
      tenantId: DEMO_TENANT_ID,
      policyVersionId: REFERENCE_POLICY_ID,
      noticeId: notice.id,
      audience: { group: "all" },
    });
    expect(link.noticeId).toBe(notice.id);
    await expect(
      platform.createPolicyNotice({
        tenantId: DEMO_TENANT_ID,
        policyVersionId: REFERENCE_POLICY_ID,
        noticeId: notice.id,
        audience: {},
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      (
        await platform.listPolicyNotices(
          DEMO_TENANT_ID,
          REFERENCE_POLICY_ID,
        )
      ).some((candidate) => candidate.id === link.id),
    ).toBe(true);

    const metricCode = `PG_METRIC_${Date.now()}`;
    const metric = await platform.createMetricDefinition({
      tenantId: DEMO_TENANT_ID,
      code: metricCode,
      version: 1,
      name: "PG metric",
      dataType: "DECIMAL",
      sourceContract: { source: "ERP" },
      effectiveFrom: "2026-01-01",
    });
    expect(metric.active).toBe(true);
    await expect(
      platform.createMetricDefinition({
        tenantId: DEMO_TENANT_ID,
        code: metricCode,
        version: 1,
        name: "Duplicate",
        dataType: "DECIMAL",
        sourceContract: {},
        effectiveFrom: "2026-01-01",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const retiredMetric = await platform.retireMetricDefinition({
      tenantId: DEMO_TENANT_ID,
      metricId: metric.id,
    });
    expect(retiredMetric.active).toBe(false);
  });

  it("records deliverables and acceptance evidence", async () => {
    const platform = new PgPlatformStore(platformPool);
    const workPackageId = await acceptedWorkPackage();
    const deliverable = await platform.createDeliverable({
      tenantId: DEMO_TENANT_ID,
      workPackageId,
      title: "PG acceptance certificate",
      deliverableType: "DOCUMENT",
      ownerPersonId: OWNER,
    });
    expect(deliverable.status).toBe("DRAFT");
    await expect(
      platform.recordDeliverableAcceptance({
        tenantId: DEMO_TENANT_ID,
        deliverableId: deliverable.id,
        decision: "ACCEPT",
        reviewerPersonId: MEMBER,
        criteriaResults: {},
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const submitted = await platform.submitDeliverable({
      tenantId: DEMO_TENANT_ID,
      deliverableId: deliverable.id,
      artifactRef: "pg://acceptance-certificate",
    });
    expect(submitted.status).toBe("SUBMITTED");
    await expect(
      platform.recordDeliverableAcceptance({
        tenantId: DEMO_TENANT_ID,
        deliverableId: deliverable.id,
        decision: "ACCEPT",
        reviewerPersonId: OWNER,
        criteriaResults: {},
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const acceptance = await platform.recordDeliverableAcceptance({
      tenantId: DEMO_TENANT_ID,
      deliverableId: deliverable.id,
      decision: "ACCEPT",
      reviewerPersonId: MEMBER,
      criteriaResults: { complete: true },
      comments: "Accepted",
    });
    expect(acceptance.decision).toBe("ACCEPT");
    expect(
      await platform.listDeliverableAcceptances(
        DEMO_TENANT_ID,
        deliverable.id,
      ),
    ).toHaveLength(1);
  });

  it("records AI suggestions, model evaluations and workflow runs", async () => {
    const platform = new PgPlatformStore(platformPool);
    const runtime = new AgentRuntime(
      createAgentContext(store),
      createDefaultTools(),
      createDefaultSkills(),
      {
        requireApprovalAtOrAbove: "T3",
        actor: "api",
        repository: new PgAgentTaskRepository(pool, DEMO_TENANT_ID),
      },
    );
    const task = await runtime.enqueue({
      tenantId: DEMO_TENANT_ID,
      agentType: "EVIDENCE_GAP",
      triggerType: "MANUAL",
      idempotencyKey: `pg-ai-log-${Date.now()}`,
    });

    const suggestion = await platform.createAiSuggestion({
      tenantId: DEMO_TENANT_ID,
      agentTaskId: task.id,
      targetType: "EVALUATION_DRAFT",
      suggestionType: "EVIDENCE_SUMMARY",
      modelProvider: "anthropic",
      modelName: "claude",
      promptVersion: "v1",
      inputHash: "sha256:pg-input",
      outputJson: { summary: "PG gaps" },
      validationStatus: "VALID",
    });
    expect(suggestion.acceptedAt).toBeUndefined();
    const accepted = await platform.acceptAiSuggestion({
      tenantId: DEMO_TENANT_ID,
      suggestionId: suggestion.id,
      acceptedBy: ADJUDICATOR,
    });
    expect(accepted.acceptedAt).toBeTruthy();
    await expect(
      platform.acceptAiSuggestion({
        tenantId: DEMO_TENANT_ID,
        suggestionId: suggestion.id,
        acceptedBy: ADJUDICATOR,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const evaluation = await platform.createModelEvaluationRun({
      tenantId: DEMO_TENANT_ID,
      evaluationType: "IRR",
      modelProvider: "anthropic",
      modelName: "claude",
      promptVersion: "v1",
      datasetRef: "pg-gold-set",
      sampleSize: 50,
      metrics: { kappa: 0.8 },
      subgroupMetrics: {},
      passed: true,
      blockers: [],
    });
    expect(
      (
        await platform.listModelEvaluationRuns(DEMO_TENANT_ID, {
          passed: true,
        })
      ).some((candidate) => candidate.id === evaluation.id),
    ).toBe(true);
    expect(
      (await platform.getModelEvaluationRun(DEMO_TENANT_ID, evaluation.id))
        .sampleSize,
    ).toBe(50);

    const prompt = await platform.createModelPrompt({
      tenantId: DEMO_TENANT_ID,
      promptCode: "PG_EVIDENCE_SUMMARY",
      version: 1,
      purpose: "EVIDENCE_SUMMARY",
      modelProvider: "anthropic",
      modelName: "claude",
      template: "Summarize evidence without scoring.",
    });
    expect(prompt.status).toBe("DRAFT");
    expect(prompt.templateHash).toMatch(/^sha256:/);
    const activatedPrompt = await platform.activateModelPrompt({
      tenantId: DEMO_TENANT_ID,
      promptId: prompt.id,
      evaluationRunId: evaluation.id,
    });
    expect(activatedPrompt.status).toBe("ACTIVE");
    expect(activatedPrompt.evaluationRunId).toBe(evaluation.id);
    const linkedSuggestion = await platform.createAiSuggestion({
      tenantId: DEMO_TENANT_ID,
      agentTaskId: task.id,
      targetType: "CALCULATION_RUN",
      suggestionType: "EVIDENCE_SUMMARY",
      modelProvider: "anthropic",
      modelName: "claude",
      modelPromptId: prompt.id,
      promptVersion: "v1",
      inputHash: "pg-link-hash",
      outputJson: { summary: "Evidence summary" },
      validationStatus: "VALID",
    });
    expect(linkedSuggestion.modelPromptId).toBe(prompt.id);
    const scoreProposal = await platform.createAiScoreProposal({
      tenantId: DEMO_TENANT_ID,
      cycleId: CYCLE,
      personId: OWNER,
      evaluationRunId: evaluation.id,
      modelPromptId: prompt.id,
      modelProvider: "anthropic",
      modelName: "claude",
      promptVersion: "v1",
      dimensions: ["QUALITY"],
      scores: { QUALITY: 4.5 },
      overallScore: 4.5,
      confidence: 0.9,
      rationale: "Two valid evidence items",
      evidenceRefs: ["pg-score-e1"],
      evidenceSnapshotHash: "sha256:pg-score",
      gateMetrics: { kappa: 0.8 },
      riskTier: "HIGH",
      requestedBy: OWNER,
    });
    expect(scoreProposal.status).toBe("PENDING");
    expect(scoreProposal.secondReviewRequired).toBe(true);
    const decidedScore = await platform.decideAiScoreProposal({
      tenantId: DEMO_TENANT_ID,
      proposalId: scoreProposal.id,
      decision: "ACCEPT",
      decidedBy: ADJUDICATOR,
      note: "Reviewed",
      independentScores: { QUALITY: 4.5 },
      reviewStartedAt: new Date(Date.now() - 60_000).toISOString(),
      reviewDurationSeconds: 60,
      evidenceOpened: 1,
      override: false,
      blindReview: true,
      auditSample: false,
      secondReviewerPersonId: MEMBER,
      secondIndependentScores: { QUALITY: 4.5 },
      secondIndependentRationale: "Second reviewer agrees",
      secondReviewStartedAt: new Date(Date.now() - 30_000).toISOString(),
      secondEvidenceOpened: 1,
      secondReviewOutcome: "AGREE",
      secondReviewAgreementRate: 1,
    });
    expect(decidedScore.status).toBe("ACCEPTED");
    expect(decidedScore.auditSample).toBe(false);
    expect(decidedScore.secondReviewerPersonId).toBe(MEMBER);
    expect(decidedScore.secondReviewOutcome).toBe("AGREE");
    expect(
      (
        await platform.listAiScoreProposals(DEMO_TENANT_ID, {
          personId: OWNER,
          cycleId: CYCLE,
          status: "ACCEPTED",
        })
      ).map((candidate) => candidate.id),
    ).toContain(scoreProposal.id);
    expect(
      (
        await platform.listModelPrompts(DEMO_TENANT_ID, {
          promptCode: "PG_EVIDENCE_SUMMARY",
          status: "ACTIVE",
        })
      ).map((candidate) => candidate.id),
    ).toEqual([prompt.id]);
    const retiredPrompt = await platform.retireModelPrompt({
      tenantId: DEMO_TENANT_ID,
      promptId: prompt.id,
    });
    expect(retiredPrompt.status).toBe("RETIRED");

    const workflow = await platform.createWorkflowRun({
      tenantId: DEMO_TENANT_ID,
      agentTaskId: task.id,
      workflowName: "evidence-gap",
      workflowVersion: "v1",
      status: "RUNNING",
      currentStep: "COLLECT",
      state: { examined: 2 },
    });
    const finished = await platform.finishWorkflowRun({
      tenantId: DEMO_TENANT_ID,
      workflowRunId: workflow.id,
      status: "COMPLETED",
      currentStep: "VERIFY",
    });
    expect(finished.finishedAt).toBeTruthy();
    await expect(
      platform.finishWorkflowRun({
        tenantId: DEMO_TENANT_ID,
        workflowRunId: workflow.id,
        status: "COMPLETED",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      (await platform.listWorkflowRuns(DEMO_TENANT_ID, task.id)).some(
        (candidate) => candidate.id === workflow.id,
      ),
    ).toBe(true);
  });

  it("records integration connections, sync runs, identities and webhooks", async () => {
    const platform = new PgPlatformStore(platformPool);
    const connection = await platform.createIntegrationConnection({
      tenantId: DEMO_TENANT_ID,
      provider: "hubspot",
      connectionName: `PG CRM ${Date.now()}`,
      credentialRef: "vault://pg-crm",
      config: { region: "cn" },
    });
    expect(connection.status).toBe("ACTIVE");

    const mapping = await platform.createIntegrationMapping({
      tenantId: DEMO_TENANT_ID,
      connectionId: connection.id,
      name: "pg-orders",
      mappingType: "CSV",
      sourceSystem: "pg-crm",
      targetType: "EVIDENCE",
      fieldMap: { order_id: "sourceRecordId" },
      config: { pageSize: 50 },
      version: 1,
    });
    expect(mapping.status).toBe("ACTIVE");
    await expect(
      platform.createIntegrationMapping({
        tenantId: DEMO_TENANT_ID,
        connectionId: connection.id,
        name: "pg-orders",
        mappingType: "CSV",
        sourceSystem: "pg-crm",
        targetType: "EVIDENCE",
        fieldMap: { order_id: "sourceRecordId" },
        config: {},
        version: 2,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      (
        await platform.listIntegrationMappings(
          DEMO_TENANT_ID,
          connection.id,
        )
      ).map((candidate) => candidate.id),
    ).toEqual([mapping.id]);
    const retiredMapping = await platform.retireIntegrationMapping({
      tenantId: DEMO_TENANT_ID,
      mappingId: mapping.id,
    });
    expect(retiredMapping.status).toBe("RETIRED");

    const schedule = await platform.createSyncSchedule({
      tenantId: DEMO_TENANT_ID,
      connectionId: connection.id,
      name: "pg-hourly",
      intervalMinutes: 60,
      startAt: "2020-01-01T00:00:00Z",
    });
    expect(schedule.enabled).toBe(true);
    const claimed = await platform.claimDueSyncSchedules({
      tenantId: DEMO_TENANT_ID,
      limit: 10,
      now: "2026-01-01T00:00:00Z",
    });
    expect(claimed.map((candidate) => candidate.id)).toEqual([
      schedule.id,
    ]);
    await platform.setSyncScheduleEnabled({
      tenantId: DEMO_TENANT_ID,
      scheduleId: schedule.id,
      enabled: false,
    });
    expect(
      await platform.claimDueSyncSchedules({
        tenantId: DEMO_TENANT_ID,
        limit: 10,
        now: "2026-02-01T00:00:00Z",
      }),
    ).toHaveLength(0);

    const run = await platform.createSyncRun({
      tenantId: DEMO_TENANT_ID,
      connectionId: connection.id,
      status: "RUNNING",
    });
    const finished = await platform.finishSyncRun({
      tenantId: DEMO_TENANT_ID,
      syncRunId: run.id,
      status: "COMPLETED",
      recordsSeen: 10,
      recordsUpserted: 8,
      cursorAfter: { page: 2 },
    });
    expect(finished.recordsUpserted).toBe(8);
    expect(finished.finishedAt).toBeTruthy();
    await expect(
      platform.finishSyncRun({
        tenantId: DEMO_TENANT_ID,
        syncRunId: run.id,
        status: "COMPLETED",
        recordsSeen: 0,
        recordsUpserted: 0,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      (await platform.getIntegrationConnection(DEMO_TENANT_ID, connection.id))
        .lastSyncAt,
    ).toBeTruthy();

    const externalId = `pg-contact-${Date.now()}`;
    const identity = await platform.upsertExternalIdentity({
      tenantId: DEMO_TENANT_ID,
      sourceSystem: "hubspot",
      externalId,
      personId: OWNER,
      objectType: "PERSON",
    });
    expect(identity.personId).toBe(OWNER);
    const replay = await platform.upsertExternalIdentity({
      tenantId: DEMO_TENANT_ID,
      sourceSystem: "hubspot",
      externalId,
      objectType: "PERSON",
    });
    expect(replay.id).toBe(identity.id);

    const messageId = `pg-msg-${Date.now()}`;
    const webhook = await platform.receiveWebhook({
      tenantId: DEMO_TENANT_ID,
      sourceSystem: "hubspot",
      messageId,
      payloadHash: "sha256:pg-webhook",
    });
    expect(webhook.status).toBe("RECEIVED");
    const webhookReplay = await platform.receiveWebhook({
      tenantId: DEMO_TENANT_ID,
      sourceSystem: "hubspot",
      messageId,
      payloadHash: "sha256:pg-webhook",
    });
    expect(webhookReplay.id).toBe(webhook.id);
    const processed = await platform.processWebhook({
      tenantId: DEMO_TENANT_ID,
      webhookId: webhook.id,
      status: "PROCESSED",
    });
    expect(processed.processedAt).toBeTruthy();
    await expect(
      platform.processWebhook({
        tenantId: DEMO_TENANT_ID,
        webhookId: webhook.id,
        status: "FAILED",
        errorCode: "DUPLICATE",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const consumerName = `pg-worker-${Date.now()}`;
    const inboxMessage = await platform.receiveInboxMessage({
      tenantId: DEMO_TENANT_ID,
      consumerName,
      messageId: "inbox-1",
    });
    const inboxReplay = await platform.receiveInboxMessage({
      tenantId: DEMO_TENANT_ID,
      consumerName,
      messageId: "inbox-1",
    });
    expect(inboxReplay.id).toBe(inboxMessage.id);
    const processedInbox = await platform.processInboxMessage({
      tenantId: DEMO_TENANT_ID,
      inboxMessageId: inboxMessage.id,
      status: "PROCESSED",
    });
    expect(processedInbox.processedAt).toBeTruthy();
    await expect(
      platform.processInboxMessage({
        tenantId: DEMO_TENANT_ID,
        inboxMessageId: inboxMessage.id,
        status: "FAILED",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      (
        await platform.listInboxMessages(DEMO_TENANT_ID, {
          consumerName,
        })
      ).length,
    ).toBe(1);
  });

  it("appends a linked ledger adjustment", async () => {
    const workPackageId = await acceptedWorkPackage();
    await confirmedClaim(workPackageId, OWNER);
    await confirmedClaim(workPackageId, MEMBER);
    await completeGate();
    const run = await store.createCalculationRun({
      cycleId: CYCLE,
      policyVersionId: REFERENCE_POLICY_ID,
      mode: "FORMAL",
      order: {
        id: "pg-adjustment-order",
        grossProfit: "100000",
        currency: "CNY",
      },
      participants: [
        {
          personId: OWNER,
          workPackageId,
          attributionWeight: "0.6",
          role: "OWNER",
        },
        {
          personId: MEMBER,
          workPackageId,
          attributionWeight: "0.4",
          role: "CONTRIBUTOR",
        },
      ],
    });
    await store.recordConfirmation({
      personId: OWNER,
      targetType: "CALCULATION",
      targetId: run.id,
      decision: "CONFIRMED",
    });
    await store.recordConfirmation({
      personId: MEMBER,
      targetType: "CALCULATION",
      targetId: run.id,
      decision: "CONFIRMED",
    });
    await store.approveRun(run.id);
    await store.lockRun(run.id, "LOCK_CALCULATION");

    const original = (await store.listLedger()).find(
      (entry) =>
        entry.personId === OWNER && entry.entryType === "INCENTIVE",
    );
    expect(original).toBeTruthy();
    const idempotencyKey = `pg-adjustment-${original!.id}`;
    const adjusted = await store.adjustLedgerEntry(original!.id, {
      amount: "-1000",
      reasonCode: "EVIDENCE_CORRECTION",
      explanation: "Corrected after evidence review",
      approvedBy: ADJUDICATOR,
      idempotencyKey,
    });
    expect(adjusted.entry.entryType).toBe("ADJUSTMENT");
    // Clawback recoveries must be typed RECOVERY, otherwise payslips label them
    // as plain adjustments and RECOVERY priority/type caps never bind.
    const memberEntry = (await store.listLedger()).find(
      (entry) =>
        entry.personId === MEMBER && entry.entryType === "INCENTIVE",
    );
    const recovery = await store.adjustLedgerEntry(memberEntry!.id, {
      amount: "-200",
      reasonCode: "CLAWBACK_RECOVERY",
      explanation: "Clawback case pg-test",
      approvedBy: ADJUDICATOR,
      idempotencyKey: `pg-recovery-adjustment-${memberEntry!.id}`,
      entryType: "RECOVERY",
    });
    expect(recovery.entry.entryType).toBe("RECOVERY");
    expect(adjusted.entry.status).toBe("LOCKED");
    expect(adjusted.entry.sourceEntryId).toBe(original!.id);
    expect(adjusted.record.originalLedgerId).toBe(original!.id);
    const replay = await store.adjustLedgerEntry(original!.id, {
      amount: "-1000",
      reasonCode: "EVIDENCE_CORRECTION",
      explanation: "Corrected after evidence review",
      approvedBy: ADJUDICATOR,
      idempotencyKey,
    });
    expect(replay.entry.id).toBe(adjusted.entry.id);
    expect(
      (await store.listAdjustmentRecords()).some(
        (record) => record.adjustmentLedgerId === adjusted.entry.id,
      ),
    ).toBe(true);
  });

  it("scopes governance records by tenant", async () => {
    const platform = new PgPlatformStore(platformPool);
    const tenantA = await platform.createTenant({
      name: "Isolation A",
      slug: `isolation-a-${Date.now()}`,
    });
    const tenantB = await platform.createTenant({
      name: "Isolation B",
      slug: `isolation-b-${Date.now()}`,
    });
    const personA = await platform.createPerson({
      tenantId: tenantA.id,
      employeeCode: "ISO-A1",
      displayName: "Isolation Person A",
    });
    const noticeA = await platform.createNotice({
      tenantId: tenantA.id,
      noticeType: "POLICY",
      title: "Isolation notice",
      bodyRef: "isolation-notice",
      effectiveFrom: "2026-01-01T00:00:00Z",
      acknowledgementRequired: false,
    });
    const approvalA = await platform.createApprovalRequest({
      tenantId: tenantA.id,
      actionType: "SETTLEMENT_LOCK",
      targetType: "SETTLEMENT_BATCH",
      targetId: personA.id,
      targetVersion: 1,
      requestedByType: "USER",
      requestedById: personA.id,
      riskTier: "T2",
      requiredApprovals: 1,
      payloadHash: "sha256:isolation",
      idempotencyKey: `isolation-${Date.now()}`,
    });
    const connectionA = await platform.createIntegrationConnection({
      tenantId: tenantA.id,
      provider: "isolation",
      connectionName: "Isolation connection",
      credentialRef: "vault://isolation",
      config: {},
    });
    await platform.receiveWebhook({
      tenantId: tenantA.id,
      sourceSystem: "isolation",
      messageId: "isolation-message",
      payloadHash: "sha256:isolation-webhook",
    });
    await platform.receiveInboxMessage({
      tenantId: tenantA.id,
      consumerName: "isolation",
      messageId: "isolation-inbox",
    });
    await platform.upsertExternalIdentity({
      tenantId: tenantA.id,
      sourceSystem: "isolation",
      externalId: "isolation-external",
      personId: personA.id,
      objectType: "PERSON",
    });

    expect(
      (await platform.listNotices(tenantA.id)).some(
        (notice) => notice.id === noticeA.id,
      ),
    ).toBe(true);
    expect(await platform.listNotices(tenantB.id)).toEqual([]);
    await expect(
      platform.getNotice(tenantB.id, noticeA.id),
    ).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });

    expect(await platform.listApprovalRequests(tenantB.id)).toEqual([]);
    await expect(
      platform.getApprovalRequest(tenantB.id, approvalA.id),
    ).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });

    expect(await platform.listIntegrationConnections(tenantB.id)).toEqual(
      [],
    );
    await expect(
      platform.getIntegrationConnection(tenantB.id, connectionA.id),
    ).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });

    expect(await platform.listWebhooks(tenantB.id)).toEqual([]);
    expect(await platform.listInboxMessages(tenantB.id)).toEqual([]);
    expect(await platform.listExternalIdentities(tenantB.id)).toEqual([]);
  });

  it("records applied migrations", async () => {
    const { rows } = await pool.query(
      "SELECT count(*)::int AS count FROM schema_migrations",
    );
    expect(rows[0]?.count).toBeGreaterThanOrEqual(12);
  });

  it("tracks equity vesting and exercises", async () => {
    const platform = new PgPlatformStore(platformPool);
    await expect(
      platform.createEquityGrant({
        tenantId: DEMO_TENANT_ID,
        personId: OWNER,
        grantCode: `PG-EQ-MISSING-ENTITY-${Date.now()}`,
        grantType: "OPTION",
        totalUnits: "1000",
        strikePrice: "1",
        currency: "CNY",
        grantDate: "2025-01-01T00:00:00Z",
        vestingStart: "2025-01-01T00:00:00Z",
        cliffMonths: 0,
        vestingMonths: 12,
      } as never),
    ).rejects.toThrow("EQUITY_GRANT_LEGAL_ENTITY_REQUIRED");

    const grant = await platform.createEquityGrant({
      tenantId: DEMO_TENANT_ID,
      personId: OWNER,
      legalEntityRef: "ANARI_PG_TEST_ENTITY",
      grantCode: `PG-EQ-${Date.now()}`,
      grantType: "OPTION",
      totalUnits: "10000",
      strikePrice: "1.234567",
      currency: "CNY",
      grantDate: "2025-01-01T00:00:00Z",
      vestingStart: "2025-01-01T00:00:00Z",
      cliffMonths: 12,
      vestingMonths: 48,
    });
    const rsuGrant = await platform.createEquityGrant({
      tenantId: DEMO_TENANT_ID,
      personId: OWNER,
      legalEntityRef: "ANARI_PG_TEST_ENTITY",
      grantCode: `PG-RSU-ZERO-CASH-${Date.now()}`,
      grantType: "RSU",
      totalUnits: "100",
      strikePrice: "1",
      currency: "CNY",
      grantDate: "2025-01-01T00:00:00Z",
      vestingStart: "2025-01-01T00:00:00Z",
      cliffMonths: 0,
      vestingMonths: 12,
    });
    await expect(
      platform.createEquityExercise({
        tenantId: DEMO_TENANT_ID,
        grantId: rsuGrant.id,
        units: "1",
        requestedBy: OWNER,
      }),
    ).rejects.toThrow("EQ_EXERCISE_OPTION_ONLY");
    await expect(
      withTenantContext(DEMO_TENANT_ID, (client) =>
        client.query(
          `INSERT INTO equity_exercises
             (tenant_id, grant_id, person_id, units, strike_price, total_cost,
              currency, status, requested_by, version)
           SELECT tenant_id, id, person_id, '1', strike_price, '1',
                  currency, 'PENDING', $3, 1
             FROM equity_grants WHERE tenant_id=$1 AND id=$2`,
          [DEMO_TENANT_ID, rsuGrant.id, OWNER],
        ),
      ),
    ).rejects.toThrow(/EQ_EXERCISE_OPTION_ONLY/);

    const zeroStrikeGrant = await platform.createEquityGrant({
      tenantId: DEMO_TENANT_ID,
      personId: OWNER,
      legalEntityRef: "ANARI_PG_TEST_ENTITY",
      grantCode: `PG-ZERO-STRIKE-${Date.now()}`,
      grantType: "OPTION",
      totalUnits: "100",
      strikePrice: "0",
      currency: "CNY",
      grantDate: "2025-01-01T00:00:00Z",
      vestingStart: "2025-01-01T00:00:00Z",
      cliffMonths: 0,
      vestingMonths: 12,
    });
    const freeOptionExercise = await platform.createEquityExercise({
      tenantId: DEMO_TENANT_ID,
      grantId: zeroStrikeGrant.id,
      units: "1",
      requestedBy: OWNER,
    });
    expect(freeOptionExercise.totalCost).toBe("0");
    await expect(
      withTenantContext(DEMO_TENANT_ID, (client) =>
        client.query(
          `INSERT INTO equity_exercises
             (tenant_id, grant_id, person_id, units, strike_price, total_cost,
              currency, status, requested_by, settled_by, settled_at, version)
           SELECT tenant_id, id, person_id, '1', strike_price, '0',
                  currency, 'SETTLED', $3, $4, now(), 1
             FROM equity_grants WHERE tenant_id=$1 AND id=$2`,
          [DEMO_TENANT_ID, zeroStrikeGrant.id, OWNER, MEMBER],
        ),
      ),
    ).rejects.toThrow(/EQUITY_EXERCISE_INITIAL_STATE_INVALID/);
    await platform.approveEquityExercise({
      tenantId: DEMO_TENANT_ID,
      exerciseId: freeOptionExercise.id,
      approvedBy: ADJUDICATOR,
    });
    const freeIssuedAt = new Date().toISOString();
    const freeEvidenceFields = {
      tenantId: DEMO_TENANT_ID,
      exerciseId: freeOptionExercise.id,
      personId: freeOptionExercise.personId,
      units: "1",
      legalEntityRef: "ANARI_PG_TEST_ENTITY",
      registrySystem: "ANARI_PG_CAP_TABLE",
      registryReference: `PG-FREE-CERT-${freeOptionExercise.id}`,
      artifactRef: `vault://equity/${DEMO_TENANT_ID}/${freeOptionExercise.id}/certificate.pdf`,
      artifactSha256: "d".repeat(64),
      artifactVersion: "test-fs-version-d",
      artifactSizeBytes: 64,
      artifactVerifiedAt: "2026-12-04T00:00:00.000Z",
      artifactVerificationMethod: "VAULT_MOUNT_SHA256_V1" as const,
      issuedAt: freeIssuedAt,
      verifiedBy: MEMBER,
    };
    const freeEvidenceHmac = computeEquityArtifactAttestationHmac(TEST_EQUITY_ARTIFACT_KEY, freeEvidenceFields);
    const foreignPathFields = {
      ...freeEvidenceFields,
      artifactRef: `vault://equity/00000000-0000-4000-8000-000000000099/${freeOptionExercise.id}/certificate.pdf`,
    };
    const foreignPathHmac = computeEquityArtifactAttestationHmac(TEST_EQUITY_ARTIFACT_KEY, foreignPathFields);
    await expect(withTenantContext(DEMO_TENANT_ID, (client) => client.query(
      `INSERT INTO equity_exercise_delivery_evidence
        (tenant_id,exercise_id,person_id,units,legal_entity_ref,registry_system,registry_reference,
         artifact_ref,artifact_sha256,artifact_version,artifact_size_bytes,artifact_verified_at,
         artifact_verification_method,artifact_attestation_hmac,issued_at,verified_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [DEMO_TENANT_ID, freeOptionExercise.id, freeOptionExercise.personId, "1", "ANARI_PG_TEST_ENTITY",
       "ANARI_PG_CAP_TABLE", `FOREIGN-PATH-${freeOptionExercise.id}`, foreignPathFields.artifactRef,
       foreignPathFields.artifactSha256, foreignPathFields.artifactVersion, foreignPathFields.artifactSizeBytes,
       foreignPathFields.artifactVerifiedAt, foreignPathFields.artifactVerificationMethod, foreignPathHmac,
       foreignPathFields.issuedAt, foreignPathFields.verifiedBy],
    ))).rejects.toMatchObject({ code: "23514" });
    await platform.createEquityExerciseDeliveryEvidence({
      tenantId: DEMO_TENANT_ID,
      exerciseId: freeOptionExercise.id,
      units: freeEvidenceFields.units,
      registrySystem: freeEvidenceFields.registrySystem,
      registryReference: freeEvidenceFields.registryReference,
      artifactRef: freeEvidenceFields.artifactRef,
      artifactSha256: freeEvidenceFields.artifactSha256,
      artifactVersion: freeEvidenceFields.artifactVersion,
      artifactSizeBytes: freeEvidenceFields.artifactSizeBytes,
      artifactVerifiedAt: freeEvidenceFields.artifactVerifiedAt,
      artifactVerificationMethod: freeEvidenceFields.artifactVerificationMethod,
      artifactAttestationHmac: freeEvidenceHmac,
      issuedAt: freeEvidenceFields.issuedAt,
      verifiedBy: freeEvidenceFields.verifiedBy,
    });
    const freeDeliveryRead = await platform.getEquityExerciseDeliveryEvidence(
      DEMO_TENANT_ID,
      freeOptionExercise.id,
    );
    expect(freeDeliveryRead?.units).toBe("1");
    // Direct SQL through anari_app must not forge a verified marker. The
    // SECURITY DEFINER trigger can read its keyring; anari_app cannot.
    await expect(withTenantContext(DEMO_TENANT_ID, (client) => client.query(
      `INSERT INTO equity_exercise_delivery_evidence
        (tenant_id,exercise_id,person_id,units,legal_entity_ref,registry_system,registry_reference,
         artifact_ref,artifact_sha256,artifact_version,artifact_size_bytes,artifact_verified_at,
         artifact_verification_method,artifact_attestation_hmac,issued_at,verified_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [DEMO_TENANT_ID, freeOptionExercise.id, freeOptionExercise.personId, "1", "ANARI_PG_TEST_ENTITY",
       "ANARI_PG_CAP_TABLE", `FORGED-${freeOptionExercise.id}`, freeEvidenceFields.artifactRef,
       "d".repeat(64), "forged-version", 64, freeEvidenceFields.artifactVerifiedAt,
       "VAULT_MOUNT_SHA256_V1", "0".repeat(64), freeEvidenceFields.issuedAt, MEMBER],
    ))).rejects.toThrow("EQUITY_ARTIFACT_ATTESTATION_INVALID");
    const freeSettler = await platform.createPerson({
      tenantId: DEMO_TENANT_ID,
      employeeCode: `PG-FREE-SETTLE-${Date.now()}`,
      displayName: "Free Option Settlement Operator",
    });
    const freeSettled = await platform.settleEquityExercise({
      tenantId: DEMO_TENANT_ID,
      exerciseId: freeOptionExercise.id,
      expectedCurrency: "CNY",
      expectedLegalEntityRef: "ANARI_PG_TEST_ENTITY",
      settledBy: freeSettler.id,
    });
    expect(freeSettled.status).toBe("SETTLED");

    const sarGrant = await platform.createEquityGrant({
      tenantId: DEMO_TENANT_ID,
      personId: OWNER,
      legalEntityRef: "ANARI_PG_TEST_ENTITY",
      grantCode: `PG-SAR-UNSUPPORTED-${Date.now()}`,
      grantType: "SAR",
      totalUnits: "100",
      strikePrice: "1",
      currency: "CNY",
      grantDate: "2025-01-01T00:00:00Z",
      vestingStart: "2025-01-01T00:00:00Z",
      cliffMonths: 0,
      vestingMonths: 12,
    });
    await expect(
      platform.createEquityExercise({
        tenantId: DEMO_TENANT_ID,
        grantId: sarGrant.id,
        units: "1",
        requestedBy: OWNER,
      }),
    ).rejects.toThrow("EQUITY_EXERCISE_TYPE_NOT_SUPPORTED");

    const vesting = await platform.getEquityVesting(
      DEMO_TENANT_ID,
      grant.id,
      "2026-01-01T00:00:00Z",
    );
    expect(vesting.vestedUnits).toBe("2500");
    expect(vesting.availableUnits).toBe("2500");
    const precisionExercise = await platform.createEquityExercise({
      tenantId: DEMO_TENANT_ID,
      grantId: grant.id,
      units: "1.234567",
      requestedBy: OWNER,
    });
    expect(precisionExercise.totalCost).toBe("1.524156");

    const halfUpGrant = await platform.createEquityGrant({
      tenantId: DEMO_TENANT_ID,
      personId: OWNER,
      legalEntityRef: "ANARI_PG_TEST_ENTITY",
      grantCode: `PG-EQ-HALF-UP-${Date.now()}`,
      grantType: "OPTION",
      totalUnits: "10",
      strikePrice: "0.5",
      currency: "CNY",
      grantDate: "2025-01-01T00:00:00Z",
      vestingStart: "2025-01-01T00:00:00Z",
      cliffMonths: 0,
      vestingMonths: 12,
    });
    const halfUpBoundaryExercise = await platform.createEquityExercise({
      tenantId: DEMO_TENANT_ID,
      grantId: halfUpGrant.id,
      units: "1.000001",
      requestedBy: OWNER,
    });
    expect(halfUpBoundaryExercise.totalCost).toBe("0.500001");

    const exercise = await platform.createEquityExercise({
      tenantId: DEMO_TENANT_ID,
      grantId: grant.id,
      units: "1000",
      requestedBy: OWNER,
    });
    expect(exercise.totalCost).toBe("1234.567");
    await expect(
      platform.approveEquityExercise({
        tenantId: DEMO_TENANT_ID,
        exerciseId: exercise.id,
        approvedBy: OWNER,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      withTenantContext(DEMO_TENANT_ID, (client) =>
        client.query(
          `UPDATE equity_exercises
              SET status='APPROVED', approved_by=$3, approved_at=now(),
                  updated_at=now(), version=version+1
            WHERE tenant_id=$1 AND id=$2`,
          [DEMO_TENANT_ID, exercise.id, OWNER],
        ),
      ),
    ).rejects.toThrow(/EQUITY_EXERCISE_APPROVAL_INTEGRITY_FAILED/);
    const approved = await platform.approveEquityExercise({
      tenantId: DEMO_TENANT_ID,
      exerciseId: exercise.id,
      approvedBy: ADJUDICATOR,
    });
    expect(approved.status).toBe("APPROVED");
    await expect(
      withTenantContext(DEMO_TENANT_ID, (client) =>
        client.query(
          `UPDATE equity_exercises
              SET status='SETTLED', total_cost='1499', settled_by=$3,
                  settled_at=now(), updated_at=now(), version=version+1
            WHERE tenant_id=$1 AND id=$2`,
          [DEMO_TENANT_ID, exercise.id, MEMBER],
        ),
      ),
    ).rejects.toThrow(/EQUITY_EXERCISE_APPROVED_FIELDS_IMMUTABLE/);
    const settler = await platform.createPerson({
      tenantId: DEMO_TENANT_ID,
      employeeCode: `PG-EQ-SETTLER-${Date.now()}`,
      displayName: "Independent Equity Settlement Operator",
    });
    await expect(
      platform.settleEquityExercise({
        tenantId: DEMO_TENANT_ID,
        exerciseId: exercise.id,
        expectedCurrency: "EUR",
        expectedLegalEntityRef: "ANARI_PG_TEST_ENTITY",
        settledBy: settler.id,
      }),
    ).rejects.toThrow("EQUITY_EXERCISE_SCOPE_CHANGED");
    await expect(
      platform.settleEquityExercise({
        tenantId: DEMO_TENANT_ID,
        exerciseId: exercise.id,
        expectedCurrency: "CNY",
        expectedLegalEntityRef: "ANARI_PG_TEST_ENTITY",
        settledBy: settler.id,
      }),
    ).rejects.toThrow("EQUITY_EXERCISE_PAYMENT_EVIDENCE_REQUIRED");
    await expect(
      withTenantContext(DEMO_TENANT_ID, (client) =>
        client.query(
          `UPDATE equity_exercises
              SET status = 'SETTLED', settled_by = $3, settled_at = now(),
                  updated_at = now(), version = version + 1
            WHERE tenant_id = $1 AND id = $2`,
          [DEMO_TENANT_ID, exercise.id, settler.id],
        ),
      ),
    ).rejects.toThrow(/EQUITY_EXERCISE_PAYMENT_EVIDENCE_REQUIRED/);
    expect(
      (await platform.getEquityExercise(DEMO_TENANT_ID, exercise.id)).status,
    ).toBe("APPROVED");
    await expect(withTenantContext(DEMO_TENANT_ID, (client) =>
      client.query(
        `INSERT INTO financial_facts
          (id,tenant_id,source_system,source_record_id,fact_type,amount,currency,quality_status,payload,
           legal_entity_id,contract_ref,instrument_type,recognition_status,accounting_period,source_version,
           document_type,document_id,equity_exercise_id)
         VALUES ($1,$2,$3,$4,'EQUITY_EXERCISE_PAYMENT',$5,$6,'VALID',$7::jsonb,
                 $8,$9,'PAYMENT','POSTED',$10,$11,'PAYMENT',$12,$13)`,
        [randomUUID(), DEMO_TENANT_ID, "PG_DIRECT_SQL_BANK", `PG-DIRECT-EQ-${exercise.id}`,
         exercise.totalCost, exercise.currency, JSON.stringify({ bankTransactionRef: "direct-sql" }),
         "ANARI_PG_TEST_ENTITY", grant.grantCode, "2026-12", "1", "PG-DIRECT-PAYMENT", exercise.id],
      ),
    )).rejects.toThrow("EQUITY_PAYMENT_SOURCE_ATTESTATION_REQUIRED");
    await expect(withTenantContext(DEMO_TENANT_ID, (client) =>
      client.query(
        `INSERT INTO financial_facts
          (id,tenant_id,source_system,source_record_id,fact_type,amount,currency,quality_status,payload,
           legal_entity_id,contract_ref,instrument_type,recognition_status,accounting_period,source_version,
           document_type,document_id,equity_exercise_id,equity_payment_source_client_id,equity_payment_source_attestation_hmac)
         VALUES ($1,$2,$3,$4,'EQUITY_EXERCISE_PAYMENT',$5,$6,'VALID',$7::jsonb,
                 $8,$9,'PAYMENT','POSTED',$10,$11,'PAYMENT',$12,$13,$14,$15)`,
        [randomUUID(), DEMO_TENANT_ID, "PG_FORGED_SQL_BANK", `PG-FORGED-EQ-${exercise.id}`,
         exercise.totalCost, exercise.currency, JSON.stringify({ bankTransactionRef: "forged-sql" }),
         "ANARI_PG_TEST_ENTITY", grant.grantCode, "2026-12", "1", "PG-FORGED-PAYMENT", exercise.id,
         "forged-bank-client", "0".repeat(64)],
      ),
    )).rejects.toThrow("EQUITY_PAYMENT_SOURCE_ATTESTATION_INVALID");
    await platform.createFinancialFact({
      tenantId: DEMO_TENANT_ID,
      sourceSystem: "PG_BANK_FEED",
      sourceRecordId: `PG-BANK-EQ-${exercise.id}`,
      factType: "EQUITY_EXERCISE_PAYMENT",
      amount: exercise.totalCost,
      currency: exercise.currency,
      qualityStatus: "VALID",
      payload: { bankTransactionRef: `PG-BANK-EQ-${exercise.id}` },
      legalEntityId: "ANARI_PG_TEST_ENTITY",
      contractRef: grant.grantCode,
      instrumentType: "PAYMENT",
      recognitionStatus: "POSTED",
      accountingPeriod: "2026-12",
      sourceVersion: "1",
      documentType: "PAYMENT",
      documentId: `PG-EQ-PAY-${exercise.id}`,
      equityExerciseId: exercise.id,
      equityPaymentSourceClientId: "pg-bank-client",
      equityPaymentSourceAttestationHmac: computeEquityPaymentSourceAttestationHmac(TEST_EQUITY_ARTIFACT_KEY, {
        tenantId: DEMO_TENANT_ID,
        exerciseId: exercise.id,
        sourceSystem: "PG_BANK_FEED",
        sourceRecordId: `PG-BANK-EQ-${exercise.id}`,
        sourceClientId: "pg-bank-client",
        factType: "EQUITY_EXERCISE_PAYMENT",
        amount: exercise.totalCost,
        currency: exercise.currency,
        qualityStatus: "VALID",
        recognitionStatus: "POSTED",
        legalEntityId: "ANARI_PG_TEST_ENTITY",
        contractRef: grant.grantCode,
        instrumentType: "PAYMENT",
        documentType: "PAYMENT",
        documentId: `PG-EQ-PAY-${exercise.id}`,
        accountingPeriod: "2026-12",
        sourceVersion: "1",
      }),
    });
    // A re-signed payment snapshot must not be accepted as an idempotent replay
    // when its accounting period or source version differs from the immutable fact.
    for (const changedSnapshot of [
      { accountingPeriod: "2026-11", sourceVersion: "1" },
      { accountingPeriod: "2026-12", sourceVersion: "2" },
    ]) {
      await expect(platform.createFinancialFact({
        tenantId: DEMO_TENANT_ID,
        sourceSystem: "PG_BANK_FEED",
        sourceRecordId: `PG-BANK-EQ-${exercise.id}`,
        factType: "EQUITY_EXERCISE_PAYMENT",
        amount: exercise.totalCost,
        currency: exercise.currency,
        qualityStatus: "VALID",
        payload: { bankTransactionRef: `PG-BANK-EQ-${exercise.id}` },
        legalEntityId: "ANARI_PG_TEST_ENTITY",
        contractRef: grant.grantCode,
        instrumentType: "PAYMENT",
        recognitionStatus: "POSTED",
        accountingPeriod: changedSnapshot.accountingPeriod,
        sourceVersion: changedSnapshot.sourceVersion,
        documentType: "PAYMENT",
        documentId: `PG-EQ-PAY-${exercise.id}`,
        equityExerciseId: exercise.id,
        equityPaymentSourceClientId: "pg-bank-client",
        equityPaymentSourceAttestationHmac: computeEquityPaymentSourceAttestationHmac(TEST_EQUITY_ARTIFACT_KEY, {
          tenantId: DEMO_TENANT_ID,
          exerciseId: exercise.id,
          sourceSystem: "PG_BANK_FEED",
          sourceRecordId: `PG-BANK-EQ-${exercise.id}`,
          sourceClientId: "pg-bank-client",
          factType: "EQUITY_EXERCISE_PAYMENT",
          amount: exercise.totalCost,
          currency: exercise.currency,
          qualityStatus: "VALID",
          recognitionStatus: "POSTED",
          legalEntityId: "ANARI_PG_TEST_ENTITY",
          contractRef: grant.grantCode,
          instrumentType: "PAYMENT",
          documentType: "PAYMENT",
          documentId: `PG-EQ-PAY-${exercise.id}`,
          accountingPeriod: changedSnapshot.accountingPeriod,
          sourceVersion: changedSnapshot.sourceVersion,
        }),
      })).rejects.toThrow("EQUITY_EXERCISE_PAYMENT_FACT_IMMUTABLE");
    }
    const paidIssuedAt = new Date().toISOString();
    const paidEvidenceFields = {
      tenantId: DEMO_TENANT_ID,
      exerciseId: exercise.id,
      personId: exercise.personId,
      units: exercise.units,
      legalEntityRef: "ANARI_PG_TEST_ENTITY",
      registrySystem: "ANARI_PG_CAP_TABLE",
      registryReference: `PG-CERT-${exercise.id}`,
      artifactRef: `vault://equity/${DEMO_TENANT_ID}/${exercise.id}/certificate.pdf`,
      artifactSha256: "b".repeat(64),
      artifactVersion: "test-fs-version-b",
      artifactSizeBytes: 64,
      artifactVerifiedAt: "2026-12-04T00:00:00.000Z",
      artifactVerificationMethod: "VAULT_MOUNT_SHA256_V1" as const,
      issuedAt: paidIssuedAt,
      verifiedBy: MEMBER,
    };
    const paidEvidenceHmac = computeEquityArtifactAttestationHmac(TEST_EQUITY_ARTIFACT_KEY, paidEvidenceFields);
    await platform.createEquityExerciseDeliveryEvidence({
      tenantId: DEMO_TENANT_ID,
      exerciseId: exercise.id,
      units: paidEvidenceFields.units,
      registrySystem: paidEvidenceFields.registrySystem,
      registryReference: paidEvidenceFields.registryReference,
      artifactRef: paidEvidenceFields.artifactRef,
      artifactSha256: paidEvidenceFields.artifactSha256,
      artifactVersion: paidEvidenceFields.artifactVersion,
      artifactSizeBytes: paidEvidenceFields.artifactSizeBytes,
      artifactVerifiedAt: paidEvidenceFields.artifactVerifiedAt,
      artifactVerificationMethod: paidEvidenceFields.artifactVerificationMethod,
      artifactAttestationHmac: paidEvidenceHmac,
      issuedAt: paidEvidenceFields.issuedAt,
      verifiedBy: paidEvidenceFields.verifiedBy,
    });
    expect(
      (await platform.getEquityExercise(DEMO_TENANT_ID, exercise.id)).status,
    ).toBe("APPROVED");

    const { rows: linkedPaymentRows } = await withTenantContext(
      DEMO_TENANT_ID,
      (client) => client.query(
        "SELECT id FROM financial_facts WHERE tenant_id=$1 AND equity_exercise_id=$2",
        [DEMO_TENANT_ID, exercise.id],
      ),
    );
    const linkedPaymentId = linkedPaymentRows[0]?.id as string | undefined;
    expect(linkedPaymentId).toBeTruthy();
    await expect(
      platform.settleEquityExercise({
        tenantId: DEMO_TENANT_ID,
        exerciseId: exercise.id,
        expectedCurrency: "CNY",
        expectedLegalEntityRef: "ANARI_PG_TEST_ENTITY",
        settledBy: settler.id,
      }),
    ).rejects.toThrow("EQUITY_EXERCISE_GL_JOURNAL_REQUIRED");

    const paymentJournal = await platform.createJournalEntry({
      tenantId: DEMO_TENANT_ID,
      documentType: "PAYMENT",
      documentId: `PG-EQ-PAY-${exercise.id}`,
      legalEntityId: "ANARI_PG_TEST_ENTITY",
      accountingPeriod: "2026-12",
      currency: "CNY",
      sourceFactId: linkedPaymentId!,
      lines: [
        { accountCode: "CASH", debit: exercise.totalCost },
        { accountCode: "EQUITY_CONTRIBUTION", credit: exercise.totalCost },
      ],
    });
    expect(paymentJournal.totalDebit).toBe(exercise.totalCost);
    expect(paymentJournal.totalCredit).toBe(exercise.totalCost);

    // Hold the exercise row exactly as settlement does, then race a bank
    // reversal through the real FinancialFact adapter. The reversal trigger
    // must wait on the exercise row and re-check the committed SETTLED state.
    let signalExerciseLocked!: () => void;
    let releaseSettlement!: () => void;
    const exerciseLocked = new Promise<void>((resolve) => { signalExerciseLocked = resolve; });
    const settlementRelease = new Promise<void>((resolve) => { releaseSettlement = resolve; });
    const settlementTransaction = withTenantContext(DEMO_TENANT_ID, async (client) => {
      await client.query(
        "SELECT id FROM equity_exercises WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
        [DEMO_TENANT_ID, exercise.id],
      );
      signalExerciseLocked();
      await settlementRelease;
      await client.query(
        `UPDATE equity_exercises
            SET status='SETTLED', settled_by=$3, settled_at=now(),
                updated_at=now(), version=version+1
          WHERE tenant_id=$1 AND id=$2 AND status='APPROVED'`,
        [DEMO_TENANT_ID, exercise.id, settler.id],
      );
    });
    await exerciseLocked;
    const reversalAttempt = platform.createFinancialFact({
      tenantId: DEMO_TENANT_ID,
      sourceSystem: "PG_BANK_REVERSAL_FEED",
      sourceRecordId: `PG-REV-${exercise.id}`,
      factType: "EQUITY_EXERCISE_PAYMENT_REVERSAL",
      amount: exercise.totalCost,
      currency: exercise.currency,
      qualityStatus: "VALID",
      payload: { reversalRef: `PG-REV-${exercise.id}` },
      legalEntityId: "ANARI_PG_TEST_ENTITY",
      contractRef: grant.grantCode,
      instrumentType: "PAYMENT",
      recognitionStatus: "POSTED",
      accountingPeriod: "2026-12",
      sourceVersion: "1",
      reversalOf: linkedPaymentId!,
      relatedFactId: linkedPaymentId!,
      documentType: "REVERSAL",
      documentId: `PG-EQ-REV-${exercise.id}`,
    });
    const reversalWhileLocked = await Promise.race([
      reversalAttempt.then(() => "completed" as const, () => "rejected" as const),
      new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 100)),
    ]);
    expect(reversalWhileLocked).toBe("blocked");
    releaseSettlement();
    await settlementTransaction;
    await expect(reversalAttempt).rejects.toThrow(
      /SETTLED_EQUITY_PAYMENT_REVERSAL_REQUIRES_RECOVERY/,
    );
    const settled = await platform.getEquityExercise(DEMO_TENANT_ID, exercise.id);
    expect(settled.status).toBe("SETTLED");
    expect(settled.settledBy).toBe(settler.id);
    await expect(
      withTenantContext(DEMO_TENANT_ID, (client) =>
        client.query(
          "UPDATE gl_journals SET description=description WHERE tenant_id=$1 AND id=$2",
          [DEMO_TENANT_ID, paymentJournal.id],
        ),
      ),
    ).rejects.toThrow(/SETTLED_EQUITY_EXERCISE_GL_JOURNAL_IMMUTABLE/);
    await expect(
      withTenantContext(DEMO_TENANT_ID, (client) =>
        client.query(
          "DELETE FROM gl_journal_lines WHERE tenant_id=$1 AND journal_id=$2",
          [DEMO_TENANT_ID, paymentJournal.id],
        ),
      ),
    ).rejects.toThrow(/SETTLED_EQUITY_EXERCISE_GL_JOURNAL_IMMUTABLE/);

    // Direct SQL must not be able to rewrite or remove the payment assertion.
    await expect(
      withTenantContext(DEMO_TENANT_ID, (client) =>
        client.query(
          `UPDATE financial_facts SET payload = payload
            WHERE tenant_id = $1 AND equity_exercise_id = $2`,
          [DEMO_TENANT_ID, exercise.id],
        ),
      ),
    ).rejects.toThrow(/EQUITY_EXERCISE_PAYMENT_FACT_IMMUTABLE/);
    await expect(
      withTenantContext(DEMO_TENANT_ID, (client) =>
        client.query(
          `DELETE FROM financial_facts
            WHERE tenant_id = $1 AND equity_exercise_id = $2`,
          [DEMO_TENANT_ID, exercise.id],
        ),
      ),
    ).rejects.toThrow(/EQUITY_EXERCISE_PAYMENT_FACT_IMMUTABLE/);

    // Delivery proof and a SETTLED exercise are immutable at the DB boundary.
    await expect(
      withTenantContext(DEMO_TENANT_ID, (client) =>
        client.query(
          `UPDATE equity_exercise_delivery_evidence
              SET registry_reference = registry_reference
            WHERE tenant_id = $1 AND exercise_id = $2`,
          [DEMO_TENANT_ID, exercise.id],
        ),
      ),
    ).rejects.toThrow(/EQUITY_EXERCISE_DELIVERY_EVIDENCE_APPEND_ONLY/);
    await expect(
      withTenantContext(DEMO_TENANT_ID, (client) =>
        client.query(
          `DELETE FROM equity_exercise_delivery_evidence
            WHERE tenant_id = $1 AND exercise_id = $2`,
          [DEMO_TENANT_ID, exercise.id],
        ),
      ),
    ).rejects.toThrow(/EQUITY_EXERCISE_DELIVERY_EVIDENCE_APPEND_ONLY/);
    await expect(
      withTenantContext(DEMO_TENANT_ID, (client) =>
        client.query(
          `UPDATE equity_exercises SET settled_at = settled_at
            WHERE tenant_id = $1 AND id = $2`,
          [DEMO_TENANT_ID, exercise.id],
        ),
      ),
    ).rejects.toThrow(/SETTLED_EQUITY_EXERCISE_IMMUTABLE/);

    const persistedExercises = await platform.listEquityExercises(
      DEMO_TENANT_ID,
      grant.id,
    );
    expect(persistedExercises.map((candidate) => candidate.id)).toEqual(
      expect.arrayContaining([precisionExercise.id, exercise.id]),
    );
    expect(persistedExercises).toHaveLength(2);
  });

  it("persists and enforces immutable legal-entity ownership on award lines", async () => {
    const platform = new PgPlatformStore(platformPool);
    const batchNo = `PG-AWARD-ENTITY-${Date.now()}`;

    await expect(platform.createIncentiveAwardBatch({
      tenantId: DEMO_TENANT_ID,
      batchNo: `${batchNo}-BLANK`,
      awardType: "MONTHLY_STAR",
      period: "2026-11",
      currency: "CNY",
      createdBy: ADJUDICATOR,
      lines: [{
        personId: MEMBER,
        amount: "100",
        legalEntityRef: "   ",
      }],
    })).rejects.toThrow("AWARD_LINE_LEGAL_ENTITY_REQUIRED");

    const batch = await platform.createIncentiveAwardBatch({
      tenantId: DEMO_TENANT_ID,
      batchNo,
      awardType: "MONTHLY_STAR",
      period: "2026-11",
      currency: "CNY",
      createdBy: ADJUDICATOR,
      lines: [{
        personId: MEMBER,
        amount: "100",
        legalEntityRef: "ANARI_PG_AWARD_ENTITY",
      }],
    });
    const line = batch.lines[0]!;
    expect(line.legalEntityRef).toBe("ANARI_PG_AWARD_ENTITY");

    // Database guard rejects new unbound lines even when SQL bypasses the API adapter.
    await expect(
      withTenantContext(DEMO_TENANT_ID, (client) =>
        client.query(
          `INSERT INTO incentive_award_lines
             (id, tenant_id, batch_id, person_id, amount, currency, legal_entity_ref)
           VALUES
             ('00000000-0000-4000-8000-0000000000d9', $1, $2, $3, '1', 'CNY', NULL)`,
          [DEMO_TENANT_ID, batch.id, MEMBER],
        ),
      ),
    ).rejects.toThrow(/AWARD_LINE_LEGAL_ENTITY_REQUIRED/);

    // A valid source binding is immutable under direct SQL as well.
    await expect(
      withTenantContext(DEMO_TENANT_ID, (client) =>
        client.query(
          `UPDATE incentive_award_lines
              SET legal_entity_ref = 'ANARI_OTHER_ENTITY'
            WHERE tenant_id = $1 AND batch_id = $2 AND id = $3`,
          [DEMO_TENANT_ID, batch.id, line.id],
        ),
      ),
    ).rejects.toThrow(/AWARD_LINE_LEGAL_ENTITY_IMMUTABLE/);

    await platform.commandIncentiveAwardBatch({
      tenantId: DEMO_TENANT_ID,
      batchId: batch.id,
      command: "SUBMIT",
      actorPersonId: ADJUDICATOR,
    });

    // After submission, direct SQL cannot change amounts or membership.
    await expect(
      withTenantContext(DEMO_TENANT_ID, (client) =>
        client.query(
          `UPDATE incentive_award_lines
              SET amount = 200
            WHERE tenant_id = $1 AND batch_id = $2 AND id = $3`,
          [DEMO_TENANT_ID, batch.id, line.id],
        ),
      ),
    ).rejects.toThrow(/AWARD_LINE_BATCH_IMMUTABLE/);

    await expect(
      withTenantContext(DEMO_TENANT_ID, (client) =>
        client.query(
          `INSERT INTO incentive_award_lines
             (id, tenant_id, batch_id, person_id, amount, currency, legal_entity_ref)
           VALUES
             ('00000000-0000-4000-8000-0000000000da', $1, $2, $3, '1', 'CNY', 'ANARI_PG_AWARD_ENTITY')`,
          [DEMO_TENANT_ID, batch.id, MEMBER],
        ),
      ),
    ).rejects.toThrow(/AWARD_LINE_BATCH_IMMUTABLE/);

    await expect(
      withTenantContext(DEMO_TENANT_ID, (client) =>
        client.query(
          "DELETE FROM incentive_award_lines WHERE tenant_id=$1 AND batch_id=$2 AND id=$3",
          [DEMO_TENANT_ID, batch.id, line.id],
        ),
      ),
    ).rejects.toThrow(/AWARD_LINE_BATCH_IMMUTABLE/);
  });

  it("runs the bounty lifecycle", async () => {
    const platform = new PgPlatformStore(platformPool);
    await expect(platform.createBounty({
      tenantId: DEMO_TENANT_ID,
      title: "PG blank entity bounty",
      description: "Adapter rejects missing source ownership",
      rewardAmount: "5000",
      currency: "CNY",
      legalEntityRef: "   ",
      createdBy: ADJUDICATOR,
    })).rejects.toThrow("BOUNTY_LEGAL_ENTITY_REQUIRED");
    const bounty = await platform.createBounty({
      tenantId: DEMO_TENANT_ID,
      title: "PG evidence cleanup",
      description: "Close missing evidence",
      rewardAmount: "5000",
      currency: "CNY",
      legalEntityRef: "ANARI_PG_TEST_ENTITY",
      createdBy: ADJUDICATOR,
    });
    expect(bounty.status).toBe("OPEN");
    expect(bounty.legalEntityRef).toBe("ANARI_PG_TEST_ENTITY");
    await expect(
      withTenantContext(DEMO_TENANT_ID, (client) =>
        client.query(
          "UPDATE bounties SET legal_entity_ref=$3 WHERE tenant_id=$1 AND id=$2",
          [DEMO_TENANT_ID, bounty.id, "ANARI_OTHER_ENTITY"],
        ),
      ),
    ).rejects.toThrow(/BOUNTY_LEGAL_ENTITY_IMMUTABLE/);
    const claimed = await platform.claimBounty({
      tenantId: DEMO_TENANT_ID,
      bountyId: bounty.id,
      personId: OWNER,
    });
    expect(claimed.status).toBe("CLAIMED");
    const submitted = await platform.submitBounty({
      tenantId: DEMO_TENANT_ID,
      bountyId: bounty.id,
      personId: OWNER,
      submissionRef: "pg-evidence-pack",
    });
    expect(submitted.status).toBe("SUBMITTED");
    await expect(
      platform.acceptBounty({
        tenantId: DEMO_TENANT_ID,
        bountyId: bounty.id,
        reviewerPersonId: OWNER,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const accepted = await platform.acceptBounty({
      tenantId: DEMO_TENANT_ID,
      bountyId: bounty.id,
      reviewerPersonId: ADJUDICATOR,
      paymentRef: "PG-PAY-1",
    });
    expect(accepted.status).toBe("ACCEPTED");
    expect(
      (
        await platform.listBounties(DEMO_TENANT_ID, "ACCEPTED")
      ).map((candidate) => candidate.id),
    ).toContain(bounty.id);
  });

  it("persists payroll runs and blocks sub-minimum lines", async () => {
    const platform = new PgPlatformStore(platformPool);
    await platform.createEmploymentContract({
      tenantId: DEMO_TENANT_ID,
      personId: OWNER,
      contractCode: `PG-CT-${Date.now()}`,
      legalEntity: "ANARI_PG_TEST_ENTITY",
      employmentType: "FULL_TIME",
      startDate: "2025-01-01T00:00:00Z",
      workLocation: "Shanghai",
      currency: "CNY",
      fixedMonthlySalary: "8000",
      minimumMonthlyWage: "2690",
      taxRate: "0.1",
      socialInsuranceRate: "0.05",
      deductionCapRate: "0.2",
      variableShareCapRate: "1",
      deductionOrder: ["RECOVERY", "REVERSAL", "ADJUSTMENT", "OTHER"],
      deductionTypeCaps: {},
      smoothingThresholdRate: "1",
      bankAccountRef: "PG-BANK-001",
      consentSignatureRef: "PG-ESIGN-001",
    });
    const run = await platform.createPayrollRun({
      tenantId: DEMO_TENANT_ID,
      cycleId: CYCLE,
      periodStart: "2026-10-01T00:00:00Z",
      periodEnd: "2026-10-31T23:59:59Z",
      currency: "CNY",
      preparedBy: ADJUDICATOR,
    });
    const contracts = await platform.listEmploymentContracts(
      DEMO_TENANT_ID,
    );
    const calculation = calculatePayroll({
      contracts,
      ledger: [],
      cycleId: CYCLE,
      currency: "CNY",
      periodStart: run.periodStart,
      periodEnd: run.periodEnd,
    });
    const calculated = await platform.savePayrollCalculation({
      tenantId: DEMO_TENANT_ID,
      runId: run.id,
      lines: calculation.lines,
      totalGross: calculation.totalGross,
      totalDeductions: calculation.totalDeductions,
      totalTax: calculation.totalTax,
      totalSocialInsurance: calculation.totalSocialInsurance,
      totalNet: calculation.totalNet,
      blockedCount: calculation.blockedCount,
    });

    // A payroll recalculation must not replace the contract/source membership
    // after the GO resolver has locked the payroll run and captured its scope.
    const payrollScopeLock = new PgPlatformTransactionProbe(
      settlementExecutionPool,
      settlementExecutionPool,
    );
    let signalLocked!: () => void;
    let releaseLock!: () => void;
    const locked = new Promise<void>((resolve) => { signalLocked = resolve; });
    const hold = new Promise<void>((resolve) => { releaseLock = resolve; });
    const scopeTransaction = payrollScopeLock.runTenant(DEMO_TENANT_ID, async () => {
      const snapshot = await platform.getPayrollRun(
        DEMO_TENANT_ID,
        run.id,
        { lockForUpdate: true },
      );
      expect(snapshot.lines?.map((line) => line.contractId)).toEqual(
        calculated.lines?.map((line) => line.contractId),
      );
      signalLocked();
      await hold;
    });
    await locked;
    let recalculationFinishedBeforeGoCommit = false;
    let recalculationError: unknown;
    const concurrentRecalculation = platform.savePayrollCalculation({
      tenantId: DEMO_TENANT_ID,
      runId: run.id,
      lines: calculation.lines,
      totalGross: calculation.totalGross,
      totalDeductions: calculation.totalDeductions,
      totalTax: calculation.totalTax,
      totalSocialInsurance: calculation.totalSocialInsurance,
      totalNet: calculation.totalNet,
      blockedCount: calculation.blockedCount,
    }).then(() => {
      recalculationFinishedBeforeGoCommit = true;
    }).catch((error: unknown) => {
      recalculationError = error;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const wasBlockedByGoScopeLock = !recalculationFinishedBeforeGoCommit;
    releaseLock();
    await scopeTransaction;
    await concurrentRecalculation;
    if (recalculationError) throw recalculationError;
    expect(wasBlockedByGoScopeLock).toBe(true);

    expect(calculated.status).toBe("CALCULATED");
    expect(calculated.lines?.length).toBe(calculation.lines.length);
    expect(calculated.lines?.[0]?.variableShareCapRate).toBe("1");
    expect(calculated.lines?.[0]?.variableSharePassed).toBe(true);
    expect(calculated.lines?.[0]?.deductionBreakdown).toEqual([]);
    expect(calculated.lines?.[0]?.smoothingPassed).toBe(true);
    expect(calculated.lines?.[0]?.priorIncentiveAmount).toBe("0");
    const approved = await platform.approvePayrollRun({
      tenantId: DEMO_TENANT_ID,
      runId: run.id,
      approvedBy: OWNER,
    });
    expect(approved.status).toBe("APPROVED");
    const paid = await platform.payPayrollRun({
      tenantId: DEMO_TENANT_ID,
      runId: run.id,
    });
    expect(paid.status).toBe("PAID");
    const reversed = await platform.reversePayrollRun({
      tenantId: DEMO_TENANT_ID,
      runId: run.id,
      reason: "CORRECTION",
      reversedBy: OWNER,
    });
    expect(reversed.status).toBe("REVERSED");
    expect(reversed.reversalReason).toBe("CORRECTION");
  });

  it("persists contract consent and amendment history", async () => {
    const platform = new PgPlatformStore(platformPool);
    const contract = await platform.createEmploymentContract({
      tenantId: DEMO_TENANT_ID,
      personId: MEMBER,
      contractCode: `PG-CONSENT-${Date.now()}`,
      employmentType: "FULL_TIME",
      startDate: "2025-01-01T00:00:00Z",
      workLocation: "Shanghai",
      legalEntity: "PG-Entity",
      currency: "CNY",
      fixedMonthlySalary: "9000",
      minimumMonthlyWage: "2690",
      taxRate: "0.1",
      socialInsuranceRate: "0.05",
      deductionCapRate: "0.2",
      variableShareCapRate: "0.5",
      deductionOrder: ["RECOVERY", "REVERSAL", "ADJUSTMENT", "OTHER"],
      deductionTypeCaps: {},
      smoothingThresholdRate: "1",
      consentSignatureRef: "PG-ESIGN-1",
    });
    expect(contract.payPlanVersion).toBe(1);
    expect(contract.consentSignatureRef).toBe("PG-ESIGN-1");
    expect(contract.legalEntity).toBe("PG-Entity");
    const amended = await platform.amendEmploymentContract({
      tenantId: DEMO_TENANT_ID,
      contractId: contract.id,
      fixedMonthlySalary: "10000",
      minimumMonthlyWage: "2800",
      taxRate: "0.12",
      socialInsuranceRate: "0.06",
      deductionCapRate: "0.2",
      variableShareCapRate: "0.5",
      deductionOrder: ["RECOVERY", "REVERSAL", "ADJUSTMENT", "OTHER"],
      deductionTypeCaps: {},
      smoothingThresholdRate: "1",
      effectiveFrom: "2026-01-01T00:00:00Z",
      consentSignatureRef: "PG-ESIGN-2",
      approvedBy: ADJUDICATOR,
    });
    expect(amended.fixedMonthlySalary).toBe("10000");
    expect(amended.payPlanVersion).toBe(2);
    const history = await platform.listEmploymentContractAmendments(
      DEMO_TENANT_ID,
      contract.id,
    );
    expect(history).toHaveLength(1);
    expect(history[0]?.consentSignatureRef).toBe("PG-ESIGN-2");
  });

  it("freezes payroll and equity payout source legal entities at the database layer", async () => {
    const platform = new PgPlatformStore(platformPool);

    await expect(
      platform.createEmploymentContract({
        tenantId: DEMO_TENANT_ID,
        personId: OWNER,
        contractCode: `PG-ENTITY-BLANK-${Date.now()}`,
        employmentType: "FULL_TIME",
        startDate: "2025-01-01T00:00:00Z",
        workLocation: "Shanghai",
        legalEntity: "   ",
        currency: "CNY",
        fixedMonthlySalary: "8000",
        minimumMonthlyWage: "2690",
        taxRate: "0.1",
        socialInsuranceRate: "0.05",
        deductionCapRate: "0.2",
        variableShareCapRate: "1",
        deductionOrder: ["RECOVERY", "REVERSAL", "ADJUSTMENT", "OTHER"],
        deductionTypeCaps: {},
        smoothingThresholdRate: "1",
        consentSignatureRef: "PG-ENTITY-BLANK-ESIGN",
      }),
    ).rejects.toThrow("CONTRACT_LEGAL_ENTITY_REQUIRED");

    const contract = await platform.createEmploymentContract({
      tenantId: DEMO_TENANT_ID,
      personId: OWNER,
      contractCode: `PG-ENTITY-LOCK-${Date.now()}`,
      employmentType: "FULL_TIME",
      startDate: "2025-01-01T00:00:00Z",
      workLocation: "Shanghai",
      legalEntity: "ANARI_PG_ENTITY_LOCK",
      currency: "CNY",
      fixedMonthlySalary: "8000",
      minimumMonthlyWage: "2690",
      taxRate: "0.1",
      socialInsuranceRate: "0.05",
      deductionCapRate: "0.2",
      variableShareCapRate: "1",
      deductionOrder: ["RECOVERY", "REVERSAL", "ADJUSTMENT", "OTHER"],
      deductionTypeCaps: {},
      smoothingThresholdRate: "1",
      consentSignatureRef: "PG-ENTITY-LOCK-ESIGN",
    });

    await expect(
      withTenantContext(DEMO_TENANT_ID, async (client) => {
        await client.query(
          `UPDATE employment_contracts
              SET legal_entity='ANARI_PG_ENTITY_CHANGED'
            WHERE tenant_id=$1 AND id=$2`,
          [DEMO_TENANT_ID, contract.id],
        );
      }),
    ).rejects.toMatchObject({ code: "23514" });

    const grant = await platform.createEquityGrant({
      tenantId: DEMO_TENANT_ID,
      personId: OWNER,
      grantCode: `PG-ENTITY-LOCK-EQ-${Date.now()}`,
      grantType: "OPTION",
      totalUnits: "1000",
      strikePrice: "1",
      currency: "CNY",
      grantDate: "2025-01-01T00:00:00Z",
      vestingStart: "2025-01-01T00:00:00Z",
      cliffMonths: 12,
      vestingMonths: 48,
      legalEntityRef: "ANARI_PG_ENTITY_LOCK",
    });

    await expect(
      withTenantContext(DEMO_TENANT_ID, async (client) => {
        await client.query(
          `UPDATE equity_grants
              SET legal_entity_ref='ANARI_PG_ENTITY_CHANGED'
            WHERE tenant_id=$1 AND id=$2`,
          [DEMO_TENANT_ID, grant.id],
        );
      }),
    ).rejects.toMatchObject({ code: "23514" });

    expect(
      (await platform.getEmploymentContract(DEMO_TENANT_ID, contract.id))
        .legalEntity,
    ).toBe("ANARI_PG_ENTITY_LOCK");
    expect(
      (await platform.getEquityGrant(DEMO_TENANT_ID, grant.id))
        .legalEntityRef,
    ).toBe("ANARI_PG_ENTITY_LOCK");
  });

  it("persists a human adverse-action lifecycle", async () => {
    const platform = new PgPlatformStore(platformPool);
    const action = await platform.createAdverseAction({
      tenantId: DEMO_TENANT_ID,
      personId: MEMBER,
      actionType: "PIP",
      reason: "Documented handover gaps",
      performanceBasis: "Two review cycles and coaching notes",
      evidenceRefs: [],
      requestedBy: ADJUDICATOR,
    });
    expect(action.status).toBe("DRAFT");
    const reviewed = await platform.reviewAdverseAction({
      tenantId: DEMO_TENANT_ID,
      actionId: action.id,
      legalReviewerId: OWNER,
      legalReviewRef: "PG-LEGAL-1",
      decision: "APPROVE",
    });
    expect(reviewed.status).toBe("LEGAL_REVIEW");
    const approved = await platform.approveAdverseAction({
      tenantId: DEMO_TENANT_ID,
      actionId: action.id,
      approvedBy: MEMBER,
    });
    expect(approved.status).toBe("APPROVED");
    const active = await platform.activateAdverseAction({
      tenantId: DEMO_TENANT_ID,
      actionId: action.id,
      effectiveFrom: "2026-10-01T00:00:00Z",
    });
    expect(active.status).toBe("ACTIVE");
    const completed = await platform.completeAdverseAction({
      tenantId: DEMO_TENANT_ID,
      actionId: action.id,
    });
    expect(completed.status).toBe("COMPLETED");
  });

  it("persists appeal evidence refs and SLA due dates", async () => {
    const dueAt = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();
    const evidenceRef = "00000000-0000-4000-8000-0000000000ab";
    const appeal = await store.createAppeal({
      appellantPersonId: OWNER,
      targetType: "CALCULATION",
      targetId: "00000000-0000-4000-8000-0000000000ac",
      reasonCode: "SLA_TEST",
      statement: "The calculation omitted a delivery.",
      evidenceRefs: [evidenceRef],
      dueAt,
    });
    expect(appeal.dueAt).toBe(dueAt);
    expect(appeal.evidenceRefs).toEqual([evidenceRef]);
    const loaded = await store.getAppeal(appeal.id);
    expect(loaded.dueAt).toBe(dueAt);
    expect(loaded.evidenceRefs).toEqual([evidenceRef]);
    const platform = new PgPlatformStore(platformPool);
    const disclosure = await platform.createAppealEvidenceDisclosure({
      tenantId: DEMO_TENANT_ID,
      appealId: appeal.id,
      disclosedBy: ADJUDICATOR,
      method: "PORTAL",
      evidenceRefs: [evidenceRef],
      note: "Shared with the appellant",
    });
    expect(disclosure.evidenceRefs).toEqual([evidenceRef]);
    const disclosures = await platform.listAppealEvidenceDisclosures(
      DEMO_TENANT_ID,
      appeal.id,
    );
    expect(disclosures).toHaveLength(1);
    expect(disclosures[0]?.method).toBe("PORTAL");
  });

  it("persists data sources with owner, SLA and field classification", async () => {
    const platform = new PgPlatformStore(platformPool);
    const tenant = await platform.createTenant({
      name: "PG data governance",
      slug: `pg-data-${Date.now()}`,
    });
    const person = await platform.createPerson({
      tenantId: tenant.id,
      employeeCode: `E-DATA-${Date.now()}`,
      displayName: "Data Owner",
    });
    const source = await platform.createDataSource({
      tenantId: tenant.id,
      code: "CRM-PG",
      name: "CRM",
      category: "SALES",
      ownerPersonId: person.id,
      slaHours: 12,
      criticality: "HIGH",
      containsPersonalData: true,
      storageRegion: "cn-shanghai",
      crossBorderTransfers: false,
      processorRefs: ["crm-vendor"],
      fields: [
        {
          fieldName: "contact",
          classification: "PERSONAL",
          purpose: "Order contact",
          retentionMonths: 24,
        },
      ],
    });
    expect(source.ownerPersonId).toBe(person.id);
    expect(source.fields[0]!.classification).toBe("PERSONAL");
    await expect(
      platform.createDataSource({
        tenantId: tenant.id,
        code: "CRM-PG",
        name: "Duplicate",
        category: "SALES",
        ownerPersonId: person.id,
        slaHours: 12,
        criticality: "LOW",
        containsPersonalData: false,
        storageRegion: "cn-shanghai",
        crossBorderTransfers: false,
        processorRefs: [],
        fields: [
          {
            fieldName: "id",
            classification: "INTERNAL",
            purpose: "Identity",
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const listed = await platform.listDataSources(tenant.id);
    expect(listed.map((row) => row.code)).toEqual(["CRM-PG"]);
    const retired = await platform.retireDataSource({
      tenantId: tenant.id,
      dataSourceId: source.id,
    });
    expect(retired.status).toBe("RETIRED");
    expect(retired.version).toBe(2);
  });

  it("persists claim exception provenance", async () => {
    const workPackageId = await acceptedWorkPackage();
    const claim = await store.createClaim({
      workPackageId,
      claimantPersonId: OWNER,
      claimType: "DELIVERABLE_CONTRIBUTION",
      claimMode: "EXCEPTION",
      exceptionReason: "Evidence system outage",
      claimedContribution: {
        dimensions: ["QUALITY"],
        summary: "Late evidence",
      },
      evidenceRefs: [],
      rationale: "Evidence arrived outside the normal window",
    });
    expect(claim.claimMode).toBe("EXCEPTION");
    expect(claim.exceptionReason).toBe("Evidence system outage");
    const loaded = await store.getClaim(claim.id);
    expect(loaded.claimMode).toBe("EXCEPTION");
    expect(loaded.exceptionReason).toBe("Evidence system outage");
  });

  it("persists and revokes conflict declarations", async () => {
    const platform = new PgPlatformStore(platformPool);
    const declaration = await platform.createConflictDeclaration({
      tenantId: DEMO_TENANT_ID,
      personId: ADJUDICATOR,
      relatedPersonId: MEMBER,
      relationshipType: "FAMILY",
      description: "Close family relationship",
    });
    expect(declaration.status).toBe("ACTIVE");
    const found = await platform.findConflictDeclaration(
      DEMO_TENANT_ID,
      MEMBER,
      ADJUDICATOR,
    );
    expect(found?.id).toBe(declaration.id);
    const listed = await platform.listConflictDeclarations(
      DEMO_TENANT_ID,
      ADJUDICATOR,
    );
    expect(listed.map((row) => row.id)).toContain(declaration.id);
    const revoked = await platform.revokeConflictDeclaration({
      tenantId: DEMO_TENANT_ID,
      declarationId: declaration.id,
      reason: "Relationship ended",
    });
    expect(revoked.status).toBe("REVOKED");
    expect(
      await platform.findConflictDeclaration(
        DEMO_TENANT_ID,
        MEMBER,
        ADJUDICATOR,
      ),
    ).toBeUndefined();
  });

  it("persists anonymous trust-survey responses and aggregates them", async () => {
    const platform = new PgPlatformStore(platformPool);
    const survey = await platform.createTrustSurvey({
      tenantId: DEMO_TENANT_ID,
      code: `PG_TRUST_${Date.now()}`,
      period: "2026-Q4",
      title: "PG trust survey",
      questions: [
        {
          code: "FAIRNESS",
          prompt: "The process is fair.",
          dimension: "FAIRNESS",
        },
      ],
    });
    expect(survey.status).toBe("DRAFT");
    await platform.openTrustSurvey({
      tenantId: DEMO_TENANT_ID,
      surveyId: survey.id,
    });
    const response = await platform.submitTrustSurveyResponse({
      tenantId: DEMO_TENANT_ID,
      surveyId: survey.id,
      personId: MEMBER,
      scores: { FAIRNESS: 5 },
    });
    expect(response.respondentHash).toMatch(/^sha256:/);
    await expect(
      platform.submitTrustSurveyResponse({
        tenantId: DEMO_TENANT_ID,
        surveyId: survey.id,
        personId: MEMBER,
        scores: { FAIRNESS: 3 },
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const report = await platform.getTrustSurveyReport(
      DEMO_TENANT_ID,
      survey.id,
    );
    expect(report.responseCount).toBe(1);
    expect(report.dimensions.FAIRNESS).toBe(5);
    const closed = await platform.closeTrustSurvey({
      tenantId: DEMO_TENANT_ID,
      surveyId: survey.id,
    });
    expect(closed.status).toBe("CLOSED");
  });

  it("persists fairness commitments and supersedes the prior version", async () => {
    const platform = new PgPlatformStore(platformPool);
    const first = await platform.createFairnessCommitment({
      tenantId: DEMO_TENANT_ID,
      statement: "No retaliation for good-faith concerns.",
      ownerPersonId: OWNER,
      channels: ["INTRANET"],
    });
    expect(first.version).toBe(1);
    const second = await platform.createFairnessCommitment({
      tenantId: DEMO_TENANT_ID,
      statement: "Concerns can also be raised anonymously.",
      ownerPersonId: MEMBER,
      channels: ["INTRANET"],
    });
    expect(second.version).toBe(2);
    const list = await platform.listFairnessCommitments(DEMO_TENANT_ID);
    expect(list.map((commitment) => commitment.version)).toEqual([2, 1]);
    expect(list[1]?.status).toBe("SUPERSEDED");
    expect(
      (await platform.getActiveFairnessCommitment(DEMO_TENANT_ID))?.version,
    ).toBe(2);
  });

  it("persists contribution attestations and withdrawal", async () => {
    const workPackageId = await acceptedWorkPackage();
    const attestation = await store.createContributionAttestation({
      workPackageId,
      subjectPersonId: OWNER,
      attesterPersonId: MEMBER,
      attestationType: "PEER",
      statement: "Delivered the integration work.",
      evidenceRefs: [],
    });
    expect(attestation.status).toBe("SUBMITTED");
    const listed = await store.listContributionAttestations({
      workPackageId,
      subjectPersonId: OWNER,
    });
    expect(listed.map((row) => row.id)).toContain(attestation.id);
    await expect(
      store.withdrawContributionAttestation(attestation.id, OWNER),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const withdrawn = await store.withdrawContributionAttestation(
      attestation.id,
      MEMBER,
    );
    expect(withdrawn.status).toBe("WITHDRAWN");
    expect(withdrawn.withdrawnAt).toBeTruthy();
  });

  it("persists manager training and calibration records", async () => {
    const platform = new PgPlatformStore(platformPool);
    const training = await platform.createManagerTrainingRecord({
      tenantId: DEMO_TENANT_ID,
      personId: OWNER,
      trainingCode: "PG_FAIRNESS",
      title: "Fairness training",
      completedAt: "2026-09-01T00:00:00Z",
      evidenceRef: "pg-training-cert",
    });
    expect(training.evidenceRef).toBe("pg-training-cert");
    const calibration = await platform.createCalibrationSession({
      tenantId: DEMO_TENANT_ID,
      code: `PG-CAL-${Date.now()}`,
      title: "PG calibration",
      heldAt: "2026-09-15T00:00:00Z",
      facilitatorPersonId: ADJUDICATOR,
      attendeePersonIds: [OWNER, MEMBER],
      notes: "Anchor alignment",
    });
    expect(calibration.attendeePersonIds).toHaveLength(2);
    expect(
      (await platform.listManagerTrainingRecords(DEMO_TENANT_ID)).map(
        (row) => row.id,
      ),
    ).toContain(training.id);
    expect(
      (await platform.listCalibrationSessions(DEMO_TENANT_ID)).map(
        (row) => row.id,
      ),
    ).toContain(calibration.id);
  });

  it("persists voluntary pilot enrollment and withdrawal", async () => {
    const platform = new PgPlatformStore(platformPool);
    const enrollment = await platform.createPilotEnrollment({
      tenantId: DEMO_TENANT_ID,
      personId: OWNER,
      pilotCode: "PG-PILOT",
      scope: "PG pilot cohort",
      consentSignatureRef: "PG-PILOT-ESIGN",
    });
    expect(enrollment.status).toBe("ACTIVE");
    await expect(
      platform.createPilotEnrollment({
        tenantId: DEMO_TENANT_ID,
        personId: OWNER,
        pilotCode: "PG-PILOT",
        scope: "PG pilot cohort",
        consentSignatureRef: "PG-PILOT-ESIGN",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const withdrawn = await platform.withdrawPilotEnrollment({
      tenantId: DEMO_TENANT_ID,
      enrollmentId: enrollment.id,
      reason: "Voluntary withdrawal",
    });
    expect(withdrawn.status).toBe("WITHDRAWN");
    expect(withdrawn.withdrawalReason).toBe("Voluntary withdrawal");
    expect(
      (await platform.listPilotEnrollments(DEMO_TENANT_ID)).map(
        (row) => row.id,
      ),
    ).toContain(enrollment.id);
  });

  it("persists time-bound break-glass grants", async () => {
    const platform = new PgPlatformStore(platformPool);
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const grant = await platform.createBreakGlassGrant({
      tenantId: DEMO_TENANT_ID,
      scope: "PAYROLL_BANK_ACCOUNT",
      granteePersonId: MEMBER,
      reason: "Payroll reconciliation incident",
      grantedBy: OWNER,
      expiresAt,
    });
    expect(grant.status).toBe("ACTIVE");
    expect(
      (
        await platform.findActiveBreakGlassGrant(
          DEMO_TENANT_ID,
          MEMBER,
          "PAYROLL_BANK_ACCOUNT",
        )
      )?.id,
    ).toBe(grant.id);
    await expect(
      platform.createBreakGlassGrant({
        tenantId: DEMO_TENANT_ID,
        scope: "PAYROLL_BANK_ACCOUNT",
        granteePersonId: OWNER,
        reason: "Self grant",
        grantedBy: OWNER,
        expiresAt,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const revoked = await platform.revokeBreakGlassGrant({
      tenantId: DEMO_TENANT_ID,
      grantId: grant.id,
    });
    expect(revoked.status).toBe("REVOKED");
    expect(
      await platform.findActiveBreakGlassGrant(
        DEMO_TENANT_ID,
        MEMBER,
        "PAYROLL_BANK_ACCOUNT",
      ),
    ).toBeUndefined();
  });

  it("persists clawback terms, approval and waiver", async () => {
    const platform = new PgPlatformStore(platformPool);
    const clawback = await platform.createClawbackCase({
      tenantId: DEMO_TENANT_ID,
      personId: MEMBER,
      amount: "500",
      currency: "CNY",
      reasonCode: "OVERPAYMENT",
      explanation: "Duplicate incentive",
      consentSignatureRef: "PG-CLAWBACK-ESIGN",
      installmentMonths: 3,
      hardshipWaiver: false,
      requestedBy: OWNER,
    });
    expect(clawback.status).toBe("DRAFT");
    await expect(
      platform.approveClawbackCase({
        tenantId: DEMO_TENANT_ID,
        caseId: clawback.id,
        approvedBy: OWNER,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const approved = await platform.approveClawbackCase({
      tenantId: DEMO_TENANT_ID,
      caseId: clawback.id,
      approvedBy: ADJUDICATOR,
    });
    expect(approved.status).toBe("APPROVED");
    const waived = await platform.closeClawbackCase({
      tenantId: DEMO_TENANT_ID,
      caseId: clawback.id,
      action: "WAIVE",
      reason: "Documented hardship",
      actorPersonId: ADJUDICATOR,
    });
    expect(waived.status).toBe("WAIVED");
    expect(waived.waiverReason).toBe("Documented hardship");
    expect(
      (await platform.listClawbackCases(DEMO_TENANT_ID)).map(
        (row) => row.id,
      ),
    ).toContain(clawback.id);
  });

  it("persists discretionary pool reviews with an independent observer", async () => {
    const platform = new PgPlatformStore(platformPool);
    const pool = await platform.createBudgetPool({
      tenantId: DEMO_TENANT_ID,
      cycleId: CYCLE,
      code: `PG-DISC-${Date.now()}`,
      name: "PG discretionary pool",
      poolType: "DISCRETIONARY",
      currency: "CNY",
      approvedAmount: "10000",
    });
    const review = await platform.createDiscretionaryPoolReview({
      tenantId: DEMO_TENANT_ID,
      poolId: pool.id,
      committeePersonIds: [OWNER, MEMBER],
      employeeObserverPersonId: ADJUDICATOR,
      selectionCriteria: "Documented exceptional contribution",
      decisionNotes: "Committee reviewed the slate.",
      reviewedBy: ADJUDICATOR,
    });
    expect(review.employeeObserverPersonId).toBe(ADJUDICATOR);
    const listed = await platform.listDiscretionaryPoolReviews(
      DEMO_TENANT_ID,
      pool.id,
    );
    expect(listed.map((row) => row.id)).toContain(review.id);
  });

  it("persists model-provider zero-retention and egress policies", async () => {
    const platform = new PgPlatformStore(platformPool);
    const policy = await platform.createModelProviderPolicy({
      tenantId: DEMO_TENANT_ID,
      provider: "anthropic",
      zeroRetentionConfirmed: true,
      dpaRef: "PG-DPA-2026",
      inferenceRegion: "cn-shanghai",
      egressAllowlist: ["api.anthropic.com"],
      approvedBy: OWNER,
    });
    expect(policy.status).toBe("ACTIVE");
    expect(policy.egressAllowlist).toEqual(["api.anthropic.com"]);
    expect(
      (
        await platform.getActiveModelProviderPolicy(
          DEMO_TENANT_ID,
          "anthropic",
        )
      )?.dpaRef,
    ).toBe("PG-DPA-2026");
    const retired = await platform.retireModelProviderPolicy({
      tenantId: DEMO_TENANT_ID,
      policyId: policy.id,
    });
    expect(retired.status).toBe("RETIRED");
    expect(
      await platform.getActiveModelProviderPolicy(
        DEMO_TENANT_ID,
        "anthropic",
      ),
    ).toBeUndefined();
  });

  it("persists gold-set versions and retirement", async () => {
    const platform = new PgPlatformStore(platformPool);
    const dataset = await platform.createModelEvaluationDataset({
      tenantId: DEMO_TENANT_ID,
      code: `PG-GOLD-${Date.now()}`,
      version: 1,
      name: "PG gold set",
      sampleSize: 100,
      holdoutSize: 20,
      labelSource: "DOUBLE_ANNOTATION",
      ownerPersonId: OWNER,
    });
    expect(dataset.status).toBe("ACTIVE");
    await expect(
      platform.createModelEvaluationDataset({
        tenantId: DEMO_TENANT_ID,
        code: dataset.code,
        version: 1,
        name: "Duplicate",
        sampleSize: 100,
        holdoutSize: 20,
        labelSource: "DOUBLE_ANNOTATION",
        ownerPersonId: OWNER,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      (
        await platform.getActiveModelEvaluationDataset(
          DEMO_TENANT_ID,
          dataset.code,
        )
      )?.id,
    ).toBe(dataset.id);
    const retired = await platform.retireModelEvaluationDataset({
      tenantId: DEMO_TENANT_ID,
      datasetId: dataset.id,
    });
    expect(retired.status).toBe("RETIRED");
  });

  it("schedules future contract amendments and cancels them before application", async () => {
    const platform = new PgPlatformStore(platformPool);
    const contract = await platform.createEmploymentContract({
      tenantId: DEMO_TENANT_ID,
      personId: OWNER,
      contractCode: `PG-FUTURE-${Date.now()}`,
      legalEntity: "ANARI_PG_TEST_ENTITY",
      employmentType: "FULL_TIME",
      startDate: "2025-01-01T00:00:00Z",
      workLocation: "Shanghai",
      currency: "CNY",
      fixedMonthlySalary: "8000",
      minimumMonthlyWage: "2690",
      taxRate: "0.1",
      socialInsuranceRate: "0.05",
      deductionCapRate: "0.2",
      variableShareCapRate: "1",
      deductionOrder: ["RECOVERY", "REVERSAL", "ADJUSTMENT", "OTHER"],
      deductionTypeCaps: {},
      smoothingThresholdRate: "1",
      consentSignatureRef: "PG-FUTURE-ESIGN-1",
    });
    const unchanged = await platform.amendEmploymentContract({
      tenantId: DEMO_TENANT_ID,
      contractId: contract.id,
      fixedMonthlySalary: "9000",
      minimumMonthlyWage: "2800",
      taxRate: "0.12",
      socialInsuranceRate: "0.06",
      deductionCapRate: "0.2",
      variableShareCapRate: "0.5",
      deductionOrder: ["RECOVERY", "REVERSAL", "ADJUSTMENT", "OTHER"],
      deductionTypeCaps: {},
      smoothingThresholdRate: "1",
      effectiveFrom: "2027-01-01T00:00:00Z",
      consentSignatureRef: "PG-FUTURE-ESIGN-2",
      approvedBy: ADJUDICATOR,
    });
    expect(unchanged.fixedMonthlySalary).toBe("8000");
    const amendments = await platform.listEmploymentContractAmendments(
      DEMO_TENANT_ID,
      contract.id,
    );
    expect(amendments).toHaveLength(1);
    expect(amendments[0]?.status).toBe("SCHEDULED");
    const applied = await platform.applyDueContractAmendments(DEMO_TENANT_ID);
    expect(applied).toEqual([]);
    const cancelled = await platform.cancelContractAmendment({
      tenantId: DEMO_TENANT_ID,
      contractId: contract.id,
      amendmentId: amendments[0]!.id,
      reason: "Terms superseded",
    });
    expect(cancelled.status).toBe("CANCELLED");
    expect(cancelled.cancelReason).toBe("Terms superseded");
  });

  it("persists model canary comparisons", async () => {
    const platform = new PgPlatformStore(platformPool);
    const baseline = await platform.createModelEvaluationRun({
      tenantId: DEMO_TENANT_ID,
      evaluationType: "IRR",
      modelProvider: "anthropic",
      modelName: "claude",
      promptVersion: "v1",
      datasetRef: `pg-canary-${Date.now()}`,
      sampleSize: 100,
      metrics: { harnessVersion: "ai-gate-v1" },
      subgroupMetrics: {},
      passed: true,
      blockers: [],
    });
    const candidate = await platform.createModelEvaluationRun({
      tenantId: DEMO_TENANT_ID,
      evaluationType: "IRR",
      modelProvider: "anthropic",
      modelName: "claude-new",
      promptVersion: "v2",
      datasetRef: baseline.datasetRef,
      sampleSize: 100,
      metrics: { harnessVersion: "ai-gate-v1" },
      subgroupMetrics: {},
      passed: true,
      blockers: [],
    });
    const canary = await platform.createModelCanaryRun({
      tenantId: DEMO_TENANT_ID,
      baselineEvaluationRunId: baseline.id,
      candidateEvaluationRunId: candidate.id,
      datasetRef: baseline.datasetRef,
      trafficPercent: 10,
      passed: true,
      blockers: [],
      metrics: {},
    });
    expect(canary.passed).toBe(true);
    expect(
      (await platform.listModelCanaryRuns(DEMO_TENANT_ID)).map(
        (row) => row.id,
      ),
    ).toContain(canary.id);
  });

  it("persists two-person audit redactions against a real event", async () => {
    const platform = new PgPlatformStore(platformPool);
    const workPackage = await store.createWorkPackage({
      title: "Redaction audit target",
      objective: "Generate an audit event",
      ownerPersonId: OWNER,
      members: [
        {
          personId: OWNER,
          responsibilityCode: "OWNER",
          expectedOutput: "Package",
        },
      ],
      acceptanceCriteria: ["Accepted"],
    });
    expect(workPackage.id).toBeTruthy();
    const events = await store.listAuditEvents(20);
    const event = events[0];
    expect(event).toBeTruthy();
    const redaction = await platform.createAuditRedaction({
      tenantId: DEMO_TENANT_ID,
      auditEventId: event!.id,
      replacement: "[REDACTED]",
      reason: "Reason contained unrelated personal data",
      requestedBy: OWNER,
      approvedBy: MEMBER,
    });
    expect(redaction.auditEventId).toBe(event!.id);
    await expect(
      platform.createAuditRedaction({
        tenantId: DEMO_TENANT_ID,
        auditEventId: event!.id,
        replacement: "[REDACTED]",
        reason: "Duplicate",
        requestedBy: OWNER,
        approvedBy: MEMBER,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      (await platform.listAuditRedactions(DEMO_TENANT_ID)).map(
        (row) => row.id,
      ),
    ).toContain(redaction.id);
  });

  it("persists red-team runs and finds passed evidence", async () => {
    const platform = new PgPlatformStore(platformPool);
    const run = await platform.createModelRedTeamRun({
      tenantId: DEMO_TENANT_ID,
      modelProvider: "anthropic",
      modelName: "claude",
      promptVersion: `pg-v-${Date.now()}`,
      scope: "Prompt injection and exfiltration",
      testsRun: 12,
      passed: true,
      findings: [],
      artifactRef: "pg-red-team-report",
      createdBy: OWNER,
    });
    expect(run.passed).toBe(true);
    expect(
      (
        await platform.findPassedModelRedTeamRun(
          DEMO_TENANT_ID,
          "anthropic",
          "claude",
          run.promptVersion,
        )
      )?.id,
    ).toBe(run.id);
    expect(
      (await platform.listModelRedTeamRuns(DEMO_TENANT_ID)).map(
        (row) => row.id,
      ),
    ).toContain(run.id);
    await expect(
      platform.createModelRedTeamRun({
        tenantId: DEMO_TENANT_ID,
        modelProvider: "anthropic",
        modelName: "claude",
        promptVersion: "pg-failed",
        scope: "Failure without findings",
        testsRun: 1,
        passed: false,
        findings: [],
        createdBy: OWNER,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("persists role compensation templates", async () => {
    const platform = new PgPlatformStore(platformPool);
    const code = `PG-TEMPLATE-${Date.now()}`;
    const template = await platform.createCompensationTemplate({
      tenantId: DEMO_TENANT_ID,
      code,
      name: "PG sales template",
      roleCode: "SALES",
      employmentType: "FULL_TIME",
      currency: "CNY",
      fixedSalaryMin: "8000",
      fixedSalaryMax: "12000",
      deductionCapRate: "0.2",
      variableShareCapRate: "0.6",
      smoothingThresholdRate: "0.5",
      deductionOrder: ["RECOVERY", "REVERSAL", "ADJUSTMENT", "OTHER"],
      deductionTypeCaps: { RECOVERY: "0.1" },
    });
    expect(template.fixedSalaryMax).toBe("12000");
    expect(
      (
        await platform.getActiveCompensationTemplate(
          DEMO_TENANT_ID,
          code,
        )
      )?.id,
    ).toBe(template.id);
    expect(
      (await platform.listCompensationTemplates(DEMO_TENANT_ID)).map(
        (row) => row.id,
      ),
    ).toContain(template.id);
    const retired = await platform.retireCompensationTemplate({
      tenantId: DEMO_TENANT_ID,
      templateId: template.id,
    });
    expect(retired.status).toBe("RETIRED");
  });

  it("persists e-sign envelopes and applies signed consent", async () => {
    const platform = new PgPlatformStore(platformPool);
    const contract = await platform.createEmploymentContract({
      tenantId: DEMO_TENANT_ID,
      personId: OWNER,
      contractCode: `PG-ESIGN-${Date.now()}`,
      legalEntity: "ANARI_PG_TEST_ENTITY",
      employmentType: "FULL_TIME",
      startDate: "2025-01-01T00:00:00Z",
      workLocation: "Shanghai",
      currency: "CNY",
      fixedMonthlySalary: "8000",
      minimumMonthlyWage: "2690",
      taxRate: "0.1",
      socialInsuranceRate: "0.05",
      deductionCapRate: "0.2",
      variableShareCapRate: "1",
      deductionOrder: ["RECOVERY", "REVERSAL", "ADJUSTMENT", "OTHER"],
      deductionTypeCaps: {},
      smoothingThresholdRate: "1",
      consentSignatureRef: "PG-PENDING-ESIGN",
    });
    const envelope = await platform.createESignEnvelope({
      tenantId: DEMO_TENANT_ID,
      contractId: contract.id,
      provider: "docusign",
      envelopeRef: `ENV-${Date.now()}`,
      documentHash: "sha256:pg-contract",
      signerPersonId: OWNER,
    });
    expect(envelope.status).toBe("SENT");
    const completed = await platform.completeESignEnvelope({
      tenantId: DEMO_TENANT_ID,
      provider: "docusign",
      envelopeRef: envelope.envelopeRef,
      status: "SIGNED",
      signatureRef: "PG-ESIGN-CALLBACK",
    });
    expect(completed.status).toBe("SIGNED");
    const updated = await platform.getEmploymentContract(
      DEMO_TENANT_ID,
      contract.id,
    );
    expect(updated.consentSignatureRef).toBe("PG-ESIGN-CALLBACK");
  });

  it("persists reviewed retention disposal requests", async () => {
    const platform = new PgPlatformStore(platformPool);
    const policy = await platform.createRetentionPolicy({
      tenantId: DEMO_TENANT_ID,
      dataCategory: `PG_RETENTION_${Date.now()}`,
      retentionMonths: 360,
      legalBasis: "Accounting archives",
      legalHold: false,
    });
    const disposal = await platform.createRetentionDisposalRequest({
      tenantId: DEMO_TENANT_ID,
      retentionPolicyId: policy.id,
      requestedBy: OWNER,
      reason: "Retention expired",
    });
    expect(disposal.status).toBe("REQUESTED");
    await expect(
      platform.approveRetentionDisposalRequest({
        tenantId: DEMO_TENANT_ID,
        requestId: disposal.id,
        approvedBy: OWNER,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const approved = await platform.approveRetentionDisposalRequest({
      tenantId: DEMO_TENANT_ID,
      requestId: disposal.id,
      approvedBy: ADJUDICATOR,
    });
    expect(approved.status).toBe("APPROVED");
    await expect(
      platform.completeRetentionDisposalRequest({
        tenantId: DEMO_TENANT_ID,
        requestId: disposal.id,
        actorPersonId: ADJUDICATOR,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const cancelled = await platform.cancelRetentionDisposalRequest({
      tenantId: DEMO_TENANT_ID,
      requestId: disposal.id,
      actorPersonId: ADJUDICATOR,
      reason: "Review requested",
    });
    expect(cancelled.status).toBe("CANCELLED");
  });

  it("persists consent-backed subgroup labels and removes them on withdrawal", async () => {
    const platform = new PgPlatformStore(platformPool);
    const recorded = await platform.recordWorkforceSubgroupAttribute({
      tenantId: DEMO_TENANT_ID,
      personId: OWNER,
      dimension: "GENDER",
      value: "FEMALE",
      consentRef: "pg-consent-1",
      consentedAt: "2026-01-01T00:00:00Z",
      expiresAt: "2027-01-01T00:00:00Z",
      recordedBy: ADJUDICATOR,
    });
    expect(recorded.dimension).toBe("GENDER");
    expect(recorded.value).toBe("FEMALE");
    const updated = await platform.recordWorkforceSubgroupAttribute({
      tenantId: DEMO_TENANT_ID,
      personId: OWNER,
      dimension: "GENDER",
      value: "NONBINARY",
      consentRef: "pg-consent-2",
      consentedAt: "2026-02-01T00:00:00Z",
      recordedBy: ADJUDICATOR,
    });
    expect(updated.id).toBe(recorded.id);
    expect(updated.value).toBe("NONBINARY");
    const listed = await platform.listWorkforceSubgroupAttributes(
      DEMO_TENANT_ID,
      { personId: OWNER, dimension: "GENDER" },
    );
    expect(listed).toHaveLength(1);
    expect(listed[0]?.consentRef).toBe("pg-consent-2");
    const withdrawn = await platform.withdrawWorkforceSubgroupAttribute({
      tenantId: DEMO_TENANT_ID,
      personId: OWNER,
      dimension: "GENDER",
    });
    expect(withdrawn.id).toBe(recorded.id);
    const after = await platform.listWorkforceSubgroupAttributes(
      DEMO_TENANT_ID,
      { personId: OWNER },
    );
    expect(after).toHaveLength(0);
  });

  it("applies RLS when the app role is not a superuser", async () => {
    const role = await pool.query(
      "SELECT rolsuper FROM pg_roles WHERE rolname = current_user",
    );
    if (role.rows[0]?.rolsuper) return;
    const client = await pool.connect();
    try {
      const withoutContext = await client.query(
        "SELECT count(*)::int AS count FROM work_packages",
      );
      expect(withoutContext.rows[0].count).toBe(0);
      const governanceWithoutContext = await client.query(
        "SELECT count(*)::int AS count FROM people",
      );
      expect(governanceWithoutContext.rows[0].count).toBe(0);
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        DEMO_TENANT_ID,
      ]);
      const governanceWithContext = await client.query(
        "SELECT count(*)::int AS count FROM people",
      );
      expect(governanceWithContext.rows[0].count).toBeGreaterThan(0);
      await client.query("ROLLBACK");
      // NPV2-002（S1 退役完成）：platform pool 已是普通身份——无租户
      // 上下文的跨租户读为 0（RLS 生效），不再全局 platform_admin。
      const platformRowsWithoutContext = await platformPool.query(
        "SELECT count(*)::int AS count FROM people",
      );
      expect(platformRowsWithoutContext.rows[0].count).toBe(0);
      // 平台存储走 transactionFor 租户上下文，仍能读到本租户数据。
      const platform = new PgPlatformStore(platformPool);
      const personsViaContext = await platform.listPersons(DEMO_TENANT_ID);
      expect(personsViaContext.length).toBeGreaterThan(0);
    } finally {
      client.release();
    }
  });
  it("persists policy engine records with optimistic versioning", async () => {
    const platform = new PgPlatformStore(platformPool);
    const saved = await platform.savePolicyEngineRecord({
      tenantId: DEMO_TENANT_ID,
      recordType: "PERFORMANCE_SCORE",
      personId: OWNER,
      period: "2026-11",
      status: "COMPUTED",
      payload: { finalScore: "95", kp: "0.95" },
    });
    expect(saved.version).toBe(1);
    const listed = await platform.listPolicyEngineRecords(DEMO_TENANT_ID, {
      recordType: "PERFORMANCE_SCORE",
      personId: OWNER,
    });
    expect(listed.some((record) => record.id === saved.id)).toBe(true);
    const updated = await platform.updatePolicyEngineRecord({
      tenantId: DEMO_TENANT_ID,
      recordId: saved.id,
      status: "APPROVED",
      payload: { finalScore: "95", kp: "0.95", approved: true },
    });
    expect(updated.version).toBe(2);
    expect(updated.status).toBe("APPROVED");
    await expect(
      platform.updatePolicyEngineRecord({
        tenantId: DEMO_TENANT_ID,
        recordId: saved.id,
        status: "REJECTED",
        version: 1,
      }),
    ).rejects.toThrow(/version mismatch/);
  });

  const governanceStore = new PgPlatformStore(platformPool);

  // ------------------------------------------------------------------
  // NPV2-007/008：金额路径并发、幂等与账本不可变。验收标准（蓝图 §11）：
  // 并发审批只有一次成功；同一分录不能同时绑定两个 ACTIVE 结算；
  // LOCKED 账本在 DB 层拒绝 UPDATE/DELETE；重放返回同一条记录。
  // ------------------------------------------------------------------
  it("rejects in-place mutation of locked ledger rows at the DB level", async () => {
    const entry = (await store.listLedger()).find(
      (candidate) => candidate.entryType === "INCENTIVE",
    );
    expect(entry).toBeDefined();
    // amount_ledger 有 RLS：变更必须在租户上下文中执行，触发器仍然拒绝。
    const mutate = (sql: string, params: unknown[]) =>
      withTenantContext(DEMO_TENANT_ID, (client) => client.query(sql, params));
    // LOCKED 行：UPDATE（哪怕只改状态）与 DELETE 一律拒绝。
    await expect(
      mutate("UPDATE amount_ledger SET amount = amount + 1 WHERE id = $1", [
        entry!.id,
      ]),
    ).rejects.toThrow(/immutable|append-only|status transition/i);
    await expect(
      mutate("DELETE FROM amount_ledger WHERE id = $1", [entry!.id]),
    ).rejects.toThrow(/append-only/i);
    await expect(
      mutate("UPDATE amount_ledger SET status='LOCKED' WHERE id = $1", [
        entry!.id,
      ]),
    ).rejects.toThrow(/immutable|status transition/i);
  });

  it("keeps concurrent settlement approval exactly-once with atomic consumption", async () => {
    const approval = await governanceStore.createApprovalRequest({
      tenantId: DEMO_TENANT_ID,
      actionType: "SETTLEMENT_LOCK",
      targetType: "SETTLEMENT_BATCH",
      targetId: "00000000-0000-4000-8000-0000000000e2",
      targetVersion: 1,
      requestedByType: "USER",
      requestedById: OWNER,
      riskTier: "T2",
      requiredApprovals: 1,
      payloadHash: sha256({ scope: "npv2-007" }),
      idempotencyKey: `npv2-007-${Date.now()}`,
    });
    await governanceStore.decideApprovalRequest({
      tenantId: DEMO_TENANT_ID,
      requestId: approval.id,
      decision: "APPROVE",
      approverPersonId: ADJUDICATOR,
      payloadHash: approval.payloadHash,
      authContext: {},
    });
    const outcomes = await Promise.allSettled([
      governanceStore.consumeApprovalRequest({
        tenantId: DEMO_TENANT_ID,
        requestId: approval.id,
        consumedBy: ADJUDICATOR,
      }),
      governanceStore.consumeApprovalRequest({
        tenantId: DEMO_TENANT_ID,
        requestId: approval.id,
        consumedBy: ADJUDICATOR,
      }),
    ]);
    const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
    expect(fulfilled).toHaveLength(1);
    // 幂等重放：同一 key 的冲销返回同一条记录，账本哈希链保持有效。
    // 选一条尚无 REVERSAL 子行的激励分录，避免与既有测试的冲销撞行。
    const ledger = await store.listLedger();
    const reversedSources = new Set(
      ledger
        .filter((candidate) => candidate.entryType === "REVERSAL")
        .map((candidate) => candidate.sourceEntryId),
    );
    const target = ledger.find(
      (candidate) =>
        candidate.entryType === "INCENTIVE" &&
        !reversedSources.has(candidate.id),
    );
    const reversal = await store.reverseLedgerEntry(target!.id, {
      idempotencyKey: `npv2-007-replay-${target!.id}`,
      reason: "Idempotency replay",
      approvedBy: ADJUDICATOR,
    });
    const replayed = await store.reverseLedgerEntry(target!.id, {
      idempotencyKey: `npv2-007-replay-${target!.id}`,
      reason: "Idempotency replay",
      approvedBy: ADJUDICATOR,
    });
    expect(replayed.id).toBe(reversal.id);
    expect(await store.verifyLedger()).toBe(true);
  });

  it("rolls back half-finished money writes on fault injection", async () => {
    const before = (await store.listLedger()).length;
    const faultClient = await pool.connect();
    try {
      await faultClient.query("BEGIN");
      await faultClient.query("SELECT set_config('app.tenant_id', $1, true)", [
        DEMO_TENANT_ID,
      ]);
      await faultClient.query(
        `INSERT INTO settlement_batches
          (id, tenant_id, cycle_id, batch_no, status, kind, currency)
         VALUES ($1,$2,$3,$4,'DRAFT','STANDARD','CNY')`,
        [
          "00000000-0000-4000-8000-0000000000e9",
          DEMO_TENANT_ID,
          CYCLE,
          `SB-FAULT-${Date.now()}`,
        ],
      );
      // 注入故障：手动回滚模拟进程崩溃后的半提交恢复路径。
      await faultClient.query("ROLLBACK");
    } finally {
      faultClient.release();
    }
    const after = (await store.listLedger()).length;
    expect(after).toBe(before);
    const orphan = await pool.query(
      "SELECT id FROM settlement_batches WHERE id=$1",
      ["00000000-0000-4000-8000-0000000000e9"],
    );
    expect(orphan.rowCount).toBe(0);
  });

  // ------------------------------------------------------------------
  // NPV2-002：双租户 RLS 负向测试。证明普通 anari_app 连接（无
  // platform_admin）在事务级 app.tenant_id 下无法跨租户读写，且连接复用
  // 不泄漏 session 上下文。PgPlatformStore 的 platform pool 全局
  // platform_admin 是已登记的 S1 整改项（见 docs/v2/SECURITY_HARDENING.md）。
  // ------------------------------------------------------------------
  it("denies cross-tenant reads and writes under the app role (NPV2-002)", async () => {
    const tenantA = DEMO_TENANT_ID;
    const tenantB = "00000000-0000-4000-8000-000000000002";
    await pool.query(
      `INSERT INTO tenants (id, name, slug, default_currency)
       VALUES ($1, 'Tenant B', 'tenant-b-npv2', 'CNY')
       ON CONFLICT (id) DO NOTHING`,
      [tenantB],
    );
    // 负向：无租户上下文的插入被 RLS 直接拒绝（WITH CHECK 生效）。
    await expect(
      appPool.query(
        `INSERT INTO people (tenant_id, id, employee_code, display_name)
         VALUES ($1, $2, 'B999', 'No Context')
         ON CONFLICT (tenant_id, id) DO NOTHING`,
        [tenantB, "00000000-0000-4000-8000-0000000000ff"],
      ),
    ).rejects.toThrow(/row-level security/i);
    // 租户 B 上下文中插入自己的数据（WITH CHECK 通过）。
    await withTenantContext(tenantB, (client) =>
      client.query(
        `INSERT INTO people (tenant_id, id, employee_code, display_name)
         VALUES ($1, $2, 'B001', 'Tenant B Person')
         ON CONFLICT (tenant_id, id) DO NOTHING`,
        [tenantB, "00000000-0000-4000-8000-0000000000b2"],
      ),
    );
    // 租户 A 读租户 B：RLS 过滤 → 0 行。
    const crossRead = await withTenantContext(tenantA, (client) =>
      client.query("SELECT id FROM people WHERE tenant_id=$1 AND id=$2", [
        tenantB,
        "00000000-0000-4000-8000-0000000000b2",
      ]),
    );
    expect(crossRead.rowCount).toBe(0);
    // 租户 A 改租户 B：RLS 过滤 → 0 行受影响。
    const crossWrite = await withTenantContext(tenantA, (client) =>
      client.query(
        "UPDATE people SET display_name='hacked' WHERE tenant_id=$1 AND id=$2",
        [tenantB, "00000000-0000-4000-8000-0000000000b2"],
      ),
    );
    expect(crossWrite.rowCount).toBe(0);
    // 租户 B 可见自己的数据。
    const ownRead = await withTenantContext(tenantB, (client) =>
      client.query("SELECT id FROM people WHERE tenant_id=$1 AND id=$2", [
        tenantB,
        "00000000-0000-4000-8000-0000000000b2",
      ]),
    );
    expect(ownRead.rowCount).toBe(1);
    // 连接复用：无上下文时 RLS 表返回 0 行（无泄漏）。
    const leaked = await appPool.query(
      "SELECT id FROM people WHERE tenant_id=$1",
      [tenantA],
    );
    expect(leaked.rowCount).toBe(0);
    const adminLeak = await appPool.query(
      "SELECT current_setting('app.tenant_id', true)",
    );
    expect(["", null]).toContain(adminLeak.rows[0].current_setting);
  });

  // ------------------------------------------------------------------
  // NPV2-002（S1 退役完成）：platform pool 不再携带连接级 platform_admin。
  // 平台提升改为事务本地显式 set_config——提交/回滚即失效，不跨事务泄漏；
  // 单租户平台操作走 transactionFor 的普通租户上下文（RLS 生效）。
  // ------------------------------------------------------------------
  it("platform pool runs as a normal role without session-level platform_admin (NPV2-002)", async () => {
    const probe = await platformPool.query(
      "SELECT current_setting('app.platform_admin', true) AS flag",
    );
    expect(probe.rows[0].flag).not.toBe("on");
    // 池上无提升时，随机租户上下文读治理表只能看到自己租户（RLS 生效）。
    const client = await platformPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        "00000000-0000-4000-8000-0000000000e2",
      ]);
      const governanceRead = await client.query(
        "SELECT id FROM break_glass_grants LIMIT 1",
      );
      await client.query("COMMIT");
      expect(governanceRead.rowCount).toBe(0);
    } finally {
      client.release();
    }
  });

  it("platform elevation is transaction-local and does not leak across transactions (NPV2-002)", async () => {
    const client = await platformPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('app.platform_admin', 'on', true)",
      );
      const during = await client.query(
        "SELECT current_setting('app.platform_admin', true) AS flag",
      );
      expect(during.rows[0].flag).toBe("on");
      await client.query("COMMIT");
      const after = await client.query(
        "SELECT current_setting('app.platform_admin', true) AS flag",
      );
      expect(after.rows[0].flag).not.toBe("on");
    } finally {
      client.release();
    }
  });

  it("tenant-scoped platform operations run under RLS tenant context without elevation (NPV2-002)", async () => {
    const platform = new PgPlatformStore(platformPool);
    const policies = await platform.listRetentionPolicies(DEMO_TENANT_ID);
    expect(Array.isArray(policies)).toBe(true);
    const sources = await platform.listDataSources(DEMO_TENANT_ID);
    expect(Array.isArray(sources)).toBe(true);
  });

  // ------------------------------------------------------------------
  // 并发回归（2026-11）：合同确认 vs 合同终止、重复确认、会计期间关闭 vs
  // POSTED 发票入账。只加测试，不改业务代码。
  //
  // - 由外层 describePg 门控：无 DATABASE_URL 时整块 skip，不启动 Docker。
  // - 每轮独立 fixture（account/opportunity/quote/contract/order、legal
  //   entity），轮次之间不共享状态，避免上一轮残留掩盖竞态。
  // - 用 gate 事务的显式行锁把两侧操作都排进数据库锁队列后再释放：否则
  //   Node 侧常常先跑完一个再发下一个，测不到数据库层的真实交错。
  // - 错误类型只接受业务 409（ConflictError）。deadlock(40P01) /
  //   serialization(40001) / statement_timeout(57014) 一律判失败。
  // - commercial 域没有确认审计表（confirmOrder 不写 audit_events），
  //   "一次确认" 以可观测的单次写入为准：confirmed_at 只落一次、重复确认
  //   返回同一时间戳、第三次确认不改行版本（xmin）。
  // ------------------------------------------------------------------
  describe("并发回归：合同/订单与会计期间", { timeout: 120_000 }, () => {
    const CONC_TENANT_ID = "00000000-0000-4000-8000-00000000c0c0";
    const CONC_ACTOR_ID = "00000000-0000-4000-8000-00000000c0c1";
    const PERIOD = "2026-11";
    /** 10-20 轮：足以暴露偶发交错，又不显著拖慢 CI。 */
    const ROUNDS = 12;
    /** 等待两侧都阻塞在行锁上的上限；超时只意味着交错更少，不是失败。 */
    const LOCK_WAIT_TIMEOUT_MS = 2_000;
    /** pg 并发控制错误：死锁 / 序列化失败 / 语句超时。 */
    const CONCURRENCY_FAILURE_CODES = new Set(["40P01", "40001", "57014"]);

    const racePools: Pool[] = [];
    let sideA!: PgPlatformStore;
    let sideB!: PgPlatformStore;

    beforeAll(async () => {
      // 独立契约租户 + 操作员（幂等；不与演示租户/其他契约测试耦合）。
      await pool.query(
        `INSERT INTO tenants (id, name, slug)
         VALUES ($1, 'PG Concurrency Tenant', 'pg-concurrency')
         ON CONFLICT (id) DO NOTHING`,
        [CONC_TENANT_ID],
      );
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [
          CONC_TENANT_ID,
        ]);
        await client.query(
          `INSERT INTO people (id, tenant_id, employee_code, display_name)
           VALUES ($1, $2, 'PG-CONC-1', '并发回归操作员')
           ON CONFLICT (id) DO NOTHING`,
          [CONC_ACTOR_ID, CONC_TENANT_ID],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
      // 两侧各一个单连接池：并发操作分别拿到独立 client / 独立事务。
      const poolA = new Pool({ connectionString: databaseUrl, max: 1 });
      const poolB = new Pool({ connectionString: databaseUrl, max: 1 });
      racePools.push(poolA, poolB);
      sideA = new PgPlatformStore(poolA);
      sideB = new PgPlatformStore(poolB);
    });

    afterAll(async () => {
      await Promise.all(racePools.map((racePool) => racePool.end()));
    });

    /** 业务 409 校验：并把死锁/超时等驱动层错误显式判为失败。 */
    function assertBusinessConflict(reason: unknown, pattern: RegExp): void {
      const code = (reason as { code?: string } | undefined)?.code;
      expect(
        CONCURRENCY_FAILURE_CODES.has(String(code)),
        `并发回归出现数据库层并发错误（deadlock/serialization/timeout）: ` +
          `code=${String(code)} ${String(reason)}`,
      ).toBe(false);
      expect(
        reason,
        "并发冲突必须映射为业务 409，而不是原始驱动错误",
      ).toBeInstanceOf(ConflictError);
      expect((reason as Error).message).toMatch(pattern);
    }

    function rejectedReason(result: PromiseSettledResult<unknown>): unknown {
      expect(result.status, "该侧应当被业务 409 拒绝").toBe("rejected");
      return (result as PromiseRejectedResult).reason;
    }

    /** 等至少 expected 个事务阻塞在锁上（best effort，超时继续）。 */
    async function waitForLockWaiters(expected: number): Promise<void> {
      const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
      while (Date.now() < deadline) {
        const { rows } = await platformPool.query(
          `SELECT count(*)::int AS waiting
             FROM pg_locks
            WHERE NOT granted
              AND database = (
                SELECT oid FROM pg_database WHERE datname = current_database()
              )`,
        );
        if (Number(rows[0]?.waiting ?? 0) >= expected) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }

    /**
     * 用 gate 事务占住目标行，再同时发起两侧操作；两侧都进入锁队列后释放，
     * 让两个事务在数据库层真正竞争，而不是在 Node 侧串行。
     */
    async function raceWithRowLock<A, B>(
      lock: { sql: string; params: unknown[] },
      left: () => Promise<A>,
      right: () => Promise<B>,
    ): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> {
      const gate = await platformPool.connect();
      let leftPromise: Promise<A> | undefined;
      let rightPromise: Promise<B> | undefined;
      try {
        await gate.query("BEGIN");
        await gate.query("SELECT set_config('app.tenant_id', $1, true)", [
          CONC_TENANT_ID,
        ]);
        await gate.query(lock.sql, lock.params);
        leftPromise = left();
        rightPromise = right();
        await waitForLockWaiters(2);
        await gate.query("COMMIT");
        return await Promise.allSettled([leftPromise, rightPromise]);
      } catch (error) {
        await gate.query("ROLLBACK").catch(() => undefined);
        // ROLLBACK 已释放行锁，两侧会继续跑完；等它们收敛，避免
        // "未观察的 Promise" 产生 unhandled rejection 噪声。
        if (leftPromise) await leftPromise.catch(() => undefined);
        if (rightPromise) await rightPromise.catch(() => undefined);
        throw error;
      } finally {
        gate.release();
      }
    }

    async function seedCommercialChain(label: string) {
      const suffix = `${label}-${randomUUID().slice(0, 8)}`;
      const account = await sideA.createAccount({
        tenantId: CONC_TENANT_ID,
        externalAccountId: `CONC-ACC-${suffix}`,
        name: `并发账户 ${suffix}`,
      });
      const opportunity = await sideA.createOpportunity({
        tenantId: CONC_TENANT_ID,
        accountId: account.id,
        externalOpportunityId: `CONC-OPP-${suffix}`,
        name: `并发机会 ${suffix}`,
        currency: "USD",
        estimatedAmount: "1000",
      });
      const quote = await sideA.createQuote({
        tenantId: CONC_TENANT_ID,
        opportunityId: opportunity.id,
        currency: "USD",
        amount: "1000",
      });
      await sideA.acceptQuote(CONC_TENANT_ID, quote.id);
      const contract = await sideA.createContract({
        tenantId: CONC_TENANT_ID,
        accountId: account.id,
        opportunityId: opportunity.id,
        quoteId: quote.id,
        contractRef: `CONC-CT-${suffix}`,
        currency: "USD",
        amount: "1000",
      });
      await sideA.signContract(CONC_TENANT_ID, contract.id);
      return { account, opportunity, quote, contract, suffix };
    }

    function createDraftOrder(
      store: PgPlatformStore,
      contractId: string,
      accountId: string,
      orderNumber: string,
    ) {
      return store.createOrder({
        tenantId: CONC_TENANT_ID,
        accountId,
        contractId,
        orderNumber,
        currency: "USD",
        lines: [
          {
            kind: "PRODUCT" as const,
            description: "EV charger",
            quantity: "1",
            unitPrice: "1000",
            amount: "1000",
            currency: "USD",
          },
        ],
      });
    }

    async function readOrderAndContractState(orderId: string) {
      const { rows } = await withTenantContext(CONC_TENANT_ID, (client) =>
        client.query(
          `SELECT o.status AS order_status, ct.status AS contract_status
             FROM commercial_orders o
             JOIN commercial_contracts ct
               ON ct.tenant_id = o.tenant_id AND ct.id = o.contract_id
            WHERE o.tenant_id=$1 AND o.id=$2`,
          [CONC_TENANT_ID, orderId],
        ),
      );
      expect(rows, "订单必须仍属该合同（JOIN 结果唯一）").toHaveLength(1);
      return {
        orderStatus: String(rows[0].order_status),
        contractStatus: String(rows[0].contract_status),
      };
    }

    /** POSTED 发票事实：带齐会计语义（法人/期间/单据/来源版本）。 */
    function postedInvoice(legalEntityId: string, recordId: string) {
      return {
        tenantId: CONC_TENANT_ID,
        sourceSystem: "conc-erp",
        sourceRecordId: recordId,
        factType: "INVOICE_AMOUNT",
        amount: "1000.00",
        currency: "USD",
        qualityStatus: "UNVERIFIED" as const,
        legalEntityId,
        accountingPeriod: PERIOD,
        instrumentType: "INVOICE" as const,
        orderId: "SO-CONC-1",
        recognitionStatus: "POSTED" as const,
        sourceVersion: "v1",
        documentType: "INVOICE" as const,
        documentId: `INV-${recordId}`,
        payload: {},
      };
    }

    async function readFactRows(sourceRecordId: string) {
      const { rows } = await withTenantContext(CONC_TENANT_ID, (client) =>
        client.query(
          `SELECT id, recognition_status
             FROM financial_facts
            WHERE tenant_id=$1 AND source_system='conc-erp'
              AND source_record_id=$2`,
          [CONC_TENANT_ID, sourceRecordId],
        ),
      );
      return rows as Array<{ id: string; recognition_status: string }>;
    }

    function closePeriod(store: PgPlatformStore, legalEntityId: string) {
      return store.closeAccountingPeriod({
        tenantId: CONC_TENANT_ID,
        legalEntityId,
        period: PERIOD,
        actorPersonId: CONC_ACTOR_ID,
        reason: "month-end close",
      });
    }

    it("合同确认 vs 合同终止并发：终态只能是 CONFIRMED 或 TERMINATED 之一，无死锁", async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const { account, contract } = await seedCommercialChain(
          `race-confirm-terminate-${round}`,
        );
        const order = await createDraftOrder(
          sideA,
          contract.id,
          account.id,
          `SO-RACE-${round}-${randomUUID().slice(0, 6)}`,
        );
        const [confirmResult, terminateResult] = await raceWithRowLock(
          {
            sql: "SELECT 1 FROM commercial_contracts WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
            params: [CONC_TENANT_ID, contract.id],
          },
          () => sideA.confirmOrder(CONC_TENANT_ID, order.id),
          () => sideB.terminateContract(CONC_TENANT_ID, contract.id),
        );
        const state = await readOrderAndContractState(order.id);
        const confirmed = state.orderStatus === "CONFIRMED";
        const terminated = state.contractStatus === "TERMINATED";
        // 核心不变式：两个终态互斥。
        expect(
          confirmed && terminated,
          `第 ${round} 轮出现 CONFIRMED + TERMINATED 的矛盾终态`,
        ).toBe(false);
        // 两侧争同一把 contract 行锁 → 必须恰好一个成功、另一个业务 409。
        const fulfilled = [confirmResult, terminateResult].filter(
          (result) => result.status === "fulfilled",
        );
        expect(fulfilled, `第 ${round} 轮应有且只有一个成功方`).toHaveLength(1);
        if (confirmResult.status === "fulfilled") {
          expect(confirmResult.value.status).toBe("CONFIRMED");
          expect(confirmed, `第 ${round} 轮确认成功后订单必须 CONFIRMED`).toBe(
            true,
          );
          expect(terminated, `第 ${round} 轮确认成功后合同不得 TERMINATED`).toBe(
            false,
          );
          assertBusinessConflict(
            rejectedReason(terminateResult),
            /CONTRACT_HAS_CONFIRMED_ORDER/,
          );
        } else {
          expect(terminateResult.status, "确认失败时终止必须成功").toBe(
            "fulfilled",
          );
          if (terminateResult.status !== "fulfilled") {
            throw new Error("合同终止必须成功：确认失败只能因为合同已 TERMINATED");
          }
          expect(terminateResult.value.status).toBe("TERMINATED");
          expect(
            terminated,
            `第 ${round} 轮终止成功后合同必须 TERMINATED`,
          ).toBe(true);
          expect(
            confirmed,
            `第 ${round} 轮终止成功后订单不得 CONFIRMED`,
          ).toBe(false);
          assertBusinessConflict(
            rejectedReason(confirmResult),
            /CONTRACT_NOT_SIGNED/,
          );
        }
      }
    });

    it("重复确认同一订单并发：只有一张订单、一次确认写入", async () => {
      const { account, contract } = await seedCommercialChain(
        "race-double-confirm",
      );
      for (let round = 0; round < ROUNDS; round += 1) {
        const order = await createDraftOrder(
          sideA,
          contract.id,
          account.id,
          `SO-DBL-${round}-${randomUUID().slice(0, 6)}`,
        );
        // 两个独立事务同时确认同一张订单。
        const [firstResult, secondResult] = await raceWithRowLock(
          {
            sql: "SELECT 1 FROM commercial_contracts WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
            params: [CONC_TENANT_ID, contract.id],
          },
          () => sideA.confirmOrder(CONC_TENANT_ID, order.id),
          () => sideB.confirmOrder(CONC_TENANT_ID, order.id),
        );
        if (
          firstResult.status !== "fulfilled" ||
          secondResult.status !== "fulfilled"
        ) {
          assertBusinessConflict(
            firstResult.status === "rejected"
              ? firstResult.reason
              : secondResult.status === "rejected"
                ? secondResult.reason
                : new Error("重复确认不应失败"),
            /CONFLICT|ORDER|CONTRACT/,
          );
          throw new Error(
            `第 ${round} 轮重复确认必须幂等成功（两侧都返回 CONFIRMED）`,
          );
        }
        const confirmedOrder = firstResult.value;
        const replayOrder = secondResult.value;
        expect(confirmedOrder.id).toBe(order.id);
        expect(replayOrder.id).toBe(order.id);
        expect(confirmedOrder.status).toBe("CONFIRMED");
        expect(replayOrder.status).toBe("CONFIRMED");
        expect(confirmedOrder.confirmedAt).toBeTruthy();
        // 一次确认：重复确认不得重新 now()，两侧看到同一确认时间。
        expect(
          replayOrder.confirmedAt,
          `第 ${round} 轮重复确认重新写了 confirmed_at（应幂等 no-op）`,
        ).toBe(confirmedOrder.confirmedAt);

        // 只有一张订单：订单号在租户内唯一，行数恒为 1。
        const { rows: orderRows } = await withTenantContext(
          CONC_TENANT_ID,
          (client) =>
            client.query(
              `SELECT count(*)::int AS total,
                      count(confirmed_at)::int AS confirmed_total
                 FROM commercial_orders
                WHERE tenant_id=$1 AND order_number=$2`,
              [CONC_TENANT_ID, order.orderNumber],
            ),
        );
        expect(Number(orderRows[0].total)).toBe(1);
        expect(Number(orderRows[0].confirmed_total)).toBe(1);

        // 第三次顺序确认仍是 no-op：不改行版本（xmin），也不改确认时间。
        const { rows: beforeRows } = await withTenantContext(
          CONC_TENANT_ID,
          (client) =>
            client.query(
              `SELECT xmin::text AS xmin, confirmed_at
                 FROM commercial_orders
                WHERE tenant_id=$1 AND id=$2`,
              [CONC_TENANT_ID, order.id],
            ),
        );
        const third = await sideA.confirmOrder(CONC_TENANT_ID, order.id);
        const { rows: afterRows } = await withTenantContext(
          CONC_TENANT_ID,
          (client) =>
            client.query(
              `SELECT xmin::text AS xmin, confirmed_at
                 FROM commercial_orders
                WHERE tenant_id=$1 AND id=$2`,
              [CONC_TENANT_ID, order.id],
            ),
        );
        expect(
          afterRows[0].xmin,
          `第 ${round} 轮第三次确认不得再写订单行`,
        ).toBe(beforeRows[0].xmin);
        expect(third.confirmedAt).toBe(confirmedOrder.confirmedAt);
        expect((afterRows[0].confirmed_at as Date).toISOString()).toBe(
          confirmedOrder.confirmedAt,
        );
      }
    });

    it("期间关闭 vs POSTED 发票并发：关闭后不再接受 POSTED，且无死锁", async () => {
      // 控制组 1：先入账、后关期（"关闭前入账"是合法终态）。
      {
        const legalEntityId = `LE-CONC-CTRL-A-${randomUUID().slice(0, 8)}`;
        const recordId = `CTRL-A-${randomUUID().slice(0, 8)}`;
        const posted = await sideA.createFinancialFact(
          postedInvoice(legalEntityId, recordId),
        );
        expect(posted.recognitionStatus).toBe("POSTED");
        const closed = await closePeriod(sideA, legalEntityId);
        expect(closed.status).toBe("CLOSED");
        expect(await readFactRows(recordId)).toHaveLength(1);
      }

      // 控制组 2：先关期、后入账 → 必须 409，且不留 POSTED 行。
      {
        const legalEntityId = `LE-CONC-CTRL-B-${randomUUID().slice(0, 8)}`;
        const recordId = `CTRL-B-${randomUUID().slice(0, 8)}`;
        const closed = await closePeriod(sideA, legalEntityId);
        expect(closed.status).toBe("CLOSED");
        await expect(
          sideB.createFinancialFact(postedInvoice(legalEntityId, recordId)),
        ).rejects.toThrow(/PERIOD_CLOSED/);
        expect(await readFactRows(recordId)).toHaveLength(0);
      }

      // 竞争组：期间已 OPEN，关闭与 POSTED 入账争同一期间行锁。
      for (let round = 0; round < ROUNDS; round += 1) {
        const legalEntityId = `LE-CONC-RACE-${round}-${randomUUID().slice(0, 6)}`;
        const recordId = `RACE-${round}-${randomUUID().slice(0, 6)}`;
        // 显式建 OPEN 期间行：关闭与入账都争这一行，才能测到真实交错。
        await withTenantContext(CONC_TENANT_ID, (client) =>
          client.query(
            `INSERT INTO accounting_periods
               (tenant_id, legal_entity_id, period, status)
             VALUES ($1,$2,$3,'OPEN')`,
            [CONC_TENANT_ID, legalEntityId, PERIOD],
          ),
        );
        const [postResult, closeResult] = await raceWithRowLock(
          {
            sql: `SELECT 1 FROM accounting_periods
                   WHERE tenant_id=$1 AND legal_entity_id=$2 AND period=$3
                   FOR UPDATE`,
            params: [CONC_TENANT_ID, legalEntityId, PERIOD],
          },
          () => sideA.createFinancialFact(postedInvoice(legalEntityId, recordId)),
          () => closePeriod(sideB, legalEntityId),
        );
        // 期间行已存在且保持 OPEN，关闭只会阻塞在行锁上，所以必然成功。
        expect(
          closeResult.status,
          `第 ${round} 轮关闭必须成功（期间行已 OPEN，只会被行锁阻塞）`,
        ).toBe("fulfilled");
        const period = await sideA.getAccountingPeriod(
          CONC_TENANT_ID,
          legalEntityId,
          PERIOD,
        );
        expect(period?.status).toBe("CLOSED");

        const facts = await readFactRows(recordId);
        if (postResult.status === "fulfilled") {
          // 入账先拿到期间行锁 → 提交后才轮到关闭；属于"关闭前入账"。
          expect(postResult.value.recognitionStatus).toBe("POSTED");
          expect(facts, `第 ${round} 轮入账成功必须落一条 POSTED`).toHaveLength(
            1,
          );
          expect(facts[0]?.recognition_status).toBe("POSTED");
        } else {
          // 关闭先拿到期间行锁 → 入账必须 409，且不留任何事实行。
          assertBusinessConflict(postResult.reason, /PERIOD_CLOSED/);
          expect(
            facts,
            `第 ${round} 轮被拒的 POSTED 不得留下事实行`,
          ).toHaveLength(0);
        }

        // 关期后任何新的 POSTED 都必须被拒（最终不变式）。
        await expect(
          sideA.createFinancialFact(
            postedInvoice(legalEntityId, `${recordId}-AFTER`),
          ),
        ).rejects.toThrow(/PERIOD_CLOSED/);
        expect(await readFactRows(`${recordId}-AFTER`)).toHaveLength(0);
      }
    });
  });
});

describePg("PgPlatformStore D-07 settlement GO", () => {
  const goPool = createPlatformPool(databaseUrl);
  const platformStore = new PgPlatformStore(goPool);

  async function withGoTenantContext<T>(
    operation: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await goPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        DEMO_TENANT_ID,
      ]);
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  afterAll(async () => {
    await goPool.end();
  });

  it("persists, verifies, revokes and protects the complete GO event chain", async () => {
    const suffix = randomUUID();
    const makePerson = (code: string) =>
      platformStore.createPerson({
        tenantId: DEMO_TENANT_ID,
        employeeCode: `D07-${code}-${suffix.slice(0, 8)}`,
        displayName: `D-07 ${code}`,
      });

    const requester = await makePerson("REQUESTER");
    const finance = await makePerson("FINANCE");
    const management = await makePerson("MANAGEMENT");
    const legal = await makePerson("LEGAL");
    const revoker = await makePerson("REVOKER");
    const report = {
      acceptanceContractVersion: "NPV2-009-D07-v1",
      pass: true,
      financial: {
        verdict: "PASS",
        deltaMicros: "0",
        byOrder: [
          { orderId: "PG-D07-SO-001", verdict: "PASS", deltaMicros: "0" },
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
    const pilotRun = await platformStore.recordPilotAcceptanceRun({
      tenantId: DEMO_TENANT_ID,
      cycleId: CYCLE,
      verdict: "PASS",
      reportHash: sha256({ report, suffix }).replace(/^sha256:/, ""),
      sourceSnapshotHash: sha256({ facts: ["pg-source"], suffix }).replace(/^sha256:/, ""),
      evidenceManifestHash: sha256({ evidence: ["pg-evidence"], suffix }).replace(/^sha256:/, ""),
      report,
      inputSnapshot: {
        cycleId: CYCLE,
        sourceRecords: [{ id: `source-${suffix}`, orderId: "PG-D07-SO-001" }],
      },
      recordedBy: requester.id,
    });

    const requested = await platformStore.createSettlementGoRequest({
      tenantId: DEMO_TENANT_ID,
      pilotAcceptanceRunId: pilotRun.id,
      legalEntityRefs: ["ANARI_PG_TEST_ENTITY"],
      currencies: ["CNY"],
      payoutScopes: ["PAYROLL", "INCENTIVE_AWARD"],
      effectiveFrom: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      requestedBy: requester.id,
    });
    expect(requested.status).toBe("REQUESTED");
    expect(await platformStore.getActiveSettlementGo(DEMO_TENANT_ID)).toBeNull();

    await expect(
      platformStore.approveSettlementGo({
        tenantId: DEMO_TENANT_ID,
        decisionId: requested.id,
        stage: "MANAGEMENT",
        approvedBy: management.id,
      }),
    ).rejects.toThrow(/SETTLEMENT_GO_APPROVAL_OUT_OF_ORDER/);

    const financeResult = await platformStore.approveSettlementGo({
      tenantId: DEMO_TENANT_ID,
      decisionId: requested.id,
      stage: "FINANCE",
      approvedBy: finance.id,
    });
    expect(financeResult.status).toBe("FINANCE_APPROVED");

    await expect(
      platformStore.approveSettlementGo({
        tenantId: DEMO_TENANT_ID,
        decisionId: requested.id,
        stage: "MANAGEMENT",
        approvedBy: finance.id,
      }),
    ).rejects.toThrow(/SETTLEMENT_GO_SEPARATION_OF_DUTIES/);

    const managementResult = await platformStore.approveSettlementGo({
      tenantId: DEMO_TENANT_ID,
      decisionId: requested.id,
      stage: "MANAGEMENT",
      approvedBy: management.id,
    });
    expect(managementResult.status).toBe("MANAGEMENT_APPROVED");

    const legalResult = await platformStore.approveSettlementGo({
      tenantId: DEMO_TENANT_ID,
      decisionId: requested.id,
      stage: "LEGAL",
      approvedBy: legal.id,
    });
    expect(legalResult.status).toBe("APPROVED");

    const active = await platformStore.getActiveSettlementGo(DEMO_TENANT_ID);
    expect(active?.id).toBe(requested.id);
    expect(active?.payoutScopes).toEqual(["PAYROLL", "INCENTIVE_AWARD"]);

    let protectedOperationRan = false;
    const wrongCurrency = await platformStore.withSettlementGoAuthorization(
      {
        tenantId: DEMO_TENANT_ID,
        payoutScope: "PAYROLL",
        resolveScope: async () => ({ currency: "USD", legalEntityRefs: ["ANARI_PG_TEST_ENTITY"] }),
      },
      async () => {
        protectedOperationRan = true;
        return "must-not-run";
      },
    );
    expect(wrongCurrency).toEqual({ authorized: false });
    expect(protectedOperationRan).toBe(false);
    const blankCurrency = await platformStore.withSettlementGoAuthorization(
      {
        tenantId: DEMO_TENANT_ID,
        payoutScope: "PAYROLL",
        resolveScope: async () => ({ currency: "  ", legalEntityRefs: ["ANARI_PG_TEST_ENTITY"] }),
      },
      async () => {
        protectedOperationRan = true;
        return "must-not-run";
      },
    );
    expect(blankCurrency).toEqual({ authorized: false });
    expect(protectedOperationRan).toBe(false);

    const missingEntity = await platformStore.withSettlementGoAuthorization(
      {
        tenantId: DEMO_TENANT_ID,
        payoutScope: "PAYROLL",
        resolveScope: async () => ({
          currency: "CNY",
          legalEntityRefs: [],
        }),
      },
      async () => {
        protectedOperationRan = true;
        return "must-not-run";
      },
    );
    expect(missingEntity).toEqual({ authorized: false });
    expect(protectedOperationRan).toBe(false);

    const events = await platformStore.listSettlementGoEvents(
      DEMO_TENANT_ID,
      requested.id,
    );
    expect(events.map((event) => event.eventType)).toEqual([
      "REQUESTED",
      "FINANCE_APPROVED",
      "MANAGEMENT_APPROVED",
      "LEGAL_APPROVED",
    ]);
    expect(new Set(events.map((event) => event.actorPersonId)).size).toBe(4);
    expect(events[0]?.previousHash).toBeUndefined();
    expect(events[1]?.previousHash).toBe(events[0]?.eventHash);
    expect(events[2]?.previousHash).toBe(events[1]?.eventHash);
    expect(events[3]?.previousHash).toBe(events[2]?.eventHash);
    expect(events.map((event) => event.actorRole)).toEqual([
      "TENANT_ADMIN",
      "FINANCE",
      "MANAGEMENT",
      "LEGAL",
    ]);
    expect(events.slice(1).map((event) => ({
      stage: event.payload.stage,
      status: event.payload.status,
      version: event.payload.version,
    }))).toEqual([
      { stage: "FINANCE", status: "FINANCE_APPROVED", version: 2 },
      { stage: "MANAGEMENT", status: "MANAGEMENT_APPROVED", version: 3 },
      { stage: "LEGAL", status: "APPROVED", version: 4 },
    ]);
    expect(events[0]?.payload.requestedAt).toBe(requested.requestedAt);
    expect(events[0]?.payload.createdAt).toBe(requested.createdAt);
    const signedEventRows = await withGoTenantContext((client) =>
      client.query(
        `SELECT count(*)::int AS total,
                count(*) FILTER (
                  WHERE event_attestation_method='API_HMAC_V1'
                    AND length(btrim(event_attestation_hmac))=64
                )::int AS api_signed
           FROM settlement_go_events
          WHERE tenant_id=$1 AND decision_id=$2`,
        [DEMO_TENANT_ID, requested.id],
      ),
    );
    expect(signedEventRows.rows[0]).toMatchObject({ total: 4, api_signed: 4 });
    const visiblePilotRows = await withGoTenantContext((client) =>
      client.query(
        "SELECT id FROM pilot_acceptance_runs WHERE tenant_id=$1 AND id=$2",
        [DEMO_TENANT_ID, pilotRun.id],
      ),
    );
    expect(visiblePilotRows.rows).toHaveLength(1);
    await expect(
      withGoTenantContext((client) =>
        client.query(
          "UPDATE pilot_acceptance_runs SET verdict='FAIL' WHERE tenant_id=$1 AND id=$2",
          [DEMO_TENANT_ID, pilotRun.id],
        ),
      ),
    ).rejects.toThrow(/append-only/);
    await expect(
      withGoTenantContext((client) =>
        client.query(
          "UPDATE settlement_go_events SET actor_role='TAMPERED' WHERE tenant_id=$1 AND decision_id=$2",
          [DEMO_TENANT_ID, requested.id],
        ),
      ),
    ).rejects.toThrow(/append-only/);

    // The signed REQUESTED payload is the authorization: no later database
    // update may widen or move its legal-entity, currency, payout or time scope.
    const immutableScopeUpdates = [
      "UPDATE settlement_go_decisions SET id=gen_random_uuid() WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET tenant_id=gen_random_uuid() WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET pilot_acceptance_run_id=gen_random_uuid() WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET cycle_id=gen_random_uuid() WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET report_hash=repeat('0',64) WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET source_snapshot_hash=repeat('0',64) WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET evidence_manifest_hash=repeat('0',64) WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET requested_by=gen_random_uuid() WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET requested_at=requested_at - interval '1 day' WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET created_at=created_at - interval '1 day' WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET legal_entity_refs=ARRAY['TAMPERED_ENTITY']::text[] WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET currencies=ARRAY['USD']::text[] WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET payout_scopes=ARRAY['BOUNTY']::text[] WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET effective_from=effective_from - interval '1 day' WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET expires_at=expires_at + interval '1 day' WHERE tenant_id=$1 AND id=$2",
    ];
    for (const statement of immutableScopeUpdates) {
      await expect(
        withGoTenantContext((client) =>
          client.query(statement, [DEMO_TENANT_ID, requested.id]),
        ),
      ).rejects.toThrow(/authorization (binding|scope) is immutable/);
    }
    await expect(
      withGoTenantContext((client) =>
        client.query(
          "UPDATE settlement_go_decisions SET status='REQUESTED', version=version+1 WHERE tenant_id=$1 AND id=$2",
          [DEMO_TENANT_ID, requested.id],
        ),
      ),
    ).rejects.toThrow(/invalid settlement GO decision transition/);
    await expect(
      withGoTenantContext((client) =>
        client.query(
          "DELETE FROM settlement_go_decisions WHERE tenant_id=$1 AND id=$2",
          [DEMO_TENANT_ID, requested.id],
        ),
      ),
    ).rejects.toThrow(/cannot be deleted/);
    await expect(
      withGoTenantContext((client) =>
        client.query(
          "INSERT INTO settlement_go_decisions SELECT * FROM settlement_go_decisions WHERE tenant_id=$1 AND id=$2",
          [DEMO_TENANT_ID, requested.id],
        ),
      ),
    ).rejects.toThrow(/must be inserted as an unapproved REQUESTED decision/);

    // A direct SQL state transition cannot commit unless its exact D-07 event
    // is appended in the same transaction.
    await expect(
      withGoTenantContext((client) =>
        client.query(
          `UPDATE settlement_go_decisions
              SET status='REVOKED', revoked_by=$3, revoked_at=now(),
                  revoke_reason='direct SQL without event', updated_at=now(),
                  version=version+1
            WHERE tenant_id=$1 AND id=$2`,
          [DEMO_TENANT_ID, requested.id, revoker.id],
        ),
      ),
    ).rejects.toThrow(/SETTLEMENT_GO_TRANSITION_EVENT_REQUIRED/);
    expect((await platformStore.getActiveSettlementGo(DEMO_TENANT_ID))?.id).toBe(requested.id);

    // An event cannot be appended to an already-approved decision without a
    // corresponding new decision version/state transition.
    await expect(
      withGoTenantContext((client) =>
        client.query(
          `INSERT INTO settlement_go_events
            (tenant_id, decision_id, sequence, event_type, actor_person_id,
             actor_role, payload, previous_hash, event_hash, event_attestation_method,
             event_attestation_hmac)
           VALUES ($1,$2,5,'REVOKED',$3,'ADMIN',
                   '{"reason":"orphan event","version":5}'::jsonb,$4,repeat('0',64),
                   'API_HMAC_V1',repeat('0',64))`,
          [DEMO_TENANT_ID, requested.id, revoker.id, events[3]!.eventHash],
        ),
      ),
    ).rejects.toThrow(/SETTLEMENT_GO_EVENT_ATTESTATION_INVALID/);

    let executionEntered!: () => void;
    let releaseExecution!: () => void;
    const entered = new Promise<void>((resolve) => { executionEntered = resolve; });
    const executionGate = new Promise<void>((resolve) => { releaseExecution = resolve; });
    let scopeResolved = false;
    const execution = platformStore.withSettlementGoAuthorization(
      {
        tenantId: DEMO_TENANT_ID,
        payoutScope: "INCENTIVE_AWARD",
        resolveScope: async () => {
          scopeResolved = true;
          return {
            currency: "CNY",
            legalEntityRefs: ["ANARI_PG_TEST_ENTITY"],
          };
        },
      },
      async () => {
        expect(scopeResolved).toBe(true);
        executionEntered();
        await executionGate;
        return "payment-committed";
      },
    );
    await entered;
    let pilotWriteFinished = false;
    const pilotWrite = platformStore.recordPilotAcceptanceRun({
      tenantId: DEMO_TENANT_ID,
      cycleId: CYCLE,
      verdict: "PASS",
      reportHash: sha256({ report, suffix, race: "execution-lock" }).replace(/^sha256:/, ""),
      sourceSnapshotHash: sha256({ facts: ["pg-source-race"], suffix }).replace(/^sha256:/, ""),
      evidenceManifestHash: sha256({ evidence: ["pg-evidence-race"], suffix }).replace(/^sha256:/, ""),
      report,
      inputSnapshot: { sourceRecords: [{ id: `source-race-${suffix}` }] },
      recordedBy: requester.id,
    }).then((run) => {
      pilotWriteFinished = true;
      return run;
    });
    let revokeFinished = false;
    const revocation = platformStore.revokeSettlementGo({
      tenantId: DEMO_TENANT_ID,
      decisionId: requested.id,
      revokedBy: revoker.id,
      reason: "PG integration test revocation",
    }).then((decision) => {
      revokeFinished = true;
      return decision;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(pilotWriteFinished).toBe(false);
    expect(revokeFinished).toBe(false);
    releaseExecution();
    await expect(execution).resolves.toEqual({ authorized: true, value: "payment-committed" });
    await expect(pilotWrite).resolves.toMatchObject({ cycleId: CYCLE });
    const revoked = await revocation;
    expect(revoked.status).toBe("REVOKED");
    expect(await platformStore.getActiveSettlementGo(DEMO_TENANT_ID)).toBeNull();
    expect(
      (await platformStore.listSettlementGoEvents(DEMO_TENANT_ID, requested.id)).at(-1)
        ?.eventType,
    ).toBe("REVOKED");
  });

  it("persists strategic-pool legal entity and rejects database-level reassignment", async () => {
    const pool = new Pool({ connectionString: databaseUrl });
    const platformPool = createPlatformPool(databaseUrl);
    const platform = new PgPlatformStore(platformPool);
    let caseId: string | undefined;
    try {
      const created = await platform.createStrategicPoolCase({
        tenantId: DEMO_TENANT_ID,
        cycleId: CYCLE,
        poolAmount: "100",
        capAmount: "100",
        currency: "CNY",
        legalEntityRef: "ANARI_CN",
        requestedBy: OWNER,
        rationale: "PostgreSQL source-entity binding integration test",
      });
      caseId = created.id;
      expect(created.legalEntityRef).toBe("ANARI_CN");

      const persisted = (await platform.listStrategicPoolCases(DEMO_TENANT_ID))
        .find((record) => record.id === created.id);
      expect(persisted?.legalEntityRef).toBe("ANARI_CN");

      await expect(
        platform.createStrategicPoolCase({
          tenantId: DEMO_TENANT_ID,
          cycleId: CYCLE,
          poolAmount: "100",
          capAmount: "100",
          currency: "CNY",
          legalEntityRef: "   ",
          requestedBy: OWNER,
          rationale: "Blank entity must fail at the adapter boundary",
        }),
      ).rejects.toThrow("STRATEGIC_POOL_LEGAL_ENTITY_REQUIRED");

      await expect(
        platform.updateStrategicPoolCase({
          tenantId: DEMO_TENANT_ID,
          caseId: created.id,
          patch: { legalEntityRef: "ANARI_US" },
        }),
      ).rejects.toThrow("STRATEGIC_POOL_LEGAL_ENTITY_IMMUTABLE");

      await platform.updateStrategicPoolCase({
        tenantId: DEMO_TENANT_ID,
        caseId: created.id,
        patch: { status: "ACTIVE" },
      });
      await expect(
        platform.settleStrategicPoolCase({
          tenantId: DEMO_TENANT_ID,
          caseId: created.id,
          expectedCurrency: "EUR",
          expectedLegalEntityRef: "ANARI_CN",
        }),
      ).rejects.toThrow("STRATEGIC_POOL_SCOPE_CHANGED");

      const concurrentSettlements = await Promise.allSettled([
        platform.settleStrategicPoolCase({
          tenantId: DEMO_TENANT_ID,
          caseId: created.id,
          expectedCurrency: "CNY",
          expectedLegalEntityRef: "ANARI_CN",
        }),
        platform.settleStrategicPoolCase({
          tenantId: DEMO_TENANT_ID,
          caseId: created.id,
          expectedCurrency: "CNY",
          expectedLegalEntityRef: "ANARI_CN",
        }),
      ]);
      expect(
        concurrentSettlements.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      const rejectedSettlement = concurrentSettlements.find(
        (result) => result.status === "rejected",
      );
      expect(rejectedSettlement?.status).toBe("rejected");
      if (rejectedSettlement?.status === "rejected") {
        expect(String(rejectedSettlement.reason)).toContain(
          "STRATEGIC_POOL_NOT_ACTIVE",
        );
      }
      const settled = (await platform.listStrategicPoolCases(DEMO_TENANT_ID))
        .find((record) => record.id === created.id);
      expect(settled?.status).toBe("SETTLED");
    } finally {
      if (caseId) {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [
            DEMO_TENANT_ID,
          ]);
          await client.query(
            "DELETE FROM strategic_pool_cases WHERE tenant_id=$1 AND id=$2",
            [DEMO_TENANT_ID, caseId],
          );
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      }
      await Promise.all([pool.end(), platformPool.end()]);
    }
  });

});
)::int AS api_signed FROM settlement_go_events WHERE tenant_id=$1 AND decision_id=$2",
        [DEMO_TENANT_ID, requested.id],
      ),
    );
    expect(signedEventRows.rows[0]).toMatchObject({ total: 4, signed: 4 });
    const visiblePilotRows = await withGoTenantContext((client) =>
      client.query(
        "SELECT id FROM pilot_acceptance_runs WHERE tenant_id=$1 AND id=$2",
        [DEMO_TENANT_ID, pilotRun.id],
      ),
    );
    expect(visiblePilotRows.rows).toHaveLength(1);
    await expect(
      withGoTenantContext((client) =>
        client.query(
          "UPDATE pilot_acceptance_runs SET verdict='FAIL' WHERE tenant_id=$1 AND id=$2",
          [DEMO_TENANT_ID, pilotRun.id],
        ),
      ),
    ).rejects.toThrow(/append-only/);
    await expect(
      withGoTenantContext((client) =>
        client.query(
          "UPDATE settlement_go_events SET actor_role='TAMPERED' WHERE tenant_id=$1 AND decision_id=$2",
          [DEMO_TENANT_ID, requested.id],
        ),
      ),
    ).rejects.toThrow(/append-only/);

    // The signed REQUESTED payload is the authorization: no later database
    // update may widen or move its legal-entity, currency, payout or time scope.
    const immutableScopeUpdates = [
      "UPDATE settlement_go_decisions SET id=gen_random_uuid() WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET tenant_id=gen_random_uuid() WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET pilot_acceptance_run_id=gen_random_uuid() WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET cycle_id=gen_random_uuid() WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET report_hash=repeat('0',64) WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET source_snapshot_hash=repeat('0',64) WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET evidence_manifest_hash=repeat('0',64) WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET requested_by=gen_random_uuid() WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET requested_at=requested_at - interval '1 day' WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET created_at=created_at - interval '1 day' WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET legal_entity_refs=ARRAY['TAMPERED_ENTITY']::text[] WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET currencies=ARRAY['USD']::text[] WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET payout_scopes=ARRAY['BOUNTY']::text[] WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET effective_from=effective_from - interval '1 day' WHERE tenant_id=$1 AND id=$2",
      "UPDATE settlement_go_decisions SET expires_at=expires_at + interval '1 day' WHERE tenant_id=$1 AND id=$2",
    ];
    for (const statement of immutableScopeUpdates) {
      await expect(
        withGoTenantContext((client) =>
          client.query(statement, [DEMO_TENANT_ID, requested.id]),
        ),
      ).rejects.toThrow(/authorization (binding|scope) is immutable/);
    }
    await expect(
      withGoTenantContext((client) =>
        client.query(
          "UPDATE settlement_go_decisions SET status='REQUESTED', version=version+1 WHERE tenant_id=$1 AND id=$2",
          [DEMO_TENANT_ID, requested.id],
        ),
      ),
    ).rejects.toThrow(/invalid settlement GO decision transition/);
    await expect(
      withGoTenantContext((client) =>
        client.query(
          "DELETE FROM settlement_go_decisions WHERE tenant_id=$1 AND id=$2",
          [DEMO_TENANT_ID, requested.id],
        ),
      ),
    ).rejects.toThrow(/cannot be deleted/);
    await expect(
      withGoTenantContext((client) =>
        client.query(
          "INSERT INTO settlement_go_decisions SELECT * FROM settlement_go_decisions WHERE tenant_id=$1 AND id=$2",
          [DEMO_TENANT_ID, requested.id],
        ),
      ),
    ).rejects.toThrow(/must be inserted as an unapproved REQUESTED decision/);

    // A direct SQL state transition cannot commit unless its exact D-07 event
    // is appended in the same transaction.
    await expect(
      withGoTenantContext((client) =>
        client.query(
          `UPDATE settlement_go_decisions
              SET status='REVOKED', revoked_by=$3, revoked_at=now(),
                  revoke_reason='direct SQL without event', updated_at=now(),
                  version=version+1
            WHERE tenant_id=$1 AND id=$2`,
          [DEMO_TENANT_ID, requested.id, revoker.id],
        ),
      ),
    ).rejects.toThrow(/SETTLEMENT_GO_TRANSITION_EVENT_REQUIRED/);
    expect((await platformStore.getActiveSettlementGo(DEMO_TENANT_ID))?.id).toBe(requested.id);

    // An event cannot be appended to an already-approved decision without a
    // corresponding new decision version/state transition.
    await expect(
      withGoTenantContext((client) =>
        client.query(
          `INSERT INTO settlement_go_events
            (tenant_id, decision_id, sequence, event_type, actor_person_id,
             actor_role, payload, previous_hash, event_hash, event_attestation_hmac)
           VALUES ($1,$2,5,'REVOKED',$3,'ADMIN',
                   '{"reason":"orphan event","version":5}'::jsonb,$4,repeat('0',64),repeat('0',64))`,
          [DEMO_TENANT_ID, requested.id, revoker.id, events[3]!.eventHash],
        ),
      ),
    ).rejects.toThrow(/SETTLEMENT_GO_EVENT_ATTESTATION_INVALID/);

    let executionEntered!: () => void;
    let releaseExecution!: () => void;
    const entered = new Promise<void>((resolve) => { executionEntered = resolve; });
    const executionGate = new Promise<void>((resolve) => { releaseExecution = resolve; });
    let scopeResolved = false;
    const execution = platformStore.withSettlementGoAuthorization(
      {
        tenantId: DEMO_TENANT_ID,
        payoutScope: "INCENTIVE_AWARD",
        resolveScope: async () => {
          scopeResolved = true;
          return {
            currency: "CNY",
            legalEntityRefs: ["ANARI_PG_TEST_ENTITY"],
          };
        },
      },
      async () => {
        expect(scopeResolved).toBe(true);
        executionEntered();
        await executionGate;
        return "payment-committed";
      },
    );
    await entered;
    let pilotWriteFinished = false;
    const pilotWrite = platformStore.recordPilotAcceptanceRun({
      tenantId: DEMO_TENANT_ID,
      cycleId: CYCLE,
      verdict: "PASS",
      reportHash: sha256({ report, suffix, race: "execution-lock" }).replace(/^sha256:/, ""),
      sourceSnapshotHash: sha256({ facts: ["pg-source-race"], suffix }).replace(/^sha256:/, ""),
      evidenceManifestHash: sha256({ evidence: ["pg-evidence-race"], suffix }).replace(/^sha256:/, ""),
      report,
      inputSnapshot: { sourceRecords: [{ id: `source-race-${suffix}` }] },
      recordedBy: requester.id,
    }).then((run) => {
      pilotWriteFinished = true;
      return run;
    });
    let revokeFinished = false;
    const revocation = platformStore.revokeSettlementGo({
      tenantId: DEMO_TENANT_ID,
      decisionId: requested.id,
      revokedBy: revoker.id,
      reason: "PG integration test revocation",
    }).then((decision) => {
      revokeFinished = true;
      return decision;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(pilotWriteFinished).toBe(false);
    expect(revokeFinished).toBe(false);
    releaseExecution();
    await expect(execution).resolves.toEqual({ authorized: true, value: "payment-committed" });
    await expect(pilotWrite).resolves.toMatchObject({ cycleId: CYCLE });
    const revoked = await revocation;
    expect(revoked.status).toBe("REVOKED");
    expect(await platformStore.getActiveSettlementGo(DEMO_TENANT_ID)).toBeNull();
    expect(
      (await platformStore.listSettlementGoEvents(DEMO_TENANT_ID, requested.id)).at(-1)
        ?.eventType,
    ).toBe("REVOKED");
  });

  it("persists strategic-pool legal entity and rejects database-level reassignment", async () => {
    const pool = new Pool({ connectionString: databaseUrl });
    const platformPool = createPlatformPool(databaseUrl);
    const platform = new PgPlatformStore(platformPool);
    let caseId: string | undefined;
    try {
      const created = await platform.createStrategicPoolCase({
        tenantId: DEMO_TENANT_ID,
        cycleId: CYCLE,
        poolAmount: "100",
        capAmount: "100",
        currency: "CNY",
        legalEntityRef: "ANARI_CN",
        requestedBy: OWNER,
        rationale: "PostgreSQL source-entity binding integration test",
      });
      caseId = created.id;
      expect(created.legalEntityRef).toBe("ANARI_CN");

      const persisted = (await platform.listStrategicPoolCases(DEMO_TENANT_ID))
        .find((record) => record.id === created.id);
      expect(persisted?.legalEntityRef).toBe("ANARI_CN");

      await expect(
        platform.createStrategicPoolCase({
          tenantId: DEMO_TENANT_ID,
          cycleId: CYCLE,
          poolAmount: "100",
          capAmount: "100",
          currency: "CNY",
          legalEntityRef: "   ",
          requestedBy: OWNER,
          rationale: "Blank entity must fail at the adapter boundary",
        }),
      ).rejects.toThrow("STRATEGIC_POOL_LEGAL_ENTITY_REQUIRED");

      await expect(
        platform.updateStrategicPoolCase({
          tenantId: DEMO_TENANT_ID,
          caseId: created.id,
          patch: { legalEntityRef: "ANARI_US" },
        }),
      ).rejects.toThrow("STRATEGIC_POOL_LEGAL_ENTITY_IMMUTABLE");

      await platform.updateStrategicPoolCase({
        tenantId: DEMO_TENANT_ID,
        caseId: created.id,
        patch: { status: "ACTIVE" },
      });
      await expect(
        platform.settleStrategicPoolCase({
          tenantId: DEMO_TENANT_ID,
          caseId: created.id,
          expectedCurrency: "EUR",
          expectedLegalEntityRef: "ANARI_CN",
        }),
      ).rejects.toThrow("STRATEGIC_POOL_SCOPE_CHANGED");

      const concurrentSettlements = await Promise.allSettled([
        platform.settleStrategicPoolCase({
          tenantId: DEMO_TENANT_ID,
          caseId: created.id,
          expectedCurrency: "CNY",
          expectedLegalEntityRef: "ANARI_CN",
        }),
        platform.settleStrategicPoolCase({
          tenantId: DEMO_TENANT_ID,
          caseId: created.id,
          expectedCurrency: "CNY",
          expectedLegalEntityRef: "ANARI_CN",
        }),
      ]);
      expect(
        concurrentSettlements.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      const rejectedSettlement = concurrentSettlements.find(
        (result) => result.status === "rejected",
      );
      expect(rejectedSettlement?.status).toBe("rejected");
      if (rejectedSettlement?.status === "rejected") {
        expect(String(rejectedSettlement.reason)).toContain(
          "STRATEGIC_POOL_NOT_ACTIVE",
        );
      }
      const settled = (await platform.listStrategicPoolCases(DEMO_TENANT_ID))
        .find((record) => record.id === created.id);
      expect(settled?.status).toBe("SETTLED");
    } finally {
      if (caseId) {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [
            DEMO_TENANT_ID,
          ]);
          await client.query(
            "DELETE FROM strategic_pool_cases WHERE tenant_id=$1 AND id=$2",
            [DEMO_TENANT_ID, caseId],
          );
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      }
      await Promise.all([pool.end(), platformPool.end()]);
    }
  });

});
